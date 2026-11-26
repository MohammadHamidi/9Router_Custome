// Supervisor + control API for the privacy-tunnel container.
//   GET  /status        -> { state, message, hasProfile, needsCredentials, hasCredentials }
//   POST /connect       start (or restart) the VPN
//   POST /disconnect    stop the VPN and the proxy
//   POST /credentials   { username, password }  store the VPN account login (file mode 0600), reconnect
// Every call needs  Authorization: Bearer $TUNNEL_CONTROL_TOKEN . Credentials are never logged or returned.
import http from "node:http";
import dns from "node:dns/promises";
import { spawn, execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { selectProfile, credentialsFromEnv } from "./profileSelect.mjs";

const TOKEN = process.env.TUNNEL_CONTROL_TOKEN || "";
if (TOKEN.length < 16) { console.error("TUNNEL_CONTROL_TOKEN must be set (16+ characters)"); process.exit(1); }

const VPN_DIR = process.env.TUNNEL_DIR || "/vpn";
const AUTH = process.env.TUNNEL_AUTH || `${VPN_DIR}/auth.txt`;
const DNS_SERVERS = (process.env.TUNNEL_DNS || "1.1.1.1 9.9.9.9").split(/\s+/).filter(Boolean);
const AUTOCONNECT = process.env.TUNNEL_AUTOCONNECT !== "false";

let state = "idle", message = "", vpn = null, proxy = null, wantUp = false, retryTimer = null;
const set = (s, m = "") => { state = s; message = m; console.log(`[tunnel] ${s}${m ? `: ${m}` : ""}`); };
const sh = (cmd, args) => execFileSync(cmd, args, { stdio: "ignore" });

const hasCredentials = () => existsSync(AUTH);
// The profile in use depends on whether a premium login is present (see profileSelect.mjs)
const currentProfile = () => selectProfile({ dir: VPN_DIR, exists: existsSync, hasCredentials: hasCredentials() });
const profileText = () => { const p = currentProfile(); return p ? readFileSync(p.file, "utf8") : ""; };
const needsCredentials = () => /^\s*auth-user-pass\s*$/m.test(profileText());
const safeEq = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

// Kill-switch: nothing leaves except loopback, replies to inbound calls, the VPN server, and tun0.
function applyKillSwitch(serverIps) {
  const ipt = (...a) => sh("iptables", a);
  ipt("-F", "OUTPUT");
  ipt("-P", "OUTPUT", "DROP");
  ipt("-A", "OUTPUT", "-o", "lo", "-j", "ACCEPT");
  ipt("-A", "OUTPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT");
  ipt("-A", "OUTPUT", "-o", "tun+", "-j", "ACCEPT");
  for (const ip of serverIps) ipt("-A", "OUTPUT", "-d", ip, "-j", "ACCEPT");
}
function openFirewall() { try { sh("iptables", ["-P", "OUTPUT", "ACCEPT"]); sh("iptables", ["-F", "OUTPUT"]); } catch { /* no iptables rights */ } }

async function resolveServers(text) {
  const ips = new Set();
  for (const m of text.matchAll(/^\s*remote\s+(\S+)/gm)) {
    const host = m[1];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) { ips.add(host); continue; }
    try { for (const r of await dns.lookup(host, { all: true, family: 4 })) ips.add(r.address); } catch { /* try the others */ }
  }
  return [...ips];
}

function stopProcesses() {
  for (const p of [proxy, vpn]) { try { p?.kill("SIGTERM"); } catch { /* already gone */ } }
  proxy = null; vpn = null;
}

async function connect() {
  clearTimeout(retryTimer);
  stopProcesses();
  const profile = currentProfile();
  if (!profile) return set("no-profile", `Put your VPN provider's OpenVPN profile in ${VPN_DIR} as free.ovpn, pro.ovpn or profile.ovpn`);
  if (needsCredentials() && !hasCredentials()) return set("no-credentials", "Sign in with your VPN account (username and password)");
  wantUp = true;
  set("connecting", `plan: ${profile.plan}`);
  try {
    const text = profileText();
    const ips = await resolveServers(text);
    if (ips.length === 0) return set("error", "Cannot resolve the VPN server address from the profile");
    applyKillSwitch(ips);
    const args = ["--config", profile.file, "--redirect-gateway", "def1", "--script-security", "1", "--auth-nocache", "--keepalive", "10", "60"];
    if (needsCredentials()) args.push("--auth-user-pass", AUTH);
    const proc = spawn("openvpn", args, { stdio: ["ignore", "pipe", "pipe"] });
    vpn = proc;
    const onOut = (buf) => {
      const line = buf.toString();
      if (line.includes("Initialization Sequence Completed")) startProxy();
      if (/AUTH_FAILED/.test(line)) set("error", "The VPN provider rejected the username or password");
    };
    proc.stdout.on("data", onOut); proc.stderr.on("data", onOut);
    proc.on("exit", (code) => {
      if (vpn !== proc) return; // a replaced process: its exit must not disturb the new connection
      stopProxy(); vpn = null;
      if (state !== "error") set("disconnected", `VPN process ended (code ${code})`);
      if (wantUp) retryTimer = setTimeout(() => connect().catch(() => {}), 15000);
    });
  } catch (e) {
    set("error", String(e.message || e).slice(0, 200));
  }
}

function startProxy() {
  if (proxy) return;
  try { writeFileSync("/etc/resolv.conf", DNS_SERVERS.map((s) => `nameserver ${s}\n`).join("")); } catch { /* read-only resolv */ }
  const p = spawn("tinyproxy", ["-d", "-c", "/etc/tinyproxy/tinyproxy.conf"], { stdio: "ignore" });
  proxy = p;
  p.on("exit", () => { if (proxy === p) proxy = null; });
  set("connected");
}
function stopProxy() { try { proxy?.kill("SIGTERM"); } catch { /* already gone */ } proxy = null; }

function disconnect() {
  wantUp = false; clearTimeout(retryTimer);
  stopProcesses(); openFirewall(); // nothing is tunnelled while disconnected; 9Router then fails closed on its own
  set("disconnected", "Stopped");
}

function json(res, status, body) { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); }
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 4096) throw new Error("body too large"); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

http.createServer(async (req, res) => {
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!bearer || !safeEq(bearer, TOKEN)) return json(res, 401, { error: "Unauthorized" });
  try {
    if (req.method === "GET" && req.url === "/status") {
      const p = currentProfile();
      return json(res, 200, { state, message, hasProfile: !!p, plan: p?.plan ?? null, needsCredentials: needsCredentials(), hasCredentials: hasCredentials() });
    }
    if (req.method === "POST" && req.url === "/connect") { connect().catch(() => {}); return json(res, 200, { state: "connecting", message: "Connecting" }); }
    if (req.method === "POST" && req.url === "/disconnect") { disconnect(); return json(res, 200, { state, message }); }
    if (req.method === "POST" && req.url === "/credentials") {
      const { username, password } = await readBody(req);
      const bad = (v) => typeof v !== "string" || !v || v.length > 256 || /[\u0000-\u001f\u007f]/.test(v);
      if (bad(username) || bad(password)) return json(res, 400, { error: "Invalid username or password" });
      writeFileSync(AUTH, `${username}\n${password}\n`, { mode: 0o600 });
      chmodSync(AUTH, 0o600);
      connect().catch(() => {});
      return json(res, 200, { state: "connecting", message: "Credentials saved, connecting" });
    }
    if (req.method === "POST" && req.url === "/logout") {
      // Sign out of the premium account: forget the login; the container falls back to the free profile
      try { unlinkSync(AUTH); } catch { /* none stored */ }
      connect().catch(() => {});
      return json(res, 200, { state: "connecting", message: "Signed out, switching to the free setup" });
    }
    return json(res, 404, { error: "Not found" });
  } catch (e) {
    return json(res, 400, { error: "Bad request" });
  }
}).listen(9000, "0.0.0.0", () => console.log("[tunnel] control API on :9000"));

// Deploy-time premium login: TUNNEL_USERNAME / TUNNEL_PASSWORD (or *_FILE for Docker secrets) are
// written to the credential file at start, which switches the container to the pro profile.
const fromEnv = credentialsFromEnv(process.env, (f) => readFileSync(f, "utf8"));
if (fromEnv) {
  writeFileSync(AUTH, `${fromEnv.username}\n${fromEnv.password}\n`, { mode: 0o600 });
  chmodSync(AUTH, 0o600);
  console.log("[tunnel] premium login loaded from the environment");
}

process.on("SIGTERM", () => { disconnect(); process.exit(0); });
if (AUTOCONNECT) connect().catch(() => {}); else set("idle", "Waiting for a connect command");

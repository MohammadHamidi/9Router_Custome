/**
 * Privacy tunnel: an optional, switchable outbound route for the gateway's own HTTP(S) requests.
 *
 * When enabled, every request made through proxyAwareFetch (the app replaces the global fetch with
 * it, so this covers provider calls, token refreshes, OAuth exchanges and usage checks) leaves via
 * the configured HTTP proxy, which is normally a VPN container's proxy port. It is provider
 * agnostic: nothing here depends on which provider a request is for.
 *
 * Fail-closed: if the tunnel is enabled and its proxy is unreachable, requests FAIL. They never fall
 * back to a direct connection, because that would silently expose the machine's real address.
 *
 * Precedence per request: an explicit per-connection proxy (or proxy pool) wins, then the tunnel,
 * then the HTTP_PROXY family of environment variables.
 *
 * Not covered: traffic that does not go through fetch (raw sockets, child processes, DNS). For a
 * network-wide tunnel, run the gateway in the VPN container's network namespace instead (see
 * docker/privacy-tunnel/README.md, "Mode B").
 */

// Hosts that must never be tunnelled: the machine itself and Docker's host alias.
const ALWAYS_DIRECT = ["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"];

// Fixed probe endpoints. A probe is chosen by NAME; its URL is never taken from a request, so the
// test cannot be pointed at internal hosts.
export const TUNNEL_PROBES = Object.freeze({
  ipleak: {
    label: "ipleak.net",
    url: "https://ipleak.net/json/",
    parse: (b) => ({ ip: typeof b?.ip === "string" ? b.ip : null, country: b?.country_name || null, isp: b?.isp_name || null }),
  },
  ipify: {
    label: "api.ipify.org",
    url: "https://api.ipify.org?format=json",
    parse: (b) => ({ ip: typeof b?.ip === "string" ? b.ip : null, country: null, isp: null }),
  },
});
export const DEFAULT_TUNNEL_PROBE = "ipleak";

/** Validate a proxy address. Only http(s) proxies are supported by the gateway's dispatcher. */
export function parseTunnelProxyUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, error: "Proxy address is required" };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "Proxy address must be a full URL such as http://privacy-tunnel:8888" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Only http:// or https:// proxy addresses are supported" };
  }
  if (!url.hostname) return { ok: false, error: "Proxy address needs a host name" };
  return { ok: true, url: url.toString().replace(/\/$/, ""), host: url.hostname.toLowerCase() };
}

function hostOf(value) {
  try { return new URL(String(value)).hostname.toLowerCase(); } catch { return ""; }
}

function parseNoProxy(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(",");
  return list.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
}

/**
 * Normalise the stored setting. `enabled` is true only when it was switched on AND the address is
 * valid, so a bad address can never half-enable the tunnel.
 */
export function normalizeTunnelConfig(raw) {
  const parsed = parseTunnelProxyUrl(raw?.proxyUrl);
  const controlHost = hostOf(raw?.controlUrl);
  return {
    enabled: raw?.enabled === true && parsed.ok,
    proxyUrl: parsed.ok ? parsed.url : "",
    proxyHost: parsed.ok ? parsed.host : "",
    controlHost,
    noProxy: parseNoProxy(raw?.noProxy),
  };
}

// One state per server process. Next.js can bundle each route separately, so a plain module
// variable would differ between the settings route that flips the switch and the chat route that
// honours it. globalThis is shared by all of them.
const STATE_KEY = "__9routerPrivacyTunnel";
const store = () => (globalThis[STATE_KEY] ??= { active: normalizeTunnelConfig(null) });

export function setPrivacyTunnel(raw) {
  store().active = normalizeTunnelConfig(raw);
  return getPrivacyTunnel();
}

export function getPrivacyTunnel() {
  const active = store().active;
  return { ...active, noProxy: [...active.noProxy] };
}

function hostMatches(hostname, pattern) {
  if (pattern === "*") return true;
  if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
  return hostname === pattern || hostname.endsWith(`.${pattern}`);
}

/**
 * Proxy URL the tunnel wants for this target, or null when the request should not be tunnelled
 * (tunnel off, local/bypassed host, or a request to the tunnel's own proxy/control endpoint).
 */
export function tunnelProxyFor(targetUrl) {
  const active = store().active;
  if (!active.enabled) return null;
  const host = hostOf(targetUrl);
  if (!host) return null;
  if (ALWAYS_DIRECT.includes(host)) return null;
  if (host === active.proxyHost || (active.controlHost && host === active.controlHost)) return null;
  if (active.noProxy.some((p) => hostMatches(host, p))) return null;
  return active.proxyUrl;
}

/**
 * Compare what the internet sees with and without the tunnel (address, country, ISP).
 * `probe` is a key of TUNNEL_PROBES.
 */
export async function checkTunnel({ proxyUrl, probe = DEFAULT_TUNNEL_PROBE, timeoutMs = 15000, fetchImpl } = {}) {
  const parsed = parseTunnelProxyUrl(proxyUrl);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const def = TUNNEL_PROBES[probe];
  if (!def) return { ok: false, error: "Unknown probe" };
  const { fetch: undiciFetch, ProxyAgent, Agent } = await import("undici");
  const doFetch = fetchImpl || undiciFetch;

  const run = async (dispatcher) => {
    const started = Date.now();
    try {
      const res = await doFetch(def.url, { dispatcher, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, ms: Date.now() - started };
      const info = def.parse(await res.json());
      return { ok: !!info.ip, ...info, ms: Date.now() - started };
    } catch (e) {
      return { ok: false, error: String(e?.cause?.message || e?.message || e).slice(0, 160), ms: Date.now() - started };
    }
  };

  const tunnelAgent = new ProxyAgent({ uri: parsed.url });
  const directAgent = new Agent();
  try {
    const [tunnel, direct] = await Promise.all([run(tunnelAgent), run(directAgent)]);
    return {
      ok: tunnel.ok,
      probe: { name: probe, label: def.label },
      tunnel,
      direct,
      // The tunnel is doing its job only if the two addresses differ.
      masked: tunnel.ok && direct.ok ? tunnel.ip !== direct.ip : tunnel.ok ? null : false,
      // Same address but different country is impossible; same country with a different address is common.
      sameCountry: tunnel.ok && direct.ok && tunnel.country && direct.country ? tunnel.country === direct.country : null,
    };
  } finally {
    tunnelAgent.close().catch(() => {});
    directAgent.close().catch(() => {});
  }
}

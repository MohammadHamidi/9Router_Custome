import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ settings: {} }));
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => db.settings),
  updateSettings: vi.fn(async (u) => { db.settings = { ...db.settings, ...u }; return db.settings; }),
}));

import { selectProfile, credentialsFromEnv } from "../../docker/privacy-tunnel/profileSelect.mjs";
import { seedTunnelFromEnv } from "../../src/lib/privacyTunnelConfig.js";
import * as controlRoute from "../../src/app/api/privacy-tunnel/control/route.js";

const files = (...names) => (p) => names.some((n) => p === `/vpn/${n}`);
const pick = (names, hasCredentials) => selectProfile({ dir: "/vpn", exists: files(...names), hasCredentials });

describe("selectProfile: a premium login switches free -> pro", () => {
  it("uses free.ovpn without a login and pro.ovpn with one", () => {
    expect(pick(["free.ovpn", "pro.ovpn"], false)).toEqual({ file: "/vpn/free.ovpn", plan: "free" });
    expect(pick(["free.ovpn", "pro.ovpn"], true)).toEqual({ file: "/vpn/pro.ovpn", plan: "pro" });
  });
  it("keeps using the free profile when a login exists but there is no pro profile", () => {
    expect(pick(["free.ovpn"], true)).toEqual({ file: "/vpn/free.ovpn", plan: "free" });
  });
  it("picks pro.ovpn when it is the only file, so the status can ask for the login", () => {
    expect(pick(["pro.ovpn"], false)).toEqual({ file: "/vpn/pro.ovpn", plan: "pro" });
  });
  it("supports the single profile.ovpn layout", () => {
    expect(pick(["profile.ovpn"], false)).toEqual({ file: "/vpn/profile.ovpn", plan: "custom" });
    expect(pick(["profile.ovpn"], true)).toEqual({ file: "/vpn/profile.ovpn", plan: "custom" });
  });
  it("prefers the dedicated profiles over profile.ovpn", () => {
    expect(pick(["profile.ovpn", "free.ovpn"], false).plan).toBe("free");
  });
  it("returns null when there is no profile at all", () => {
    expect(pick([], true)).toBeNull();
  });
});

describe("credentialsFromEnv", () => {
  it("reads a username and password from the environment", () => {
    expect(credentialsFromEnv({ TUNNEL_USERNAME: "alice", TUNNEL_PASSWORD: "pw-1" }, () => "")).toEqual({ username: "alice", password: "pw-1" });
  });
  it("reads them from files (Docker secrets) and trims the trailing newline", () => {
    const read = (f) => ({ "/run/secrets/u": "alice\n", "/run/secrets/p": "pw-2\r\n" })[f];
    expect(credentialsFromEnv({ TUNNEL_USERNAME_FILE: "/run/secrets/u", TUNNEL_PASSWORD_FILE: "/run/secrets/p" }, read)).toEqual({ username: "alice", password: "pw-2" });
  });
  it("returns null when either is missing, unreadable, or contains a line break", () => {
    expect(credentialsFromEnv({}, () => "")).toBeNull();
    expect(credentialsFromEnv({ TUNNEL_USERNAME: "alice" }, () => "")).toBeNull();
    expect(credentialsFromEnv({ TUNNEL_USERNAME_FILE: "/nope", TUNNEL_PASSWORD: "p" }, () => { throw new Error("ENOENT"); })).toBeNull();
    expect(credentialsFromEnv({ TUNNEL_USERNAME: "a\nb", TUNNEL_PASSWORD: "p" }, () => "")).toBeNull();
  });
});

describe("seedTunnelFromEnv (first start only)", () => {
  const env = { PRIVACY_TUNNEL_PROXY_URL: "http://privacy-tunnel:8888", PRIVACY_TUNNEL_CONTROL_URL: "http://privacy-tunnel:9000", PRIVACY_TUNNEL_CONTROL_TOKEN: "abcdefghijklmnopqrstuvwx", PRIVACY_TUNNEL_NO_PROXY: "headroom,privacy-tunnel" };

  it("does nothing when no proxy address is given", () => {
    expect(seedTunnelFromEnv({}, undefined)).toBeNull();
    expect(seedTunnelFromEnv({ PRIVACY_TUNNEL_PROXY_URL: "  " }, undefined)).toBeNull();
  });
  it("configures the tunnel but leaves it OFF unless explicitly enabled", () => {
    const r = seedTunnelFromEnv(env, undefined);
    expect(r.value).toMatchObject({ enabled: false, proxyUrl: "http://privacy-tunnel:8888", controlUrl: "http://privacy-tunnel:9000", noProxy: "headroom,privacy-tunnel" });
    expect(r.value.controlToken).toBe("abcdefghijklmnopqrstuvwx");
  });
  it("turns it on only for PRIVACY_TUNNEL_ENABLED=true", () => {
    expect(seedTunnelFromEnv({ ...env, PRIVACY_TUNNEL_ENABLED: "true" }, undefined).value.enabled).toBe(true);
    expect(seedTunnelFromEnv({ ...env, PRIVACY_TUNNEL_ENABLED: "yes" }, undefined).value.enabled).toBe(false);
  });
  it("never overwrites a tunnel that is already configured (the dashboard wins)", () => {
    expect(seedTunnelFromEnv(env, { enabled: true, proxyUrl: "http://other:3128" })).toBeNull();
    expect(seedTunnelFromEnv(env, { controlUrl: "http://other:9000" })).toBeNull();
  });
  it("reports a bad address instead of half-configuring", () => {
    const r = seedTunnelFromEnv({ ...env, PRIVACY_TUNNEL_PROXY_URL: "socks5://x:1" }, undefined);
    expect(r.value).toBeUndefined();
    expect(r.error).toMatch(/http/);
  });
});

describe("control route: logout", () => {
  beforeEach(() => { db.settings = { privacyTunnel: { controlUrl: "http://c:9000", controlToken: "secret-token-value-123" } }; });
  afterEach(() => vi.restoreAllMocks());

  it("relays the sign-out and returns the plan", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ state: "connecting", plan: "free", message: "Signed out, switching to the free setup" }), { status: 200 }));
    const res = await controlRoute.POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ action: "logout" }) }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(spy.mock.calls[0][0]).toBe("http://c:9000/logout");
    expect(spy.mock.calls[0][1].method).toBe("POST");
    expect(spy.mock.calls[0][1].headers.Authorization).toBe("Bearer secret-token-value-123");
    expect(body.plan).toBe("free");
    expect(JSON.stringify(body)).not.toContain("secret-token-value-123");
  });
});

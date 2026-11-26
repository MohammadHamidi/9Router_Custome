import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ settings: {}, updates: [] }));
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => db.settings),
  updateSettings: vi.fn(async (u) => { db.updates.push(u); db.settings = { ...db.settings, ...u }; return db.settings; }),
}));

import { validateTunnelInput, publicTunnelConfig, validateCredentials } from "../../src/lib/privacyTunnelConfig.js";
import { setPrivacyTunnel, getPrivacyTunnel } from "../../open-sse/services/privacyTunnel.js";
import * as configRoute from "../../src/app/api/privacy-tunnel/route.js";
import * as testRoute from "../../src/app/api/privacy-tunnel/test/route.js";
import * as controlRoute from "../../src/app/api/privacy-tunnel/control/route.js";

const req = (body, method = "POST") => new Request("http://localhost/api/privacy-tunnel", { method, body: body === undefined ? undefined : JSON.stringify(body) });

beforeEach(() => { db.settings = {}; db.updates = []; setPrivacyTunnel(null); });
afterEach(() => { vi.restoreAllMocks(); setPrivacyTunnel(null); });

describe("validateTunnelInput", () => {
  it("refuses to enable without an address", () => {
    expect(validateTunnelInput({ enabled: true, proxyUrl: "" }).ok).toBe(false);
  });
  it("refuses a bad or unsupported address", () => {
    expect(validateTunnelInput({ enabled: false, proxyUrl: "socks5://h:1" }).ok).toBe(false);
    expect(validateTunnelInput({ enabled: false, proxyUrl: "nonsense" }).ok).toBe(false);
  });
  it("accepts a valid config and normalises the address", () => {
    const r = validateTunnelInput({ enabled: true, proxyUrl: "http://privacy-tunnel:8888/", controlUrl: "http://privacy-tunnel:9000/" });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ enabled: true, proxyUrl: "http://privacy-tunnel:8888", controlUrl: "http://privacy-tunnel:9000" });
  });
  it("rejects a non-http control address and an oversized bypass list", () => {
    expect(validateTunnelInput({ enabled: false, controlUrl: "file:///etc/passwd" }).ok).toBe(false);
    expect(validateTunnelInput({ enabled: false, noProxy: "a".repeat(501) }).ok).toBe(false);
  });
  it("keeps the stored token unless a new one is sent, and clears it on null", () => {
    const existing = { proxyUrl: "http://t:8888", controlToken: "secret-token-value-123" };
    expect(validateTunnelInput({ enabled: false }, existing).value.controlToken).toBe("secret-token-value-123");
    expect(validateTunnelInput({ enabled: false, controlToken: "" }, existing).value.controlToken).toBe("secret-token-value-123");
    expect(validateTunnelInput({ enabled: false, controlToken: "new-token-value-4567" }, existing).value.controlToken).toBe("new-token-value-4567");
    expect(validateTunnelInput({ enabled: false, controlToken: null }, existing).value.controlToken).toBe("");
  });
});

describe("publicTunnelConfig / validateCredentials", () => {
  it("never exposes the control token", () => {
    const pub = publicTunnelConfig({ enabled: true, proxyUrl: "http://t:8888", controlToken: "secret-token-value-123" });
    expect(JSON.stringify(pub)).not.toContain("secret-token-value-123");
    expect(pub.hasControlToken).toBe(true);
  });
  it("rejects empty, oversized and line-break credentials", () => {
    expect(validateCredentials({ username: "u", password: "p" }).ok).toBe(true);
    for (const bad of [{ username: "", password: "p" }, { username: "u", password: "" }, { username: "u\nx", password: "p" }, { username: "u", password: "p\r\nq" }, { username: "x".repeat(257), password: "p" }, {}, undefined]) {
      expect(validateCredentials(bad).ok).toBe(false);
    }
  });
});

describe("/api/privacy-tunnel", () => {
  it("PUT saves, applies immediately, and never returns the token", async () => {
    const res = await configRoute.PUT(req({ enabled: true, proxyUrl: "http://t:8888", controlUrl: "http://c:9000", controlToken: "secret-token-value-123" }, "PUT"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.active.enabled).toBe(true);
    expect(getPrivacyTunnel().enabled).toBe(true); // live, no restart
    expect(db.updates[0].privacyTunnel.controlToken).toBe("secret-token-value-123");
    expect(JSON.stringify(body)).not.toContain("secret-token-value-123");
  });
  it("PUT with a bad address answers 400 and changes nothing", async () => {
    const res = await configRoute.PUT(req({ enabled: true, proxyUrl: "socks5://x" }, "PUT"));
    expect(res.status).toBe(400);
    expect(db.updates).toHaveLength(0);
    expect(getPrivacyTunnel().enabled).toBe(false);
  });
  it("PUT can switch it off again", async () => {
    await configRoute.PUT(req({ enabled: true, proxyUrl: "http://t:8888" }, "PUT"));
    await configRoute.PUT(req({ enabled: false }, "PUT"));
    expect(getPrivacyTunnel().enabled).toBe(false);
  });
  it("GET hides the token", async () => {
    db.settings = { privacyTunnel: { enabled: false, proxyUrl: "http://t:8888", controlToken: "secret-token-value-123" } };
    const body = await (await configRoute.GET()).json();
    expect(JSON.stringify(body)).not.toContain("secret-token-value-123");
    expect(body.config.hasControlToken).toBe(true);
  });
});

describe("/api/privacy-tunnel/test", () => {
  const post = (body) => testRoute.POST(new Request("http://localhost/api/privacy-tunnel/test", { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }));

  it("asks for a saved address first", async () => {
    expect((await post()).status).toBe(400);
  });
  it("only accepts a probe by name, never a URL", async () => {
    db.settings = { privacyTunnel: { proxyUrl: "http://t:8888" } };
    for (const probe of ["http://169.254.169.254/", "https://evil.example/json", "../x", "toString", "__proto__", ""]) {
      expect((await post({ probe })).status, probe).toBe(400);
    }
  });
});

describe("/api/privacy-tunnel/control", () => {
  const withControl = () => { db.settings = { privacyTunnel: { controlUrl: "http://c:9000", controlToken: "secret-token-value-123" } }; };

  it("needs the control address and token to be set", async () => {
    expect((await controlRoute.POST(req({ action: "status" }))).status).toBe(400);
  });
  it("rejects unknown actions", async () => {
    withControl();
    expect((await controlRoute.POST(req({ action: "format-disk" }))).status).toBe(400);
  });
  it("rejects bad credentials before contacting the container", async () => {
    withControl();
    const spy = vi.spyOn(globalThis, "fetch");
    const res = await controlRoute.POST(req({ action: "credentials", username: "u\nx", password: "p" }));
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
  it("forwards credentials with the token and returns neither", async () => {
    withControl();
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ state: "connecting", message: "Credentials saved, connecting" }), { status: 200 }));
    const res = await controlRoute.POST(req({ action: "credentials", username: "alice", password: "hunter2-pass" }));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe("http://c:9000/credentials");
    expect(init.headers.Authorization).toBe("Bearer secret-token-value-123");
    expect(init.body).toContain("hunter2-pass"); // delivered to the container...
    expect(text).not.toContain("hunter2-pass"); // ...and never echoed back
    expect(text).not.toContain("secret-token-value-123");
  });
  it("reports an unreachable container without leaking details", async () => {
    withControl();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(Object.assign(new Error("boom"), { cause: { code: "ECONNREFUSED" } }));
    const res = await controlRoute.POST(req({ action: "status" }));
    const body = await res.json();
    expect(res.status).toBe(502);
    expect(body.message).toMatch(/ECONNREFUSED/);
  });
});

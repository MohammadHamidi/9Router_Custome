import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: vi.fn((body, init) => ({ status: init?.status || 200, body, headers: init?.headers })),
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, validateApiKey: mocks.validateApiKey }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));
vi.mock("@/lib/auth/dashboardSession", () => ({ verifyDashboardAuthToken: mocks.verifyDashboardAuthToken }));

const { proxy } = await import("../../src/dashboardGuard.js");
const { checkProvisioningAuth, configuredTokenHash, createFailureLimiter } = await import("../../src/lib/provisioningAuth.js");

const TOKEN = "t".repeat(64);
const HASH = crypto.createHash("sha256").update(TOKEN).digest("hex");
const PEER_TOKEN = "peer-token-fixture";
const PATH = "/api/provisioning/v1/whoami";

function request(pathname, headers = {}, { cookie = false, query = "" } = {}) {
  return {
    nextUrl: { pathname, searchParams: new URL(`http://localhost${pathname}${query}`).searchParams },
    headers: new Headers(headers),
    cookies: { get: vi.fn((n) => (cookie && n === "auth_token" ? { value: "valid-session" } : undefined)) },
    url: `http://localhost${pathname}${query}`,
  };
}
// Unique peer address per call so the per-address failure counter of one test never bleeds into another.
let n = 0;
const fromPeer = (extra = {}) => ({ "x-9r-peer-token": PEER_TOKEN, "x-9r-real-ip": `203.0.113.${++n % 250}`, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
  process.env.PROVISIONING_TOKEN_SHA256 = HASH;
  mocks.getSettings.mockResolvedValue({ requireLogin: true });
  mocks.getConsistentMachineId.mockResolvedValue("cli-token-fixture");
  // The cookie value "valid-session" is a perfectly valid dashboard session; no cookie is not.
  mocks.verifyDashboardAuthToken.mockImplementation(async (token) => token === "valid-session");
  mocks.validateApiKey.mockResolvedValue(true); // and a perfectly valid LLM API key
});
afterEach(() => { delete process.env.PROVISIONING_TOKEN_SHA256; });

describe("checkProvisioningAuth", () => {
  it("is off when the variable is unset, empty or not 64 hex characters", () => {
    for (const v of [undefined, "", "   ", "abc", "z".repeat(64), HASH + "0"]) {
      expect(checkProvisioningAuth(`Bearer ${TOKEN}`, { PROVISIONING_TOKEN_SHA256: v })).toBe("off");
    }
    expect(configuredTokenHash({})).toBeNull();
  });

  it("accepts the right token and refuses everything else", () => {
    const env = { PROVISIONING_TOKEN_SHA256: HASH };
    expect(checkProvisioningAuth(`Bearer ${TOKEN}`, env)).toBe("ok");
    expect(checkProvisioningAuth(`bearer ${TOKEN}`, env)).toBe("ok"); // scheme is case-insensitive
    expect(checkProvisioningAuth(`Bearer ${TOKEN}x`, env)).toBe("bad");
    expect(checkProvisioningAuth(TOKEN, env)).toBe("bad"); // no scheme
    expect(checkProvisioningAuth(`Basic ${TOKEN}`, env)).toBe("bad");
    expect(checkProvisioningAuth(`Bearer ${"a".repeat(600)}`, env)).toBe("bad"); // over the length cap
    expect(checkProvisioningAuth(null, env)).toBe("bad");
  });

  it("accepts an upper-case hash in the environment", () => {
    expect(checkProvisioningAuth(`Bearer ${TOKEN}`, { PROVISIONING_TOKEN_SHA256: HASH.toUpperCase() })).toBe("ok");
  });
});

describe("guard: /api/provisioning/*", () => {
  it("answers 404 for every path when the feature is off, even with a session cookie", async () => {
    delete process.env.PROVISIONING_TOKEN_SHA256;
    for (const p of [PATH, "/api/provisioning", "/api/provisioning/v1/consumers/x/keys", "/api/provisioning/anything"]) {
      const res = await proxy(request(p, fromPeer({ authorization: `Bearer ${TOKEN}` }), { cookie: true }));
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("not_found");
    }
  });

  it("lets the right token through and refuses a missing or wrong one with 401", async () => {
    expect(await proxy(request(PATH, fromPeer({ authorization: `Bearer ${TOKEN}` })))).toBe(mocks.nextResponse);
    const none = await proxy(request(PATH, fromPeer()));
    expect(none.status).toBe(401);
    expect(none.body.code).toBe("unauthorized");
    expect((await proxy(request(PATH, fromPeer({ authorization: "Bearer wrong" })))).status).toBe(401);
  });

  it("does not accept a dashboard cookie on its own", async () => {
    expect((await proxy(request(PATH, fromPeer(), { cookie: true }))).status).toBe(401);
  });

  it("does not accept a local (loopback) request without the token", async () => {
    const local = { "x-9r-peer-token": PEER_TOKEN, "x-9r-real-ip": "127.0.0.1" };
    expect((await proxy(request(PATH, local))).status).toBe(401);
  });

  it("does not accept the CLI token, x-api-key, a valid LLM key or ?key=", async () => {
    expect((await proxy(request(PATH, fromPeer({ "x-9r-cli-token": "cli-token-fixture" })))).status).toBe(401);
    expect((await proxy(request(PATH, fromPeer({ "x-api-key": TOKEN })))).status).toBe(401);
    expect((await proxy(request(PATH, fromPeer({ authorization: "Bearer sk-valid-llm-key" })))).status).toBe(401);
    expect((await proxy(request(PATH, fromPeer(), { query: `?key=${TOKEN}` }))).status).toBe(401);
  });

  it("counts failures per address and throttles them, but never a valid token", async () => {
    const headers = { "x-9r-peer-token": PEER_TOKEN, "x-9r-real-ip": "198.51.100.7" };
    let last;
    for (let i = 0; i < 25; i++) last = await proxy(request(PATH, { ...headers, authorization: "Bearer wrong" }));
    expect(last.status).toBe(429);
    expect(last.body.code).toBe("rate_limited");
    expect(Number(last.headers["Retry-After"])).toBeGreaterThan(0);
    // Same address, right token: still allowed, so an attacker cannot lock the real caller out.
    expect(await proxy(request(PATH, { ...headers, authorization: `Bearer ${TOKEN}` }))).toBe(mocks.nextResponse);
  });

  it("leaves the other /api rules unchanged", async () => {
    expect((await proxy(request("/api/keys", fromPeer()))).status).toBe(401); // no cookie, no CLI token
  });
});

describe("createFailureLimiter", () => {
  it("resets after its window and stays bounded under many distinct keys", () => {
    let t = 0;
    const lim = createFailureLimiter({ max: 2, windowMs: 1000, maxKeys: 5, now: () => t });
    expect(lim.hit("a").limited).toBe(false);
    expect(lim.hit("a").limited).toBe(false);
    expect(lim.hit("a").limited).toBe(true);
    t = 1500;
    expect(lim.hit("a").limited).toBe(false);
    for (let i = 0; i < 50; i++) lim.hit(`k${i}`); // must not grow without limit or throw
  });
});

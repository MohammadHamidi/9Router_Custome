// handleChat wired to the request gate with per-consumer limits. The upstream (handleChatCore) is a
// fake that returns a stream held open until the test ends it, so slot ownership is observable.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({ owners: {}, keys: {} }));
const mocks = vi.hoisted(() => ({ handleChatCore: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({
    requireApiKey: false,
    requestQueue: { openai: { enabled: true, maxConcurrent: 2, minIntervalMs: 0, maxQueue: 50, maxWaitMs: 180000 } },
  }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null }));
vi.mock("@/lib/db/repos/provisioningRepo.js", () => ({ getKeyConsumerLimits: async (k) => fx.owners[k] || null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: async () => ({ connectionId: "acc-1", connectionName: "A", apiKey: "upstream" }),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c, updateProviderCredentials: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { getRequestGate } = await import("../../open-sse/services/requestGate.js");

const held = [];
function heldStream() {
  let ctrl;
  const body = new ReadableStream({ start(c) { ctrl = c; c.enqueue(new TextEncoder().encode("data: {}\n\n")); } });
  const h = { end: () => { try { ctrl.close(); } catch { /* already cancelled */ } } };
  held.push(h);
  return { success: true, response: new Response(body, { headers: { "content-type": "text/event-stream" } }) };
}

const req = (key, signal, extra = {}) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...extra },
  body: JSON.stringify({ model: "openai/gpt-x", stream: true, messages: [{ role: "user", content: "hi" }] }),
  signal,
});
const tick = () => new Promise((r) => setTimeout(r, 10));
const load = (id) => getRequestGate().getConsumerLoad(id);

beforeEach(() => {
  vi.clearAllMocks();
  held.length = 0;
  fx.keys = {};
  fx.owners = {
    "sk-a": { externalId: "inst-a", maxConcurrentRequests: null, maxQueuedRequests: 1 },
    "sk-b": { externalId: "inst-b", maxConcurrentRequests: null, maxQueuedRequests: null },
  };
  mocks.handleChatCore.mockImplementation(async () => heldStream());
});

describe("handleChat + per-consumer gate", () => {
  it("caps a consumer at max(1, global-1)=1, admits another consumer, and 429s past the waiting limit", async () => {
    const a1 = new AbortController();
    const r1 = await handleChat(req("sk-a", a1.signal));
    expect(r1.status).toBe(200);
    expect(load("inst-a")).toEqual({ inFlight: 1, queued: 0 });

    const p2 = handleChat(req("sk-a"));
    await tick();
    expect(load("inst-a")).toEqual({ inFlight: 1, queued: 1 }); // waits although a global slot is free

    const r3 = await handleChat(req("sk-a")); // waiting limit is 1
    expect(r3.status).toBe(429);
    expect(r3.headers.get("Retry-After")).toMatch(/^\d+$/);

    const rb = await handleChat(req("sk-b")); // other consumer is not blocked behind a2
    expect(rb.status).toBe(200);
    expect(load("inst-b").inFlight).toBe(1);

    a1.abort(); // client hangs up mid-stream
    await r1.body.cancel().catch(() => {});
    const r2 = await p2;
    expect(r2.status).toBe(200);
    expect(load("inst-a")).toEqual({ inFlight: 1, queued: 0 });

    await r2.body.cancel();
    await rb.body.cancel();
    expect(load("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    expect(load("inst-b")).toEqual({ inFlight: 0, queued: 0 });
    expect(getRequestGate().getLoad("openai:acc-1")).toEqual({ inFlight: 0, queued: 0 });
  });

  it("releases on stream end, upstream error and a thrown error; 10 aborted streams leak nothing", async () => {
    const r = await handleChat(req("sk-a"));
    held[0].end();
    await r.text();
    expect(load("inst-a").inFlight).toBe(0);

    mocks.handleChatCore.mockImplementationOnce(async () => ({ success: false, status: 503, error: "down", response: new Response("down", { status: 503 }) }));
    expect((await handleChat(req("sk-a"))).status).toBe(503);
    expect(load("inst-a").inFlight).toBe(0);

    mocks.handleChatCore.mockImplementationOnce(async () => { throw new Error("boom"); });
    await expect(handleChat(req("sk-a"))).rejects.toThrow("boom");
    expect(load("inst-a").inFlight).toBe(0);

    for (let i = 0; i < 10; i++) {
      const c = new AbortController();
      const s = await handleChat(req("sk-a", c.signal));
      expect(s.status).toBe(200);
      c.abort();
    }
    expect(load("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    const last = await handleChat(req("sk-a"));
    expect(last.status).toBe(200);
    await last.body.cancel();
  });

  it("a key without a consumer keeps the shared limits only (2 at once)", async () => {
    const x1 = await handleChat(req("sk-dashboard"));
    const x2 = await handleChat(req("sk-dashboard"));
    expect(getRequestGate().getLoad("openai:acc-1").inFlight).toBe(2);
    await x1.body.cancel(); await x2.body.cancel();
    expect(getRequestGate()._consumers.size).toBe(0);
  });

  it("a key sent as x-goog-api-key is recognised (limits and usage see the same key as the guard)", async () => {
    const r = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": "sk-a" },
      body: JSON.stringify({ model: "openai/gpt-x", stream: true, messages: [] }),
    }));
    expect(load("inst-a").inFlight).toBe(1);
    expect(mocks.handleChatCore.mock.calls.at(-1)[0].apiKey).toBe("sk-a");
    await r.body.cancel();
  });
});

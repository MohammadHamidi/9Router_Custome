// Provisioning: per-consumer limits (storage, validation, migration 003), the usage report, the
// key format, and that chat/streaming usage is recorded under the client's key. Real temp database.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "abcdef0123456789") }));

const TOKEN = "q".repeat(64);
const HASH = crypto.createHash("sha256").update(TOKEN).digest("hex");
const originalEnv = { DATA_DIR: process.env.DATA_DIR, HASH: process.env.PROVISIONING_TOKEN_SHA256, SECRET: process.env.API_KEY_SECRET };
const dirs = [];

let db, getAdapter, repo, R;

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-prov2-"));
  dirs.push(dir);
  process.env.DATA_DIR = dir;
  delete globalThis._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ getAdapter } = await import("@/lib/db/driver.js"));
  repo = await import("@/lib/db/repos/provisioningRepo.js");
  R = {
    whoami: await import("../../src/app/api/provisioning/v1/whoami/route.js"),
    consumer: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/route.js"),
    keys: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/keys/route.js"),
    revoke: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/keys/[keyId]/revoke/route.js"),
    usage: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/usage/route.js"),
  };
}

async function call(handler, method, url, { body, params = {}, auth = true } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = `Bearer ${TOKEN}`;
  const req = new Request(`http://localhost${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handler(req, { params: Promise.resolve(params) });
  return { status: res.status, json: await res.json() };
}
const put = (id, body) => call(R.consumer.PUT, "PUT", `/c/${id}`, { body, params: { externalId: id } });
const del = (id) => call(R.consumer.DELETE, "DELETE", `/c/${id}`, { params: { externalId: id } });
const mint = (id, body = {}) => call(R.keys.POST, "POST", `/c/${id}/keys`, { body, params: { externalId: id } });
const revoke = (id, keyId) => call(R.revoke.POST, "POST", `/c/${id}/keys/${keyId}/revoke`, { body: {}, params: { externalId: id, keyId } });
const usage = (id, q = "", o = {}) => call(R.usage.GET, "GET", `/c/${id}/usage${q}`, { params: { externalId: id }, ...o });

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const record = (apiKey, timestamp, extra = {}) => db.saveRequestUsage({
  provider: "testprov", model: "m-a", connectionId: "c1", apiKey, endpoint: "/v1/chat/completions", // no price set: cost 0
  tokens: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 5 }, timestamp, ...extra,
});

beforeAll(async () => {
  process.env.PROVISIONING_TOKEN_SHA256 = HASH;
  await boot();
});
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of [["DATA_DIR", originalEnv.DATA_DIR], ["PROVISIONING_TOKEN_SHA256", originalEnv.HASH], ["API_KEY_SECRET", originalEnv.SECRET]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe("consumer limits", () => {
  it("default to null (gateway default) and are returned on every consumer response", async () => {
    const r = await put("lim-1", { displayName: "x" });
    expect(r.status).toBe(201);
    expect(r.json.limits).toEqual({ maxConcurrentRequests: null, maxQueuedRequests: null });
  });

  it("are stored, partially updated, kept when omitted, and reset with null", async () => {
    expect((await put("lim-2", { limits: { maxConcurrentRequests: 2, maxQueuedRequests: 4 } })).json.limits).toEqual({ maxConcurrentRequests: 2, maxQueuedRequests: 4 });
    expect((await put("lim-2", { displayName: "renamed" })).json.limits).toEqual({ maxConcurrentRequests: 2, maxQueuedRequests: 4 });
    expect((await put("lim-2", { limits: { maxQueuedRequests: 7 } })).json.limits).toEqual({ maxConcurrentRequests: 2, maxQueuedRequests: 7 });
    expect((await put("lim-2", { limits: { maxConcurrentRequests: null } })).json.limits).toEqual({ maxConcurrentRequests: null, maxQueuedRequests: 7 });
    const a = await getAdapter();
    expect(a.get(`SELECT COUNT(*) AS n FROM provisioningAudit WHERE externalId = 'lim-2'`).n).toBe(4);
    await put("lim-2", { limits: { maxQueuedRequests: 7 } }); // unchanged: no new audit row
    expect(a.get(`SELECT COUNT(*) AS n FROM provisioningAudit WHERE externalId = 'lim-2'`).n).toBe(4);
  });

  it("rejects bad limits with 422", async () => {
    for (const limits of [[], "1", { maxConcurrentRequests: 0 }, { maxConcurrentRequests: 1.5 }, { maxConcurrentRequests: "2" },
      { maxQueuedRequests: -1 }, { maxQueuedRequests: 1001 }, { maxConcurent: 1 }, null]) {
      const r = await put("lim-3", { limits });
      expect(r.status, JSON.stringify(limits)).toBe(422);
      expect(r.json.code).toBe("invalid_request");
    }
  });

  it("the gate reads a key's consumer limits; dashboard keys have none", async () => {
    await put("lim-4", { limits: { maxConcurrentRequests: 3 } });
    const k = (await mint("lim-4")).json;
    expect(await repo.getKeyConsumerLimits(k.key)).toEqual({ externalId: "lim-4", maxConcurrentRequests: 3, maxQueuedRequests: null });
    const keysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    const dash = await keysRepo.createApiKey("dashboard", "abcdef0123456789");
    expect(await repo.getKeyConsumerLimits(dash.key)).toBeNull();
    expect(await repo.getKeyConsumerLimits("sk-unknown")).toBeNull();
    expect(await repo.getKeyConsumerLimits(null)).toBeNull();
  });
});

describe("key format", () => {
  it("new keys carry a 128-bit keyId from crypto.randomBytes and round-trip through parseApiKey", async () => {
    const spy = vi.spyOn(crypto, "randomBytes");
    const mod = await import("@/shared/utils/apiKey");
    const { key, keyId } = mod.generateApiKeyWithMachine("abcdef0123456789");
    expect(spy).toHaveBeenCalledWith(16);
    spy.mockRestore();
    expect(keyId).toMatch(/^[0-9a-f]{32}$/); // 32 hex = 128 bits
    expect(key).toMatch(/^sk-abcdef0123456789-[0-9a-f]{32}-[0-9a-f]{8}$/);
    expect(mod.parseApiKey(key)).toEqual({ machineId: "abcdef0123456789", keyId, isNewFormat: true });
    expect(mod.parseApiKey(key.slice(0, -1) + (key.endsWith("0") ? "1" : "0"))).toBeNull(); // bad check digits
    const many = new Set(Array.from({ length: 200 }, () => mod.generateApiKeyWithMachine("abcdef0123456789").keyId));
    expect(many.size).toBe(200);
  });

  it("old 6-character keys still parse and still authenticate", async () => {
    const mod = await import("@/shared/utils/apiKey");
    const crc = crypto.createHmac("sha256", process.env.API_KEY_SECRET || "endpoint-proxy-api-key-secret").update("abcdef0123456789" + "a1b2c3").digest("hex").slice(0, 8);
    const old = `sk-abcdef0123456789-a1b2c3-${crc}`;
    expect(mod.parseApiKey(old)).toEqual({ machineId: "abcdef0123456789", keyId: "a1b2c3", isNewFormat: true });
    const a = await getAdapter();
    a.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES('old6', ?, 'legacy', 'abcdef0123456789', 1, '2020-01-01T00:00:00.000Z')`, [old]);
    const keysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    expect(await keysRepo.validateApiKey(old)).toBe(true);
  });

  it("provisioned keys use the new format", async () => {
    await put("fmt-1", {});
    const k = (await mint("fmt-1")).json;
    expect(k.key).toMatch(/^sk-[0-9a-f]{16}-[0-9a-f]{32}-[0-9a-f]{8}$/);
  });

  it("whoami reports whether a key secret is configured, never the value", async () => {
    delete process.env.API_KEY_SECRET;
    expect((await call(R.whoami.GET, "GET", "/w")).json.keySecretConfigured).toBe(false);
    process.env.API_KEY_SECRET = "endpoint-proxy-api-key-secret";
    expect((await call(R.whoami.GET, "GET", "/w")).json.keySecretConfigured).toBe(false);
    process.env.API_KEY_SECRET = "s".repeat(40);
    const r = await call(R.whoami.GET, "GET", "/w");
    expect(r.json.keySecretConfigured).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain("s".repeat(40));
  });
});

describe("usage report", () => {
  it("404 for an unknown consumer, 401 without the token", async () => {
    expect((await usage("nobody")).status).toBe(404);
    expect((await usage("nobody", "", { auth: false })).status).toBe(401);
  });

  it("validates dates like the STT gateway contract", async () => {
    await put("use-v", {});
    for (const q of ["?to=2026-01-10", "?from=2026-02-30", "?from=2026-1-1", "?from=", "?from=2026-03-02&to=2026-03-01", "?from=2025-01-01&to=2026-01-02"]) {
      const r = await usage("use-v", q);
      expect(r.status, q).toBe(422);
      expect(r.json.code).toBe("invalid_request");
    }
    expect((await usage("use-v", "?from=2025-01-01&to=2026-01-01")).status).toBe(200); // 366 days
    const d = await usage("use-v");
    expect(d.json).toMatchObject({ from: daysAgo(29), to: today(), timezone: "UTC" });
    expect((await usage("use-v", "?from=2026-01-05")).json).toMatchObject({ from: "2026-01-05", to: today() });
  });

  it("sums every key of the consumer (revoked included), per model, and nothing of other consumers", async () => {
    await put("use-a", {});
    await put("use-b", {});
    const a1 = (await mint("use-a", { label: "one" })).json;
    const a2 = (await mint("use-a", { label: "two" })).json;
    const b1 = (await mint("use-b")).json;

    await record(a1.key, "2026-03-01T10:00:00.000Z");
    await record(a2.key, "2026-03-02T23:59:59.999Z");
    await record(a2.key, "2026-03-02T12:00:00.000Z", { model: "m-b", tokens: { prompt_tokens: 1, completion_tokens: 1 } });
    await record(a1.key, "2026-02-28T23:59:59.999Z"); // day before the period
    await record(a1.key, "2026-03-03T00:00:00.000Z"); // day after
    await record(b1.key, "2026-03-01T11:00:00.000Z"); // other consumer
    await record(undefined, "2026-03-01T12:00:00.000Z"); // no key
    await revoke("use-a", a1.id); // past usage of a revoked key still counts

    const r = await usage("use-a", "?from=2026-03-01&to=2026-03-02");
    expect(r.status).toBe(200);
    expect(r.json.totals).toEqual({ requests: 3, promptTokens: 201, completionTokens: 21, cachedTokens: 10, cost: 0 });
    expect(r.json.byModel).toEqual([
      { model: "m-a", provider: "testprov", requests: 2, promptTokens: 200, completionTokens: 20, cachedTokens: 10, cost: 0 },
      { model: "m-b", provider: "testprov", requests: 1, promptTokens: 1, completionTokens: 1, cachedTokens: 0, cost: 0 },
    ]);
    const b = await usage("use-b", "?from=2026-03-01&to=2026-03-02");
    expect(b.json.totals.requests).toBe(1);
  });

  it("a disabled consumer still reports", async () => {
    await put("use-d", {});
    const k = (await mint("use-d")).json;
    await record(k.key, "2026-04-01T10:00:00.000Z");
    await del("use-d");
    const r = await usage("use-d", "?from=2026-04-01&to=2026-04-01");
    expect(r.status).toBe(200);
    expect(r.json.disabledAt).toBeTruthy();
    expect(r.json.totals.requests).toBe(1);
  });

  it("chat (buffered) and streaming chat usage are recorded under the client key and show up", async () => {
    await put("use-s", {});
    const k = (await mint("use-s")).json;
    const { saveUsageStats } = await import("../../open-sse/handlers/chatCore/requestDetail.js");
    const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
    saveUsageStats({ provider: "antigravity", model: "gemini-3.8-flash", tokens: { prompt_tokens: 7, completion_tokens: 3 }, connectionId: "c1", apiKey: k.key, endpoint: "/v1/chat/completions", silent: true });
    const { onStreamComplete } = buildOnStreamComplete({ provider: "antigravity", model: "gemini-3.8-flash", connectionId: "c1", apiKey: k.key, requestStartTime: Date.now() - 5, body: {}, stream: true, clientRawRequest: { endpoint: "/v1/responses" } });
    onStreamComplete({ content: "hi" }, { prompt_tokens: 11, completion_tokens: 2 }, Date.now());

    const a = await getAdapter();
    await vi.waitFor(() => expect(a.get(`SELECT COUNT(*) AS n FROM usageHistory WHERE apiKey = ?`, [k.key]).n).toBe(2));
    const r = await usage("use-s");
    expect(r.json.totals).toMatchObject({ requests: 2, promptTokens: 18, completionTokens: 5 });
  });
});

describe("migration 003 on an existing database", () => {
  it("adds the limit columns and the usage index, keeps consumers, and can run twice", async () => {
    await boot();
    const a = await getAdapter();
    a.run(`INSERT INTO consumers(externalId, labels, allowModels, createdAt, updatedAt) VALUES('pre', '{}', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    a.exec("DROP INDEX IF EXISTS idx_uh_apikey");
    for (const c of ["maxConcurrentRequests", "maxQueuedRequests"]) a.exec(`ALTER TABLE consumers DROP COLUMN ${c}`);
    const { setMetaSync } = await import("@/lib/db/helpers/metaStore.js");
    setMetaSync(a, "schemaVersion", 2);
    a.close?.();

    delete globalThis._dbAdapter;
    vi.resetModules();
    const db2 = await import("@/lib/db/index.js");
    await db2.initDb();
    const { getAdapter: get2 } = await import("@/lib/db/driver.js");
    const b = await get2();
    const cols = new Set(b.all(`PRAGMA table_info(consumers)`).map((r) => r.name));
    expect(cols.has("maxConcurrentRequests") && cols.has("maxQueuedRequests")).toBe(true);
    expect(b.get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_uh_apikey'`)?.name).toBe("idx_uh_apikey");
    const repo2 = await import("@/lib/db/repos/provisioningRepo.js");
    expect((await repo2.getConsumer("pre")).limits).toEqual({ maxConcurrentRequests: null, maxQueuedRequests: null });
    const m003 = (await import("@/lib/db/migrations/003-consumer-limits.js")).default;
    expect(() => m003.up(b)).not.toThrow();
  });
});

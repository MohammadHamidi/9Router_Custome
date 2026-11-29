// Provisioning API against a real (temporary) database: the routes, the repo, the migration and
// how a provisioned key behaves in the guard and the engine's model-access check.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "abcdef0123456789") }));

const TOKEN = "p".repeat(64);
const HASH = crypto.createHash("sha256").update(TOKEN).digest("hex");
const originalEnv = { DATA_DIR: process.env.DATA_DIR, HASH: process.env.PROVISIONING_TOKEN_SHA256 };
const dirs = [];

let db, getAdapter, keys, guard, access, R;

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-prov-"));
  dirs.push(dir);
  process.env.DATA_DIR = dir;
  // The driver keeps its connection on `global` (to survive Next.js hot reload), which
  // vi.resetModules() does not clear, so drop it to get a genuinely new database.
  delete globalThis._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ getAdapter } = await import("@/lib/db/driver.js"));
  keys = await import("@/lib/db/repos/apiKeysRepo.js");
  guard = await import("../../src/dashboardGuard.js");
  access = await import("../../src/sse/services/keyAccess.js");
  R = {
    whoami: await import("../../src/app/api/provisioning/v1/whoami/route.js"),
    consumer: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/route.js"),
    keys: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/keys/route.js"),
    revoke: await import("../../src/app/api/provisioning/v1/consumers/[externalId]/keys/[keyId]/revoke/route.js"),
  };
}

async function call(handler, method, url, { body, params = {}, auth = true, raw } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = `Bearer ${TOKEN}`;
  const req = new Request(`http://localhost${url}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const res = await handler(req, { params: Promise.resolve(params) });
  return { status: res.status, json: await res.json() };
}
const put = (id, body, o) => call(R.consumer.PUT, "PUT", `/api/provisioning/v1/consumers/${id}`, { body, params: { externalId: id }, ...o });
const del = (id, q = "") => call(R.consumer.DELETE, "DELETE", `/api/provisioning/v1/consumers/${id}${q}`, { params: { externalId: id } });
const mint = (id, body = {}) => call(R.keys.POST, "POST", `/api/provisioning/v1/consumers/${id}/keys`, { body, params: { externalId: id } });
const list = (id) => call(R.keys.GET, "GET", `/api/provisioning/v1/consumers/${id}/keys`, { params: { externalId: id } });
const revoke = (id, keyId, body = {}) => call(R.revoke.POST, "POST", `/api/provisioning/v1/consumers/${id}/keys/${keyId}/revoke`, { body, params: { externalId: id, keyId } });

// A request as the public internet would send it to /v1: no peer headers, so never "local".
const llmRequest = (key) => ({
  nextUrl: { pathname: "/v1/chat/completions", searchParams: new URLSearchParams() },
  headers: new Headers({ authorization: `Bearer ${key}` }),
  cookies: { get: () => undefined },
  url: "http://localhost/v1/chat/completions",
});

beforeAll(async () => {
  process.env.PROVISIONING_TOKEN_SHA256 = HASH;
  await boot();
});
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of [["DATA_DIR", originalEnv.DATA_DIR], ["PROVISIONING_TOKEN_SHA256", originalEnv.HASH]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe("auth at the route (second check behind the guard)", () => {
  it("401 without the token, 401 with a wrong one, 200 with the right one", async () => {
    expect((await call(R.whoami.GET, "GET", "/x", { auth: false })).status).toBe(401);
    const wrong = new Request("http://localhost/x", { headers: { authorization: "Bearer nope" } });
    expect((await R.whoami.GET(wrong)).status).toBe(401);
    const ok = await call(R.whoami.GET, "GET", "/x");
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ service: "9router", contract: "provisioning/v1" });
    expect(typeof ok.json.version).toBe("string");
  });

  it("404 on every route when the feature is off", async () => {
    delete process.env.PROVISIONING_TOKEN_SHA256;
    try {
      expect((await call(R.whoami.GET, "GET", "/x")).status).toBe(404);
      expect((await put("off-test", {})).status).toBe(404);
    } finally {
      process.env.PROVISIONING_TOKEN_SHA256 = HASH;
    }
  });
});

describe("consumers", () => {
  it("PUT twice with the same body: 201 then 200, one row, one audit entry", async () => {
    const body = { displayName: "Korsi demo", labels: { slug: "demo" }, allowModels: ["ag/gemini-3.8-flash"], reason: "deploy demo" };
    const first = await put("inst-1", body);
    const second = await put("inst-1", body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(first.json).toMatchObject({ externalId: "inst-1", displayName: "Korsi demo", labels: { slug: "demo" }, allowModels: ["ag/gemini-3.8-flash"], disabledAt: null });
    expect(second.json.updatedAt).toBe(first.json.updatedAt); // an identical retry changes nothing
    const a = await getAdapter();
    expect(a.get(`SELECT COUNT(*) AS n FROM consumers WHERE externalId = 'inst-1'`).n).toBe(1);
    expect(a.get(`SELECT COUNT(*) AS n FROM provisioningAudit WHERE externalId = 'inst-1' AND action = 'consumer.upsert'`).n).toBe(1);
  });

  it("rejects bad input with 422 invalid_request", async () => {
    for (const id of ["-bad", "has space", "a".repeat(129), "x/y"]) {
      const r = await put(id, {});
      expect(r.status).toBe(422);
      expect(r.json.code).toBe("invalid_request");
    }
    expect((await put("inst-2", { allowModel: ["typo"] })).status).toBe(422); // unknown field
    expect((await put("inst-2", { allowModels: "ag/x" })).status).toBe(422);
    expect((await put("inst-2", { labels: { a: 1 } })).status).toBe(422);
    expect((await put("inst-2", { reason: "line\nbreak" })).status).toBe(422);
    expect((await put("inst-2", undefined, { raw: "{not json" })).status).toBe(422);
    expect((await put("inst-2", undefined, { raw: "[]" })).status).toBe(422);
  });

  it("leaving allowModels out of a later PUT keeps the restriction instead of widening it", async () => {
    await put("inst-3", { allowModels: ["ag/gemini-3.8-flash"] });
    const again = await put("inst-3", { displayName: "renamed" });
    expect(again.json.allowModels).toEqual(["ag/gemini-3.8-flash"]);
    expect(again.json.displayName).toBe("renamed");
  });

  it("changing allowModels updates the access of the consumer's live keys, and [] means unrestricted", async () => {
    await put("inst-4", { allowModels: ["ag/gemini-3.8-flash"] });
    const k = (await mint("inst-4")).json;
    expect((await keys.getApiKeyById(k.id)).access).toEqual({ restricted: true, allow: ["ag/gemini-3.8-flash"] });
    await put("inst-4", { allowModels: ["ag/gemini-3.8-flash", "ag/gemini-3.1-pro-low"] });
    expect((await keys.getApiKeyById(k.id)).access.allow).toHaveLength(2);
    await put("inst-4", { allowModels: [] });
    expect((await keys.getApiKeyById(k.id)).access).toEqual({ restricted: false, allow: [] });
  });
});

describe("keys", () => {
  it("returns the key once; the list never carries it", async () => {
    await put("inst-5", { allowModels: ["ag/gemini-3.8-flash"] });
    const made = await mint("inst-5", { label: "korsi-op:abc", reason: "deploy" });
    expect(made.status).toBe(201);
    expect(made.json.key).toMatch(/^sk-abcdef0123456789-[0-9a-f]{32}-[0-9a-f]{8}$/); // 128-bit keyId
    expect(made.json).toMatchObject({ label: "korsi-op:abc", access: { restricted: true, allow: ["ag/gemini-3.8-flash"] } });

    const listed = await list("inst-5");
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.json)).not.toContain(made.json.key);
    expect(listed.json.keys[0]).toMatchObject({ id: made.json.id, label: "korsi-op:abc", keyPrefix: made.json.key.slice(0, 10), isActive: true, revokedAt: null });
    expect(listed.json.keys[0].key).toBeUndefined();

    const stored = await keys.getApiKeyByKey(made.json.key);
    expect(stored).toMatchObject({ name: "korsi:inst-5:korsi-op:abc", createdBy: "provisioning", externalId: "inst-5" });
  });

  it("is not idempotent: the same call mints a second, different key", async () => {
    await put("inst-6", {});
    const a = (await mint("inst-6", { label: "same" })).json;
    const b = (await mint("inst-6", { label: "same" })).json;
    expect(a.key).not.toBe(b.key);
    expect((await list("inst-6")).json.keys).toHaveLength(2);
  });

  it("20 parallel mints all succeed with distinct keys", async () => {
    await put("inst-7", {});
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => mint("inst-7", { label: `l${i}` })));
    expect(out.every((r) => r.status === 201)).toBe(true);
    expect(new Set(out.map((r) => r.json.key)).size).toBe(20);
  });

  it("unknown consumer is 404; label survives exactly as sent for crash recovery", async () => {
    expect((await mint("nobody")).status).toBe(404);
    expect((await list("nobody")).status).toBe(404);
    await put("inst-8", {});
    const label = "korsi-op:3f2a-9c1d";
    await mint("inst-8", { label });
    expect((await list("inst-8")).json.keys[0].label).toBe(label);
  });
});

describe("revoking", () => {
  it("is idempotent, keeps the first revokedAt, and kills the key for /v1", async () => {
    await put("inst-9", {});
    const k = (await mint("inst-9")).json;
    expect(await keys.validateApiKey(k.key)).toBe(true);
    expect(await guard.proxy(llmRequest(k.key))).not.toMatchObject({ status: 401 });

    const first = await revoke("inst-9", k.id, { reason: "rotated" });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ id: k.id, isActive: false, revokeReason: "rotated" });
    expect(first.json.revokedAt).toBeTruthy();

    const second = await revoke("inst-9", k.id, { reason: "different" });
    expect(second.status).toBe(200);
    expect(second.json.revokedAt).toBe(first.json.revokedAt);
    expect(second.json.revokeReason).toBe("rotated");

    expect(await keys.validateApiKey(k.key)).toBe(false);
    const res = await guard.proxy(llmRequest(k.key));
    expect(res.status).toBe(401);
    const a = await getAdapter();
    expect(a.get(`SELECT COUNT(*) AS n FROM provisioningAudit WHERE keyId = ? AND action = 'key.revoke'`, [k.id]).n).toBe(1);
  });

  it("another consumer cannot revoke it: 404, key stays active", async () => {
    await put("owner", {}); await put("intruder", {});
    const k = (await mint("owner")).json;
    expect((await revoke("intruder", k.id)).status).toBe(404);
    expect((await revoke("owner", "no-such-id")).status).toBe(404);
    expect(await keys.validateApiKey(k.key)).toBe(true);
    // A dashboard-made key has no owner, so no consumer can reach it either.
    const dashKey = await keys.createApiKey("dash", "abcdef0123456789");
    expect((await revoke("owner", dashKey.id)).status).toBe(404);
    expect(await keys.validateApiKey(dashKey.key)).toBe(true);
  });

  it("the dashboard cannot bring a revoked key back, and deleting it only revokes", async () => {
    await put("inst-10", {});
    const k = (await mint("inst-10")).json;
    await revoke("inst-10", k.id);
    const toggled = await keys.updateApiKey(k.id, { isActive: true });
    expect(toggled.isActive).toBe(false);
    expect(await keys.validateApiKey(k.key)).toBe(false);

    const k2 = (await mint("inst-10")).json;
    expect(await keys.deleteApiKey(k2.id)).toBe(true);
    const row = await keys.getApiKeyById(k2.id); // the row survives so usage keeps its owner
    expect(row).toMatchObject({ isActive: false, externalId: "inst-10" });
    expect(row.revokedAt).toBeTruthy();
    // Keys that did not come from provisioning are still deleted for real.
    const plain = await keys.createApiKey("plain", "abcdef0123456789");
    expect(await keys.deleteApiKey(plain.id)).toBe(true);
    expect(await keys.getApiKeyById(plain.id)).toBeNull();
  });
});

describe("deleting a consumer", () => {
  it("revokes every key, then refuses new keys and updates with 409; repeating it is a no-op", async () => {
    await put("inst-11", {});
    const k1 = (await mint("inst-11")).json;
    const k2 = (await mint("inst-11")).json;
    await revoke("inst-11", k1.id, { reason: "earlier" });

    const first = await del("inst-11", "?reason=instance%20removed");
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ externalId: "inst-11", revokedKeys: 1 }); // k1 was already revoked
    expect(first.json.disabledAt).toBeTruthy();
    expect(await keys.validateApiKey(k1.key)).toBe(false);
    expect(await keys.validateApiKey(k2.key)).toBe(false);

    const mintAfter = await mint("inst-11");
    expect(mintAfter.status).toBe(409);
    expect(mintAfter.json.code).toBe("consumer_disabled");
    expect((await put("inst-11", { displayName: "back" })).status).toBe(409);

    const second = await del("inst-11");
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ revokedKeys: 0, disabledAt: first.json.disabledAt });
    expect((await list("inst-11")).json.keys.every((k) => k.revokedAt)).toBe(true); // history is kept
  });

  it("unknown consumer is 404; a bad reason is 422", async () => {
    expect((await del("never-existed")).status).toBe(404);
    expect((await del("inst-11", `?reason=${"x".repeat(300)}`)).status).toBe(422);
  });
});

describe("model access of a provisioned key in the engine", () => {
  it("allows the listed model and denies another", async () => {
    await put("inst-12", { allowModels: ["ag/gemini-3.8-flash"] });
    const k = (await mint("inst-12")).json;
    const ctx = await access.getKeyAccessContext(new Request("http://localhost/v1/chat/completions", { headers: { authorization: `Bearer ${k.key}` } }));
    expect(ctx).not.toBeNull();
    expect(await access.enforceKeyAccess(ctx, "ag/gemini-3.8-flash")).toBeNull();
    const denied = await access.enforceKeyAccess(ctx, "ag/claude-opus-5-5");
    expect(denied.status).toBe(403);
  });
});

describe("logs and audit never hold a secret", () => {
  it("no console output contains the token, a key, or a label/reason", async () => {
    const lines = [];
    const spies = ["log", "info", "warn", "error", "debug"].map((m) => vi.spyOn(console, m).mockImplementation((...a) => lines.push(a.map(String).join(" "))));
    try {
      await put("inst-13", { displayName: "SECRETMARK-name", labels: { k: "SECRETMARK-label" }, reason: "SECRETMARK-reason" });
      const k = (await mint("inst-13", { label: "SECRETMARK-keylabel", reason: "SECRETMARK-why" })).json;
      await list("inst-13");
      await call(R.keys.POST, "POST", "/x", { auth: false, body: { label: "SECRETMARK-noauth" }, params: { externalId: "inst-13" } });
      await put("inst-13", undefined, { raw: "SECRETMARK-{bad" });
      await revoke("inst-13", k.id, { reason: "SECRETMARK-revoke" });
      await del("inst-13", "?reason=SECRETMARK-delete");
      const text = lines.join("\n");
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(k.key);
      expect(text).not.toContain("SECRETMARK-");

      const a = await getAdapter();
      const audit = JSON.stringify(a.all(`SELECT * FROM provisioningAudit`));
      expect(audit).not.toContain(k.key);
      expect(audit).not.toContain(TOKEN);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe("migration 002 on an existing database", () => {
  it("adds the new structure, leaves old keys valid, and can run twice", async () => {
    await boot(); // a second, empty database
    const a = await getAdapter();
    // Put the database back the way it looked before 002.
    a.exec("DROP INDEX IF EXISTS idx_ak_external");
    for (const c of ["externalId", "label", "createdBy", "revokedAt", "revokeReason"]) a.exec(`ALTER TABLE apiKeys DROP COLUMN ${c}`);
    a.exec("DROP TABLE consumers");
    a.exec("DROP TABLE provisioningAudit");
    a.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow) VALUES('old1', 'sk-old-key', 'legacy', 'm', 1, '2020-01-01T00:00:00.000Z', 1, '["ag/x"]')`);
    const { setMetaSync } = await import("@/lib/db/helpers/metaStore.js");
    setMetaSync(a, "schemaVersion", 1);
    a.close?.();

    delete globalThis._dbAdapter; // reopen the same file as a new process would
    vi.resetModules();
    const db2 = await import("@/lib/db/index.js");
    await db2.initDb();
    const { getAdapter: get2 } = await import("@/lib/db/driver.js");
    const b = await get2();

    const cols = new Set(b.all(`PRAGMA table_info(apiKeys)`).map((r) => r.name));
    for (const c of ["externalId", "label", "createdBy", "revokedAt", "revokeReason"]) expect(cols.has(c)).toBe(true);
    expect(b.get(`SELECT COUNT(*) AS n FROM consumers`).n).toBe(0);
    expect(b.get(`SELECT COUNT(*) AS n FROM provisioningAudit`).n).toBe(0);
    expect(b.get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ak_external'`)?.name).toBe("idx_ak_external");

    const repo = await import("@/lib/db/repos/apiKeysRepo.js");
    expect(await repo.validateApiKey("sk-old-key")).toBe(true);
    expect(await repo.getApiKeyByKey("sk-old-key")).toMatchObject({ externalId: null, createdBy: null, revokedAt: null, access: { restricted: true, allow: ["ag/x"] } });

    const m002 = (await import("@/lib/db/migrations/002-provisioning.js")).default;
    expect(() => m002.up(b)).not.toThrow(); // re-running after a partial failure must not die
  });
});

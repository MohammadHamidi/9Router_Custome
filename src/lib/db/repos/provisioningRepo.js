import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

// Consumer lifecycle:   (none) --PUT--> active --DELETE--> disabled (terminal)
//   PUT on a disabled consumer is refused; it never comes back by itself.
// Key lifecycle:        active --revoke / consumer DELETE / dashboard delete--> revoked (terminal)
//   A revoked key is never active again (apiKeysRepo.updateApiKey enforces it for the dashboard).
//
// Every write below is ONE transaction that also writes its audit row, so a crash leaves either
// both or neither. Results carry a `code` instead of throwing, so the routes map them to HTTP.

export const MAX_ACTIVE_KEYS_PER_CONSUMER = 100;
const KEY_PREFIX_LENGTH = 10;
const KEY_GENERATION_ATTEMPTS = 5;

const nowIso = () => new Date().toISOString();

function toConsumer(row) {
  if (!row) return null;
  return {
    externalId: row.externalId,
    displayName: row.displayName ?? null,
    labels: parseJson(row.labels, {}),
    allowModels: parseJson(row.allowModels, []),
    // null = the gateway default, derived from the queue settings (see consumerGateLimits).
    limits: {
      maxConcurrentRequests: row.maxConcurrentRequests ?? null,
      maxQueuedRequests: row.maxQueuedRequests ?? null,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    disabledAt: row.disabledAt ?? null,
  };
}

function toKeySummary(row) {
  return {
    id: row.id,
    label: row.label ?? null,
    keyPrefix: String(row.key).slice(0, KEY_PREFIX_LENGTH),
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt ?? null,
  };
}

// Same shape `PUT /api/keys/{id}` writes, so the engine's per-key access check needs no change.
function accessColumns(allowModels) {
  return keyAccessToColumns(allowModels.length ? { restricted: true, allow: allowModels } : KEY_ACCESS_UNRESTRICTED);
}

function audit(db, action, externalId, keyId, reason) {
  db.run(
    `INSERT INTO provisioningAudit(at, action, externalId, keyId, reason) VALUES(?, ?, ?, ?, ?)`,
    [nowIso(), action, externalId, keyId ?? null, reason ?? null]
  );
}

export async function getConsumer(externalId) {
  const db = await getAdapter();
  return toConsumer(db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId]));
}

/**
 * Create or update. Fields left undefined keep their stored value (see validateConsumerInput).
 * @returns {{code:"created"|"updated"|"consumer_disabled", consumer?:object}}
 */
export async function upsertConsumer(externalId, input) {
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId]);
    const now = nowIso();

    if (!row) {
      db.run(
        `INSERT INTO consumers(externalId, displayName, labels, allowModels, maxConcurrentRequests, maxQueuedRequests, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        [externalId, input.displayName ?? null, stringifyJson(input.labels ?? {}), stringifyJson(input.allowModels ?? []),
          input.limits?.maxConcurrentRequests ?? null, input.limits?.maxQueuedRequests ?? null, now, now]
      );
      audit(db, "consumer.upsert", externalId, null, input.reason);
      result = { code: "created", consumer: toConsumer(db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId])) };
      return;
    }

    if (row.disabledAt) { result = { code: "consumer_disabled" }; return; }

    const current = toConsumer(row);
    const next = {
      displayName: input.displayName !== undefined ? input.displayName : current.displayName,
      labels: input.labels !== undefined ? input.labels : current.labels,
      allowModels: input.allowModels !== undefined ? input.allowModels : current.allowModels,
      // Each limit left out keeps its stored value; null resets it to the default.
      limits: { ...current.limits, ...(input.limits || {}) },
    };
    const changed =
      stringifyJson(next.limits) !== stringifyJson(current.limits) ||
      next.displayName !== current.displayName ||
      stringifyJson(next.labels) !== stringifyJson(current.labels) ||
      stringifyJson(next.allowModels) !== stringifyJson(current.allowModels);

    if (changed) {
      db.run(
        `UPDATE consumers SET displayName = ?, labels = ?, allowModels = ?, maxConcurrentRequests = ?, maxQueuedRequests = ?, updatedAt = ? WHERE externalId = ?`,
        [next.displayName, stringifyJson(next.labels), stringifyJson(next.allowModels),
          next.limits.maxConcurrentRequests, next.limits.maxQueuedRequests, now, externalId]
      );
      // Model access follows the consumer: its live keys change in the same transaction.
      if (stringifyJson(next.allowModels) !== stringifyJson(current.allowModels)) {
        const cols = accessColumns(next.allowModels);
        db.run(
          `UPDATE apiKeys SET accessRestricted = ?, accessAllow = ? WHERE externalId = ? AND isActive = 1 AND revokedAt IS NULL`,
          [cols.accessRestricted, cols.accessAllow, externalId]
        );
      }
      audit(db, "consumer.upsert", externalId, null, input.reason); // a no-change retry adds no row
    }
    result = { code: "updated", consumer: toConsumer(db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId])) };
  });
  return result;
}

/**
 * Mint a key for a consumer. NOT idempotent: the control plane recovers using `label`.
 * @returns {{code:"created"|"not_found"|"consumer_disabled"|"too_many_keys", key?:object}}
 */
export async function createConsumerKey(externalId, { label, reason }, machineId) {
  if (!machineId) throw new Error("machineId is required");
  // The generator loads lazily and a transaction callback must be synchronous, so load it first.
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId]);
    if (!row) { result = { code: "not_found" }; return; }
    if (row.disabledAt) { result = { code: "consumer_disabled" }; return; }

    const active = db.get(
      `SELECT COUNT(*) AS n FROM apiKeys WHERE externalId = ? AND isActive = 1 AND revokedAt IS NULL`,
      [externalId]
    )?.n ?? 0;
    if (active >= MAX_ACTIVE_KEYS_PER_CONSUMER) { result = { code: "too_many_keys" }; return; }

    // A clash is practically impossible (128-bit keyId) but cheap to rule out.
    let generated = null;
    for (let i = 0; i < KEY_GENERATION_ATTEMPTS && !generated; i++) {
      const candidate = generateApiKeyWithMachine(machineId);
      if (!db.get(`SELECT 1 AS x FROM apiKeys WHERE key = ?`, [candidate.key])) generated = candidate;
    }
    if (!generated) throw new Error("could not generate a unique key");

    const allowModels = parseJson(row.allowModels, []);
    const access = allowModels.length ? { restricted: true, allow: allowModels } : { restricted: false, allow: [] };
    const cols = accessColumns(allowModels);
    const id = uuidv4();
    const createdAt = nowIso();
    const name = label ? `korsi:${externalId}:${label}` : `korsi:${externalId}`;
    db.run(
      `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, externalId, label, createdBy) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'provisioning')`,
      [id, generated.key, name, machineId, createdAt, cols.accessRestricted, cols.accessAllow, externalId, label]
    );
    audit(db, "key.create", externalId, id, reason);
    result = { code: "created", key: { id, key: generated.key, label, createdAt, access } };
  });
  return result;
}

/** @returns {{code:"ok"|"not_found", keys?:object[]}}  The full key value is never returned. */
export async function listConsumerKeys(externalId) {
  const db = await getAdapter();
  if (!db.get(`SELECT 1 AS x FROM consumers WHERE externalId = ?`, [externalId])) return { code: "not_found" };
  const rows = db.all(`SELECT * FROM apiKeys WHERE externalId = ? ORDER BY createdAt ASC, id ASC`, [externalId]);
  return { code: "ok", keys: rows.map(toKeySummary) };
}

/**
 * Idempotent: revoking again returns the same record and keeps the first revokedAt and reason.
 * A key that belongs to a different consumer (or to nobody) is "not found".
 * @returns {{code:"ok"|"not_found", key?:object}}
 */
export async function revokeConsumerKey(externalId, keyId, reason) {
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ? AND externalId = ?`, [keyId, externalId]);
    if (!row) { result = { code: "not_found" }; return; }
    if (!row.revokedAt) {
      db.run(`UPDATE apiKeys SET isActive = 0, revokedAt = ?, revokeReason = ? WHERE id = ?`, [nowIso(), reason ?? null, keyId]);
      audit(db, "key.revoke", externalId, keyId, reason);
    }
    const fresh = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [keyId]);
    result = { code: "ok", key: { ...toKeySummary(fresh), revokeReason: fresh.revokeReason ?? null } };
  });
  return result;
}

/**
 * Disable the consumer and revoke every key it still has, in one transaction. Idempotent.
 * @returns {{code:"ok"|"not_found", externalId?:string, disabledAt?:string, revokedKeys?:number}}
 */
export async function deleteConsumer(externalId, reason) {
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId]);
    if (!row) { result = { code: "not_found" }; return; }
    const now = nowIso();

    let disabledAt = row.disabledAt;
    if (!disabledAt) {
      disabledAt = now;
      db.run(`UPDATE consumers SET disabledAt = ?, updatedAt = ? WHERE externalId = ?`, [now, now, externalId]);
      audit(db, "consumer.delete", externalId, null, reason);
    }

    // Also catches a key left active by an earlier partial state, so a retry always converges.
    const live = db.all(`SELECT id FROM apiKeys WHERE externalId = ? AND (isActive = 1 OR revokedAt IS NULL)`, [externalId]);
    for (const k of live) {
      db.run(
        `UPDATE apiKeys SET isActive = 0, revokedAt = COALESCE(revokedAt, ?), revokeReason = COALESCE(revokeReason, ?) WHERE id = ?`,
        [now, reason ?? "consumer deleted", k.id]
      );
      audit(db, "key.revoke", externalId, k.id, reason ?? "consumer deleted");
    }
    result = { code: "ok", externalId, disabledAt, revokedKeys: live.length };
  });
  return result;
}

/**
 * The consumer that owns a presented API key, with its stored queue limits, for the request gate.
 * null for a key without a consumer (dashboard keys, CLI) or an unknown key.
 * @returns {Promise<{externalId:string, maxConcurrentRequests:number|null, maxQueuedRequests:number|null}|null>}
 */
export async function getKeyConsumerLimits(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(
    `SELECT c.externalId, c.maxConcurrentRequests, c.maxQueuedRequests FROM apiKeys k JOIN consumers c ON c.externalId = k.externalId WHERE k.key = ?`,
    [key]
  );
  return row ? { externalId: row.externalId, maxConcurrentRequests: row.maxConcurrentRequests ?? null, maxQueuedRequests: row.maxQueuedRequests ?? null } : null;
}

const emptyUsage = () => ({ requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 });

/**
 * Usage of every key the consumer ever had (revoked ones included) between two UTC instants
 * [fromIso, toIso). One usage row = one finished call that reported tokens.
 * @returns {Promise<{code:"ok"|"not_found", consumer?:object, totals?:object, byModel?:object[]}>}
 */
export async function getConsumerUsage(externalId, fromIso, toIso) {
  const db = await getAdapter();
  const consumer = toConsumer(db.get(`SELECT * FROM consumers WHERE externalId = ?`, [externalId]));
  if (!consumer) return { code: "not_found" };
  // shortcut: rows are summed in JS (cached tokens live in a JSON column and sql.js may lack JSON1);
  // move to SQL aggregation if one consumer ever has millions of rows in a period.
  const rows = db.all(
    `SELECT u.provider, u.model, u.promptTokens, u.completionTokens, u.cost, u.tokens
       FROM usageHistory u JOIN apiKeys k ON k.key = u.apiKey
      WHERE k.externalId = ? AND u.timestamp >= ? AND u.timestamp < ?`,
    [externalId, fromIso, toIso]
  );
  const totals = emptyUsage();
  const byModel = new Map();
  for (const r of rows) {
    const t = parseJson(r.tokens, {});
    const add = {
      promptTokens: r.promptTokens || 0,
      completionTokens: r.completionTokens || 0,
      // Same reading as the dashboard's daily aggregation (usageRepo.aggregateEntryToDay).
      cachedTokens: t.cached_tokens || t.cache_read_input_tokens || 0,
      cost: r.cost || 0,
    };
    const id = `${r.provider || ""}|${r.model || ""}`;
    if (!byModel.has(id)) byModel.set(id, { model: r.model ?? null, provider: r.provider ?? null, ...emptyUsage() });
    for (const target of [totals, byModel.get(id)]) {
      target.requests += 1;
      for (const [k, v] of Object.entries(add)) target[k] += v;
    }
  }
  return {
    code: "ok",
    consumer,
    totals,
    byModel: [...byModel.values()].sort((a, b) => b.requests - a.requests || b.promptTokens - a.promptTokens),
  };
}

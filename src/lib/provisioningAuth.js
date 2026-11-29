import crypto from "node:crypto";

// Machine-to-machine token for the provisioning API. The server stores only the SHA-256 of the
// token (PROVISIONING_TOKEN_SHA256), never the token itself.
//
// Only `Authorization: Bearer <token>` counts. A dashboard cookie, the CLI token, x-api-key, a
// ?key= parameter and "this is a local request" all prove nothing here.
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_TOKEN_LENGTH = 512;

/** The configured hash as bytes, or null when the feature is off (unset or malformed). */
export function configuredTokenHash(env = process.env) {
  const value = String(env?.PROVISIONING_TOKEN_SHA256 ?? "").trim().toLowerCase();
  return HEX64.test(value) ? Buffer.from(value, "hex") : null;
}

/**
 * @returns {"off" | "ok" | "bad"}
 *   off = feature disabled (the caller answers 404 so the paths do not even look present)
 */
export function checkProvisioningAuth(authorizationHeader, env = process.env) {
  const expected = configuredTokenHash(env);
  if (!expected) return "off";
  const match = /^Bearer (\S+)$/i.exec(String(authorizationHeader ?? ""));
  if (!match || match[1].length > MAX_TOKEN_LENGTH) return "bad";
  const presented = crypto.createHash("sha256").update(match[1]).digest();
  return crypto.timingSafeEqual(presented, expected) ? "ok" : "bad";
}

/**
 * Counts FAILED attempts per key in a fixed window. It never blocks a valid token, so someone
 * guessing from the same address (behind a proxy everyone shares one) cannot lock the real
 * control plane out. The point is only to make guessing noisy and cheap to refuse.
 */
export function createFailureLimiter({ max = 20, windowMs = 60_000, maxKeys = 10_000, now = Date.now } = {}) {
  const buckets = new Map();
  return {
    /** Record one failure; `limited` is true once the window's allowance is used up. */
    hit(key) {
      const t = now();
      if (buckets.size >= maxKeys) {
        for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
        if (buckets.size >= maxKeys) buckets.clear(); // under attack from many keys: stay bounded
      }
      let b = buckets.get(key);
      if (!b || b.resetAt <= t) { b = { count: 0, resetAt: t + windowMs }; buckets.set(key, b); }
      b.count += 1;
      return { limited: b.count > max, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
    },
  };
}

import { describe, it, expect, vi, afterEach } from "vitest";

// The executor refreshes through proxyAwareFetch, not the global fetch. Route it to the
// same mock so no test ever sends a request to Google.
vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, proxyAwareFetch: (...args) => globalThis.fetch(...args) };
});

import { refreshGoogleToken } from "open-sse/services/tokenRefresh/providers.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { AntigravityExecutor } from "open-sse/executors/antigravity.js";
import { isReauthRequired, buildReauthPatch } from "open-sse/services/reauthState.js";
import { selectConnectionsNeedingRefresh } from "../../src/sse/services/backgroundTokenRefresh.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

const mockFetch = (status, body) => {
  globalThis.fetch = vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  );
};
const INVALID_GRANT = { error: "invalid_grant", error_description: "Token has been expired or revoked." };

describe("refreshGoogleToken permanent-failure reporting", () => {
  it("returns null on invalid_grant by default (other callers unchanged)", async () => {
    mockFetch(400, INVALID_GRANT);
    expect(await refreshGoogleToken("rt-default-1", "cid", "sec")).toBeNull();
  });

  it("reports unrecoverable_refresh_error when opted in", async () => {
    mockFetch(400, INVALID_GRANT);
    const r = await refreshGoogleToken("rt-optin-1", "cid", "sec", null, { reportPermanent: true });
    expect(r).toEqual({ error: "unrecoverable_refresh_error", code: "invalid_grant" });
    expect(isUnrecoverableRefreshError(r)).toBe(true);
  });

  it("keeps null for transient failures even when opted in", async () => {
    mockFetch(503, "backend error");
    expect(await refreshGoogleToken("rt-optin-2", "cid", "sec", null, { reportPermanent: true })).toBeNull();
  });

  it("still returns tokens on success", async () => {
    mockFetch(200, { access_token: "at", expires_in: 3600 });
    const r = await refreshGoogleToken("rt-ok-1", "cid", "sec", null, { reportPermanent: true });
    expect(r.accessToken).toBe("at");
    expect(r.refreshToken).toBe("rt-ok-1");
  });
});

describe("AntigravityExecutor.refreshCredentials", () => {
  const ex = new AntigravityExecutor();

  it("flags a revoked refresh token as unrecoverable", async () => {
    mockFetch(400, INVALID_GRANT);
    const r = await ex.refreshCredentials({ refreshToken: "rt", projectId: "p" }, null);
    expect(isUnrecoverableRefreshError(r)).toBe(true);
  });

  it("returns null for a transient failure so the caller may retry", async () => {
    mockFetch(500, "oops");
    expect(await ex.refreshCredentials({ refreshToken: "rt", projectId: "p" }, null)).toBeNull();
  });

  it("returns refreshed credentials on success", async () => {
    mockFetch(200, { access_token: "new", expires_in: 3599 });
    const r = await ex.refreshCredentials({ refreshToken: "rt", projectId: "p" }, null);
    expect(r).toMatchObject({ accessToken: "new", refreshToken: "rt", projectId: "p" });
  });
});

describe("re-login-required state", () => {
  it("is recognised only for expired + invalid_grant", () => {
    expect(isReauthRequired({ testStatus: "expired", errorCode: "invalid_grant" })).toBe(true);
    expect(isReauthRequired({ testStatus: "expired", errorCode: 401 })).toBe(false);
    expect(isReauthRequired({ testStatus: "unavailable", errorCode: "invalid_grant" })).toBe(false);
    expect(isReauthRequired(null)).toBe(false);
  });

  it("patch round-trips through the predicate and carries a user-facing message", () => {
    const patch = buildReauthPatch("2026-01-01T00:00:00.000Z");
    expect(isReauthRequired(patch)).toBe(true);
    expect(patch.lastError).toMatch(/reconnect/i);
  });

  it("background refresher skips flagged connections", () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const base = { authType: "oauth", refreshToken: "rt", expiresAt: soon, provider: "antigravity" };
    const due = selectConnectionsNeedingRefresh([
      { ...base, id: "ok" },
      { ...base, id: "dead", ...buildReauthPatch() },
    ]);
    expect(due.map((c) => c.id)).toEqual(["ok"]);
  });
});

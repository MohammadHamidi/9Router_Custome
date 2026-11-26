import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression tests for problems an independent review found in the first round of
// Antigravity fixes.

// ── markReauthRequired: stale-token guard ─────────────────────────────────────
const db = { conn: null, updates: [] };
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: vi.fn(async () => db.conn),
  updateProviderConnection: vi.fn(async (id, patch) => { db.updates.push({ id, patch }); }),
}));

import { markReauthRequired } from "../../src/sse/services/reauth.js";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.js";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { getProjectIdForConnection, invalidateProjectId, removeConnection } from "../../open-sse/services/projectId.js";

describe("markReauthRequired", () => {
  beforeEach(() => { db.conn = null; db.updates = []; });

  it("flags the connection when the failed token is still the stored one", async () => {
    db.conn = { id: "c1", refreshToken: "rt-old" };
    expect(await markReauthRequired("c1", "rt-old")).toBe(true);
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].patch).toMatchObject({ testStatus: "expired", errorCode: "invalid_grant" });
  });

  it("does NOT flag when the token has changed since (concurrent refresh or fresh login)", async () => {
    db.conn = { id: "c1", refreshToken: "rt-new" };
    expect(await markReauthRequired("c1", "rt-old")).toBe(false);
    expect(db.updates).toHaveLength(0);
  });

  it("ignores a missing connection id", async () => {
    expect(await markReauthRequired(null, "x")).toBe(false);
    expect(await markReauthRequired("noauth", "x")).toBe(false);
    expect(db.updates).toHaveLength(0);
  });
});

// ── Claude translator edge cases ──────────────────────────────────────────────
describe("openaiToClaudeRequest: stop and empty instructions", () => {
  it("drops whitespace-only stop sequences Anthropic rejects", () => {
    const out = openaiToClaudeRequest("claude-sonnet-5-5", { messages: [{ role: "user", content: "hi" }], stop: ["\n", "  ", "END"] }, false);
    expect(out.stop_sequences).toEqual(["END"]);
  });

  it("sends no stop_sequences when only whitespace was given", () => {
    const out = openaiToClaudeRequest("claude-sonnet-5-5", { messages: [{ role: "user", content: "hi" }], stop: "\n" }, false);
    expect(out.stop_sequences).toBeUndefined();
  });

  it("does not create an empty system text block for empty developer/system content", () => {
    const out = openaiToClaudeRequest(
      "claude-sonnet-5-5",
      { messages: [{ role: "developer", content: "" }, { role: "system", content: "   " }, { role: "user", content: "hi" }] },
      false,
    );
    const blocks = Array.isArray(out.system) ? out.system : [];
    expect(blocks.some((b) => typeof b.text === "string" && b.text.trim() === "")).toBe(false);
  });
});

// ── forced tool that is not declared ──────────────────────────────────────────
describe("Gemini translator: forced function that is not declared", () => {
  it("sends no toolConfig instead of a name Gemini would reject", () => {
    const req = openaiToAntigravityRequest(
      "gemini-3.1-pro-low",
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }],
        tool_choice: { type: "function", function: { name: "other_tool" } },
      },
      true,
      { projectId: "p" },
    );
    const cfg = req.request.toolConfig?.functionCallingConfig;
    expect(cfg?.allowedFunctionNames).toBeUndefined();
    expect(cfg?.mode).toBe("VALIDATED");
  });
});

// ── negative cache for failed project discovery ───────────────────────────────
describe("getProjectIdForConnection: negative cache", () => {
  const realFetch = globalThis.fetch;
  let calls;
  beforeEach(() => {
    calls = 0;
    // loadCodeAssist fails fast, so discovery ends in "no project" without onboarding delays
    globalThis.fetch = vi.fn(async () => { calls++; return new Response("{}", { status: 500 }); });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    removeConnection("neg-1");
    removeConnection("neg-2");
  });

  it("does not re-run discovery on every request for an account with no project", async () => {
    expect(await getProjectIdForConnection("neg-1", "tok", "antigravity")).toBeNull();
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    expect(await getProjectIdForConnection("neg-1", "tok", "antigravity")).toBeNull();
    expect(await getProjectIdForConnection("neg-1", "tok", "antigravity")).toBeNull();
    expect(calls).toBe(afterFirst);
  });

  it("retries immediately after invalidateProjectId (re-login / token refresh)", async () => {
    await getProjectIdForConnection("neg-2", "tok", "antigravity");
    const afterFirst = calls;
    invalidateProjectId("neg-2");
    await getProjectIdForConnection("neg-2", "tok", "antigravity");
    expect(calls).toBeGreaterThan(afterFirst);
  });
});

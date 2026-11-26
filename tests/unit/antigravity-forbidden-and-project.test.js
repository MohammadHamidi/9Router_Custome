import { describe, it, expect } from "vitest";
import { AntigravityExecutor } from "open-sse/executors/antigravity.js";
import {
  classifyAntigravityForbidden,
  ANTIGRAVITY_FORBIDDEN_KIND,
} from "open-sse/services/antigravityVerification.js";

const body403 = (status, message, extra = {}) =>
  JSON.stringify({ error: { code: 403, status, message, ...extra } });

describe("classifyAntigravityForbidden", () => {
  it("detects the ToS ban", () => {
    const r = classifyAntigravityForbidden(
      body403("PERMISSION_DENIED", "This service has been disabled in this account for violation of Terms of Service")
    );
    expect(r?.kind).toBe(ANTIGRAVITY_FORBIDDEN_KIND.TOS_VIOLATION);
  });

  it("detects verify-your-account", () => {
    const r = classifyAntigravityForbidden(
      body403("PERMISSION_DENIED", "Verify your account to continue", { details: [{ reason: "VALIDATION_REQUIRED" }] })
    );
    expect(r?.kind).toBe(ANTIGRAVITY_FORBIDDEN_KIND.VALIDATION_REQUIRED);
  });

  it("prefers ToS when both wordings appear", () => {
    const r = classifyAntigravityForbidden(
      body403("PERMISSION_DENIED", "Verify your account. Disabled in this account for violation of Terms of Service")
    );
    expect(r?.kind).toBe(ANTIGRAVITY_FORBIDDEN_KIND.TOS_VIOLATION);
  });

  it("returns null for unrelated 403s and bad input", () => {
    expect(classifyAntigravityForbidden(body403("PERMISSION_DENIED", "Caller lacks permission"))).toBeNull();
    expect(classifyAntigravityForbidden("")).toBeNull();
    expect(classifyAntigravityForbidden(undefined)).toBeNull();
    expect(classifyAntigravityForbidden("<html>forbidden</html>")).toBeNull();
  });

  it("classifies plain-text bodies", () => {
    expect(classifyAntigravityForbidden("VALIDATION_REQUIRED")?.kind).toBe(ANTIGRAVITY_FORBIDDEN_KIND.VALIDATION_REQUIRED);
  });
});

describe("AntigravityExecutor.parseError (403)", () => {
  const ex = new AntigravityExecutor();
  const url = "https://accounts.google.com/signin/continue?token=SECRET_TOKEN";

  it("returns a fixed message and never echoes the continuation URL", () => {
    const text = body403("PERMISSION_DENIED", "Verify your account to continue", {
      details: [{ metadata: { validation_url: url } }],
    });
    const parsed = ex.parseError({ status: 403 }, text);
    expect(parsed.status).toBe(403);
    expect(parsed.message).toMatch(/verified/i);
    expect(parsed.message).not.toContain("SECRET_TOKEN");
    expect(parsed.message).not.toContain("accounts.google.com");
  });

  it("leaves other 403 bodies on the default path", () => {
    const text = body403("PERMISSION_DENIED", "Caller lacks permission");
    const parsed = ex.parseError({ status: 403 }, text);
    expect(parsed.message).toBe(text);
  });
});

describe("AntigravityExecutor.transformRequest project id", () => {
  const ex = new AntigravityExecutor();
  const make = () => ({
    request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
  });

  it("throws a coded error instead of inventing a project id", () => {
    let err;
    try {
      ex.transformRequest("gemini-3.1-pro-low", make(), false, { accessToken: "t" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe("ANTIGRAVITY_NO_PROJECT");
  });

  it("uses the real project id when present", () => {
    const out = ex.transformRequest("gemini-3.1-pro-low", make(), false, { accessToken: "t", projectId: "real-proj-123" });
    expect(out.project).toBe("real-proj-123");
  });
});

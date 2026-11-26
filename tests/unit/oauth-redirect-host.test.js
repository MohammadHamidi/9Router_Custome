import { describe, it, expect } from "vitest";
import { getLoopbackRedirectHost, buildLocalCallbackUri, getCallbackUriFor } from "../../src/shared/utils/oauthRedirect.js";

// A dashboard opened at 127.0.0.1 must get a callback on 127.0.0.1: the popup hands the code back
// through postMessage/BroadcastChannel/localStorage, which are per-origin, and localhost and
// 127.0.0.1 are different origins.
describe("OAuth callback host", () => {
  it("follows the dashboard's loopback host", () => {
    expect(getLoopbackRedirectHost("127.0.0.1")).toBe("127.0.0.1");
    expect(getLoopbackRedirectHost("localhost")).toBe("localhost");
    expect(getLoopbackRedirectHost("LOCALHOST")).toBe("localhost");
    expect(getLoopbackRedirectHost("::1")).toBe("[::1]");
  });

  it("falls back to localhost for any non-loopback host", () => {
    expect(getLoopbackRedirectHost("192.168.1.20")).toBe("localhost");
    expect(getLoopbackRedirectHost("router.example.com")).toBe("localhost");
    expect(getLoopbackRedirectHost("")).toBe("localhost");
    expect(getLoopbackRedirectHost(undefined)).toBe("localhost");
  });

  it("builds the callback address with the page's port", () => {
    expect(buildLocalCallbackUri("127.0.0.1", "20128")).toBe("http://127.0.0.1:20128/callback");
    expect(buildLocalCallbackUri("localhost", "3000")).toBe("http://localhost:3000/callback");
  });

  it("applies host-following only to Antigravity", () => {
    expect(getCallbackUriFor("antigravity", "127.0.0.1", "20128")).toBe("http://127.0.0.1:20128/callback");
    expect(getCallbackUriFor("antigravity", "localhost", "20128")).toBe("http://localhost:20128/callback");
    // others keep the historical value, whatever host the dashboard uses
    for (const p of ["claude", "github", "kiro", "qoder", "gitlab"]) {
      expect(getCallbackUriFor(p, "127.0.0.1", "20128")).toBe("http://localhost:20128/callback");
    }
  });
});

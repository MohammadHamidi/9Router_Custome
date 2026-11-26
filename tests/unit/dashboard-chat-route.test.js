import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  handleChat: vi.fn(async () => new Response("ok", { status: 200 })),
  initTranslators: vi.fn(async () => {}),
}));

vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: mocks.handleChat }));
vi.mock("open-sse/translator/index.js", () => ({ initTranslators: mocks.initTranslators }));

const { POST } = await import("../../src/app/api/dashboard/chat/completions/route.js");

describe("POST /api/dashboard/chat/completions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("runs the chat engine with the trusted-session flag set in code", async () => {
    const req = new Request("http://localhost/api/dashboard/chat/completions", { method: "POST", body: "{}" });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(mocks.handleChat).toHaveBeenCalledTimes(1);
    expect(mocks.handleChat.mock.calls[0][0]).toBe(req);
    expect(mocks.handleChat.mock.calls[0][2]).toEqual({ trustedDashboardSession: true });
  });

  it("ignores a client-supplied flag in headers or body", async () => {
    const req = new Request("http://localhost/api/dashboard/chat/completions", {
      method: "POST",
      headers: { "x-trusted-dashboard-session": "true" },
      body: JSON.stringify({ trustedDashboardSession: false, model: "x" }),
    });
    await POST(req);
    // always exactly the server-side value, whatever the request says
    expect(mocks.handleChat.mock.calls[0][2]).toEqual({ trustedDashboardSession: true });
  });
});

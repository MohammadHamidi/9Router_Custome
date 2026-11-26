import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({ status: init?.status || 200, body })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: { next: vi.fn(() => mocks.nextResponse), json: mocks.jsonResponse, redirect: vi.fn((url) => ({ status: 307, url })) },
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, validateApiKey: mocks.validateApiKey }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));
vi.mock("@/lib/auth/dashboardSession", () => ({ verifyDashboardAuthToken: mocks.verifyDashboardAuthToken }));

const { proxy } = await import("../../src/dashboardGuard.js");

const PATH = "/api/dashboard/chat/completions";
function request(headers = {}, token) {
  return {
    nextUrl: { pathname: PATH, searchParams: new URL(`http://localhost${PATH}`).searchParams },
    headers: new Headers(headers),
    cookies: { get: vi.fn((name) => (name === "auth_token" && token ? { value: token } : undefined)) },
    url: `http://localhost${PATH}`,
  };
}

// The dashboard chat route skips the API-key check, so it must only ever be reachable by a
// logged-in dashboard user. These tests pin that to the guard's deny-by-default behaviour.
describe("dashboard chat route access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(true); // even a perfectly valid API key
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
  });

  it("rejects an anonymous request", async () => {
    const res = await proxy(request({ host: "router.example.com" }));
    expect(res.status).toBe(401);
  });

  it("rejects a valid API key on its own (keys belong on /v1, not on the trusted route)", async () => {
    const res = await proxy(request({ host: "router.example.com", authorization: "Bearer sk-valid" }));
    expect(res.status).toBe(401);
  });

  it("allows a logged-in dashboard session", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    const res = await proxy(request({ host: "localhost:20128" }, "valid-session"));
    expect(res).toBe(mocks.nextResponse);
  });
});

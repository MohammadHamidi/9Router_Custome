import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ settings: {}, updates: [], failRead: false }));
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => { if (db.failRead) throw new Error("db down"); return db.settings; }),
  updateSettings: vi.fn(async (u) => { db.updates.push(u); db.settings = { ...db.settings, ...u }; return db.settings; }),
}));

import { restorePrivacyTunnel } from "../../src/lib/privacyTunnelBoot.js";
import { getPrivacyTunnel, setPrivacyTunnel } from "../../open-sse/services/privacyTunnel.js";

const env = { PRIVACY_TUNNEL_PROXY_URL: "http://privacy-tunnel:8888", PRIVACY_TUNNEL_CONTROL_URL: "http://privacy-tunnel:9000", PRIVACY_TUNNEL_CONTROL_TOKEN: "abcdefghijklmnopqrstuvwx" };
const quiet = () => {};

beforeEach(() => { db.settings = {}; db.updates = []; db.failRead = false; setPrivacyTunnel(null); });
afterEach(() => setPrivacyTunnel(null));

describe("restorePrivacyTunnel (server start)", () => {
  it("seeds from the deploy environment on a fresh install, off by default", async () => {
    const r = await restorePrivacyTunnel(env, quiet);
    expect(r.seeded).toBe(true);
    expect(db.updates).toHaveLength(1);
    expect(db.settings.privacyTunnel).toMatchObject({ enabled: false, proxyUrl: "http://privacy-tunnel:8888" });
    expect(getPrivacyTunnel().enabled).toBe(false);
  });
  it("applies the seeded setting to the gateway when enabled", async () => {
    await restorePrivacyTunnel({ ...env, PRIVACY_TUNNEL_ENABLED: "true" }, quiet);
    expect(getPrivacyTunnel()).toMatchObject({ enabled: true, proxyUrl: "http://privacy-tunnel:8888" });
  });
  it("does not seed again once configured, and restores the saved switch", async () => {
    db.settings = { privacyTunnel: { enabled: true, proxyUrl: "http://saved:3128" } };
    const r = await restorePrivacyTunnel(env, quiet);
    expect(r.seeded).toBe(false);
    expect(db.updates).toHaveLength(0);
    expect(getPrivacyTunnel()).toMatchObject({ enabled: true, proxyUrl: "http://saved:3128" });
  });
  it("leaves everything off when nothing is configured", async () => {
    await restorePrivacyTunnel({}, quiet);
    expect(getPrivacyTunnel().enabled).toBe(false);
    expect(db.updates).toHaveLength(0);
  });
  it("never throws, even if settings cannot be read", async () => {
    db.failRead = true;
    const lines = [];
    await expect(restorePrivacyTunnel(env, (l) => lines.push(l))).resolves.toMatchObject({ error: true });
    expect(lines.join(" ")).toMatch(/could not restore/);
  });
});

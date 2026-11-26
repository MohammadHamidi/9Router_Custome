import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import http from "node:http";
import {
  parseTunnelProxyUrl, normalizeTunnelConfig, setPrivacyTunnel, getPrivacyTunnel, tunnelProxyFor, checkTunnel, TUNNEL_PROBES,
} from "../../open-sse/services/privacyTunnel.js";
import { proxyAwareFetch, resetDirectDispatchersForTests } from "../../open-sse/utils/proxyFetch.js";

afterEach(() => setPrivacyTunnel(null));

describe("parseTunnelProxyUrl", () => {
  it("accepts http and https proxy URLs", () => {
    expect(parseTunnelProxyUrl("http://privacy-tunnel:8888")).toMatchObject({ ok: true, url: "http://privacy-tunnel:8888", host: "privacy-tunnel" });
    expect(parseTunnelProxyUrl("https://proxy.example.com:3128/")).toMatchObject({ ok: true, host: "proxy.example.com" });
  });
  it("rejects empty, malformed and unsupported schemes", () => {
    for (const bad of ["", "   ", undefined, "privacy-tunnel:8888x", "socks5://h:1080", "ftp://h", "http://"]) {
      expect(parseTunnelProxyUrl(bad).ok).toBe(false);
    }
    expect(parseTunnelProxyUrl("socks5://h:1080").error).toMatch(/http/);
  });
});

describe("normalizeTunnelConfig", () => {
  it("is enabled only when switched on AND the address is valid", () => {
    expect(normalizeTunnelConfig({ enabled: true, proxyUrl: "http://t:8888" }).enabled).toBe(true);
    expect(normalizeTunnelConfig({ enabled: false, proxyUrl: "http://t:8888" }).enabled).toBe(false);
    expect(normalizeTunnelConfig({ enabled: true, proxyUrl: "nonsense" }).enabled).toBe(false);
    expect(normalizeTunnelConfig({ enabled: "yes", proxyUrl: "http://t:8888" }).enabled).toBe(false);
    expect(normalizeTunnelConfig(null).enabled).toBe(false);
  });
});

describe("tunnelProxyFor", () => {
  it("returns nothing while the tunnel is off", () => {
    expect(tunnelProxyFor("https://api.example.com/v1")).toBeNull();
  });
  it("returns the proxy for ordinary hosts once enabled", () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: "http://t:8888" });
    expect(tunnelProxyFor("https://api.example.com/v1")).toBe("http://t:8888");
  });
  it("never tunnels this machine, the proxy itself, the control endpoint, or bypassed hosts", () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: "http://t:8888", controlUrl: "http://ctl:9000", noProxy: "internal.corp, .lan" });
    for (const url of ["http://localhost:20128/", "http://127.0.0.1:1/", "http://[::1]:1/", "http://host.docker.internal/", "http://t:8888/", "http://ctl:9000/status", "https://internal.corp/x", "https://svc.lan/x", "https://a.internal.corp/x"]) {
      expect(tunnelProxyFor(url), url).toBeNull();
    }
    expect(tunnelProxyFor("https://api.example.com/")).toBe("http://t:8888");
  });
  it("returns a copy of the state, not the live object", () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: "http://t:8888", noProxy: "a" });
    getPrivacyTunnel().noProxy.push("mutated");
    expect(getPrivacyTunnel().noProxy).toEqual(["a"]);
  });
});

// A stand-in "VPN proxy": records what is asked of it and refuses to forward anything.
function startStubProxy() {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); res.writeHead(502); res.end(); });
  server.on("connect", (req, socket) => { seen.push(req.url); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ seen, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

describe("proxyAwareFetch with the privacy tunnel", () => {
  let tunnel, other;
  beforeEach(async () => { resetDirectDispatchersForTests(); tunnel = await startStubProxy(); other = await startStubProxy(); });
  afterEach(async () => { await tunnel.close(); await other.close(); });
  afterAll(() => resetDirectDispatchersForTests());

  const TARGET = "http://tunnel-target.test/path"; // never resolvable directly, so only a proxy can "see" it
  const sawTarget = (p) => p.seen.some((s) => String(s).includes("tunnel-target.test"));

  it("sends requests through the tunnel proxy when enabled", async () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: `http://127.0.0.1:${tunnel.port}` });
    await proxyAwareFetch(TARGET).catch(() => {});
    expect(sawTarget(tunnel)).toBe(true);
  });

  it("does not touch the proxy while the tunnel is off", async () => {
    setPrivacyTunnel({ enabled: false, proxyUrl: `http://127.0.0.1:${tunnel.port}` });
    await proxyAwareFetch(TARGET).catch(() => {});
    expect(tunnel.seen).toHaveLength(0);
  });

  it("fails closed: a dead tunnel is an error, never a direct connection", async () => {
    const dead = tunnel.port;
    await tunnel.close();
    setPrivacyTunnel({ enabled: true, proxyUrl: `http://127.0.0.1:${dead}` });
    await expect(proxyAwareFetch(TARGET)).rejects.toThrow(/strictProxy=true/);
    tunnel = await startStubProxy(); // so afterEach can close something
  });

  it("lets an explicit per-connection proxy win over the tunnel", async () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: `http://127.0.0.1:${tunnel.port}` });
    await proxyAwareFetch(TARGET, {}, { enabled: true, url: `http://127.0.0.1:${other.port}` }).catch(() => {});
    expect(sawTarget(other)).toBe(true);
    expect(tunnel.seen).toHaveLength(0);
  });

  it("leaves bypassed hosts alone", async () => {
    setPrivacyTunnel({ enabled: true, proxyUrl: `http://127.0.0.1:${tunnel.port}`, noProxy: "tunnel-target.test" });
    await proxyAwareFetch(TARGET).catch(() => {});
    expect(tunnel.seen).toHaveLength(0);
  });
});

describe("checkTunnel probes", () => {
  // The first call is the tunnel agent, the second the direct one (Promise.all order), so key the
  // fake answer off the dispatcher instead of call order.
  const fakeFetch = (answers) => async (url, { dispatcher }) => {
    const side = dispatcher?.constructor?.name === "ProxyAgent" ? "tunnel" : "direct";
    const a = answers[side];
    if (a instanceof Error) throw a;
    return { ok: true, status: 200, json: async () => a };
  };

  it("reads address, country and ISP from ipleak.net and flags a masked address", async () => {
    const r = await checkTunnel({
      proxyUrl: "http://t:8888", probe: "ipleak",
      fetchImpl: fakeFetch({
        tunnel: { ip: "203.0.113.9", country_name: "Netherlands", isp_name: "VPN Co" },
        direct: { ip: "198.51.100.4", country_name: "Italy", isp_name: "Home ISP" },
      }),
    });
    expect(r.probe.name).toBe("ipleak");
    expect(r.tunnel).toMatchObject({ ok: true, ip: "203.0.113.9", country: "Netherlands", isp: "VPN Co" });
    expect(r.direct).toMatchObject({ ok: true, ip: "198.51.100.4", country: "Italy" });
    expect(r.masked).toBe(true);
    expect(r.sameCountry).toBe(false);
  });

  it("says so when the tunnel does not change the address", async () => {
    const same = { ip: "198.51.100.4", country_name: "Italy", isp_name: "Home ISP" };
    const r = await checkTunnel({ proxyUrl: "http://t:8888", fetchImpl: fakeFetch({ tunnel: same, direct: same }) });
    expect(r.masked).toBe(false);
  });

  it("reports a dead tunnel as not ok while the direct side still answers", async () => {
    const r = await checkTunnel({
      proxyUrl: "http://t:8888", probe: "ipify",
      fetchImpl: fakeFetch({ tunnel: new Error("connect ECONNREFUSED"), direct: { ip: "198.51.100.4" } }),
    });
    expect(r.ok).toBe(false);
    expect(r.tunnel.ok).toBe(false);
    expect(r.direct.ok).toBe(true);
    expect(r.masked).toBe(false);
  });

  it("rejects an unknown probe and an invalid proxy address", async () => {
    expect((await checkTunnel({ proxyUrl: "http://t:8888", probe: "nope" })).ok).toBe(false);
    expect((await checkTunnel({ proxyUrl: "socks5://t:1" })).ok).toBe(false);
  });

  it("has fixed https probe URLs", () => {
    for (const p of Object.values(TUNNEL_PROBES)) expect(p.url.startsWith("https://")).toBe(true);
  });
});

describe("DNS stays with the proxy", () => {
  it("hands the proxy the HOST NAME to resolve, not an address resolved locally", async () => {
    resetDirectDispatchersForTests();
    const stub = await startStubProxy();
    try {
      setPrivacyTunnel({ enabled: true, proxyUrl: `http://127.0.0.1:${stub.port}` });
      // This name cannot be resolved by this machine, so the only way the proxy can see it is as a name.
      await proxyAwareFetch("https://dns-check-host.invalid/x").catch(() => {});
      expect(stub.seen.some((s) => String(s) === "dns-check-host.invalid:443")).toBe(true);
    } finally {
      await stub.close();
    }
  });
});

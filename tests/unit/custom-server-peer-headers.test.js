// custom-server.js is the only thing that makes x-9r-real-ip trustworthy. Boot a real
// HTTP server through it and confirm a client cannot smuggle its own peer headers in.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";
import { __test__ as requestDetails } from "@/lib/db/repos/requestDetailsRepo.js";

const require = createRequire(import.meta.url);

let server;
let baseUrl;
let seenHeaders;

beforeAll(async () => {
  require("../../custom-server.js");
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function get(headers = {}) {
  await fetch(baseUrl, { headers });
  return seenHeaders;
}

describe("custom-server peer header sanitizing", () => {
  it("generates a peer trust token at boot", () => {
    expect(process.env.NINEROUTER_PEER_TOKEN).toMatch(/^[0-9a-f]{48}$/);
  });

  it("replaces a client-supplied x-9r-real-ip with the socket address", async () => {
    const headers = await get({ "x-9r-real-ip": "203.0.113.55" });

    expect(headers["x-9r-real-ip"]).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
  });

  it("stamps the trust token so downstream can tell the wrapper ran", async () => {
    const headers = await get();

    expect(headers["x-9r-peer-token"]).toBe(process.env.NINEROUTER_PEER_TOKEN);
  });

  it("drops a client-supplied peer trust token", async () => {
    const headers = await get({ "x-9r-peer-token": "forged-token" });

    expect(headers["x-9r-peer-token"]).toBe(process.env.NINEROUTER_PEER_TOKEN);
    expect(headers["x-9r-peer-token"]).not.toBe("forged-token");
  });

  it("drops a client-supplied x-9r-via-proxy marker", async () => {
    const headers = await get({ "x-9r-via-proxy": "1" });

    expect(headers["x-9r-via-proxy"]).toBeUndefined();
  });

  it("marks via-proxy and adopts the forwarded IP for a loopback proxy hop", async () => {
    const headers = await get({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" });

    expect(headers["x-9r-via-proxy"]).toBe("1");
    expect(headers["x-9r-real-ip"]).toBe("203.0.113.9");
    expect(headers["x-forwarded-for"]).toBeUndefined();
  });

  // A request cannot arrive from a Docker bridge address on the machine running the tests, so
  // hand the wrapper a request that claims to have. The wrapper only reads socket.remoteAddress
  // and the headers.
  describe("TRUSTED_PROXY_IPS (a proxy that is not on loopback)", () => {
    const original = process.env.TRUSTED_PROXY_IPS;
    afterAll(() => {
      if (original === undefined) delete process.env.TRUSTED_PROXY_IPS;
      else process.env.TRUSTED_PROXY_IPS = original;
    });

    function through(peer, headers) {
      let seen;
      const s = http.createServer((req) => { seen = req.headers; });
      s.emit("request", { socket: { remoteAddress: peer }, headers: { ...headers } }, {});
      return seen;
    }
    const forwarded = { "x-real-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" };

    it("by default keeps the bridge address, so nothing changes unless it is set", () => {
      delete process.env.TRUSTED_PROXY_IPS;
      const h = through("172.18.0.1", forwarded);
      expect(h["x-9r-real-ip"]).toBe("172.18.0.1");
      expect(h["x-9r-via-proxy"]).toBe("1");
    });

    it("adopts the forwarded address when the peer is listed", () => {
      process.env.TRUSTED_PROXY_IPS = "172.18.0.1";
      const h = through("172.18.0.1", forwarded);
      expect(h["x-9r-real-ip"]).toBe("203.0.113.9");
      expect(h["x-9r-via-proxy"]).toBe("1");
      expect(h["x-forwarded-for"]).toBeUndefined();
    });

    it("matches the IPv4-mapped form and tolerates spaces and empty entries", () => {
      process.env.TRUSTED_PROXY_IPS = " 10.9.9.9 , ,172.18.0.1,";
      expect(through("::ffff:172.18.0.1", forwarded)["x-9r-real-ip"]).toBe("203.0.113.9");
    });

    it("ignores forwarded headers from a peer that is not listed (cannot be forged)", () => {
      process.env.TRUSTED_PROXY_IPS = "172.18.0.1";
      const h = through("198.51.100.77", { "x-real-ip": "10.0.0.1", "x-forwarded-for": "10.0.0.1" });
      expect(h["x-9r-real-ip"]).toBe("198.51.100.77");
    });

    it("still stamps the trust token and drops a forged peer header", () => {
      process.env.TRUSTED_PROXY_IPS = "172.18.0.1";
      const h = through("172.18.0.1", { ...forwarded, "x-9r-real-ip": "6.6.6.6", "x-9r-peer-token": "forged" });
      expect(h["x-9r-real-ip"]).toBe("203.0.113.9");
      expect(h["x-9r-peer-token"]).toBe(process.env.NINEROUTER_PEER_TOKEN);
    });
  });

  // chat.js snapshots every client header into the request detail. Anything that grants
  // access must not survive into a record the dashboard renders and cloud sync uploads.
  it("keeps the peer token out of persisted request details", () => {
    const sanitized = requestDetails.sanitizeHeaders({
      "x-9r-peer-token": "secret",
      "x-9r-cli-token": "secret",
      "authorization": "Bearer sk-x",
      "x-9r-real-ip": "127.0.0.1",
    });

    expect(sanitized["x-9r-peer-token"]).toBeUndefined();
    expect(sanitized["x-9r-cli-token"]).toBeUndefined();
    expect(sanitized["authorization"]).toBeUndefined();
    expect(sanitized["x-9r-real-ip"]).toBe("127.0.0.1");
  });
});

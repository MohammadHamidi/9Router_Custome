// Per-consumer limits in the request gate, as a state machine:
//   queued -> admitted (slot held) -> streaming -> released
//   queued -> rejected (consumer queue full / global queue full / wait timeout) | aborted
// Upstreams here are fakes that block until the test lets them go, so every step is controlled.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequestGate, consumerGateLimits, runInSlot, GATE_ERROR } from "../../open-sse/services/requestGate.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const flush = () => vi.advanceTimersByTimeAsync(0);
const GLOBAL = { maxConcurrent: 2, minIntervalMs: 0, maxQueue: 50, maxWaitMs: 180000 };
const A = { id: "inst-a", maxConcurrent: 1, maxQueued: 10 };
const B = { id: "inst-b", maxConcurrent: 1, maxQueued: 10 };

// A held-open SSE upstream: chunks only when pushed, ends only when ended.
function blockingStream() {
  let ctrl;
  const body = new ReadableStream({ start(c) { ctrl = c; } });
  const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
  return { response, push: (s) => ctrl.enqueue(new TextEncoder().encode(s)), end: () => ctrl.close() };
}

function noNegativeCounters(gate) {
  for (const s of gate._states.values()) expect(s.inFlight).toBeGreaterThanOrEqual(0);
  for (const c of gate._consumers.values()) {
    expect(c.inFlight).toBeGreaterThanOrEqual(0);
    expect(c.queued).toBeGreaterThanOrEqual(0);
  }
}

describe("consumerGateLimits (defaults follow the global queue)", () => {
  it("defaults to global-1 running and maxQueue/5 waiting, never below 1", () => {
    expect(consumerGateLimits({ externalId: "x" }, GLOBAL)).toEqual({ id: "x", maxConcurrent: 1, maxQueued: 10 });
    expect(consumerGateLimits({ externalId: "x" }, { maxConcurrent: 1, maxQueue: 2 })).toEqual({ id: "x", maxConcurrent: 1, maxQueued: 1 });
    expect(consumerGateLimits({ externalId: "x" }, { maxConcurrent: 4, maxQueue: 100 })).toEqual({ id: "x", maxConcurrent: 3, maxQueued: 20 });
  });
  it("uses stored values when set", () => {
    expect(consumerGateLimits({ externalId: "x", maxConcurrentRequests: 2, maxQueuedRequests: 3 }, GLOBAL)).toEqual({ id: "x", maxConcurrent: 2, maxQueued: 3 });
  });
  it("is null for a key without a consumer", () => {
    expect(consumerGateLimits(null, GLOBAL)).toBeNull();
  });
});

describe("per-consumer cap", () => {
  it("a consumer never holds more than its cap, even with global slots free", async () => {
    const gate = createRequestGate();
    const first = await gate.acquire("k", { ...GLOBAL, consumer: A });
    let second = null;
    gate.acquire("k", { ...GLOBAL, consumer: A }).then((s) => { second = s; });
    await flush();
    expect(second).toBeNull();
    expect(gate.getLoad("k")).toEqual({ inFlight: 1, queued: 1 });
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 1, queued: 1 });
    first.release();
    await flush();
    expect(second).not.toBeNull();
    second.release();
    await flush();
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    noNegativeCounters(gate);
  });

  it("no head-of-line blocking: another consumer is admitted while a capped one waits ahead of it", async () => {
    const gate = createRequestGate();
    const a1 = await gate.acquire("k", { ...GLOBAL, consumer: A });
    const order = [];
    gate.acquire("k", { ...GLOBAL, consumer: A }).then((s) => order.push(["a2", s]));
    gate.acquire("k", { ...GLOBAL, consumer: B }).then((s) => order.push(["b1", s]));
    await flush();
    // a2 is older but A is at its cap; b1 takes the free global slot
    expect(order.map((o) => o[0])).toEqual(["b1"]);
    expect(gate.getLoad("k")).toEqual({ inFlight: 2, queued: 1 });
    a1.release();
    await flush();
    expect(order.map((o) => o[0])).toEqual(["b1", "a2"]);
    for (const [, s] of order) s.release();
    await flush();
    expect(gate.getLoad("k")).toEqual({ inFlight: 0, queued: 0 });
    noNegativeCounters(gate);
  });

  it("when a slot frees, the oldest waiter whose consumer is under its cap wins", async () => {
    const gate = createRequestGate();
    const a1 = await gate.acquire("k", { ...GLOBAL, consumer: A });
    const b1 = await gate.acquire("k", { ...GLOBAL, consumer: B });
    const order = [];
    gate.acquire("k", { ...GLOBAL, consumer: A }).then((s) => order.push(["a2", s]));
    gate.acquire("k", { ...GLOBAL, consumer: B }).then((s) => order.push(["b2", s]));
    gate.acquire("k", GLOBAL).then((s) => order.push(["dash", s])); // key without a consumer
    await flush();
    b1.release(); // B is now under its cap; a2 is older but A is still capped
    await flush();
    expect(order.map((o) => o[0])).toEqual(["b2"]);
    a1.release();
    await flush();
    expect(order.map((o) => o[0])).toEqual(["b2", "a2"]);
    order[0][1].release();
    await flush();
    expect(order.map((o) => o[0])).toEqual(["b2", "a2", "dash"]);
    for (const [, s] of order) s.release();
    noNegativeCounters(gate);
  });

  it("the cap counts across upstream accounts", async () => {
    const gate = createRequestGate();
    const a1 = await gate.acquire("acc1", { ...GLOBAL, consumer: A });
    let a2 = null;
    gate.acquire("acc2", { ...GLOBAL, consumer: A }).then((s) => { a2 = s; });
    await flush();
    expect(a2).toBeNull();
    a1.release(); // releasing on acc1 must wake A's waiter on acc2
    await flush();
    expect(a2).not.toBeNull();
    a2.release();
    noNegativeCounters(gate);
  });

  it("keys without a consumer keep the old behaviour", async () => {
    const gate = createRequestGate();
    const s1 = await gate.acquire("k", GLOBAL);
    const s2 = await gate.acquire("k", GLOBAL);
    expect(gate.getLoad("k")).toEqual({ inFlight: 2, queued: 0 });
    s1.release(); s2.release();
    expect(gate._consumers.size).toBe(0);
  });
});

describe("per-consumer waiting limit", () => {
  it("rejects at once with CONSUMER_QUEUE_FULL and a retry hint, other consumers unaffected", async () => {
    const gate = createRequestGate();
    const small = { ...A, maxQueued: 1 };
    const a1 = await gate.acquire("k", { ...GLOBAL, consumer: small });
    const a2 = gate.acquire("k", { ...GLOBAL, consumer: small });
    a2.catch(() => {});
    const err = await gate.acquire("k", { ...GLOBAL, consumer: small }).catch((e) => e);
    expect(err.code).toBe(GATE_ERROR.CONSUMER_QUEUE_FULL);
    expect(err.retryAfterMs).toBeGreaterThanOrEqual(1000);
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 1, queued: 1 });
    const b1 = await gate.acquire("k", { ...GLOBAL, consumer: B });
    expect(b1.waitedMs).toBe(0);
    a1.release(); b1.release();
    (await a2).release();
    noNegativeCounters(gate);
  });

  it("a waiter that times out or aborts gives its waiting place back", async () => {
    const gate = createRequestGate();
    const small = { ...A, maxQueued: 1 };
    const a1 = await gate.acquire("k", { ...GLOBAL, maxWaitMs: 1000, consumer: small });
    const t = gate.acquire("k", { ...GLOBAL, maxWaitMs: 1000, consumer: small });
    t.catch(() => {});
    await vi.advanceTimersByTimeAsync(1001);
    await expect(t).rejects.toMatchObject({ code: GATE_ERROR.QUEUE_TIMEOUT });
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 1, queued: 0 });

    const ctrl = new AbortController();
    const ab = gate.acquire("k", { ...GLOBAL, consumer: small, signal: ctrl.signal });
    ab.catch(() => {});
    ctrl.abort();
    await expect(ab).rejects.toMatchObject({ code: GATE_ERROR.ABORTED });
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 1, queued: 0 });
    a1.release();
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    noNegativeCounters(gate);
  });
});

describe("runInSlot: the slot is released exactly once on every exit path", () => {
  async function slotFor(gate, consumer = A) {
    const slot = await gate.acquire("k", { ...GLOBAL, consumer });
    const release = vi.fn(slot.release);
    return { ...slot, release };
  }

  it("streaming: held while streaming, released when the stream ends", async () => {
    vi.useRealTimers();
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    const up = blockingStream();
    const result = await runInSlot(slot, undefined, async () => ({ success: true, response: up.response }));
    const reader = result.response.body.getReader();
    up.push("data: 1\n\n");
    await reader.read();
    expect(gate.getConsumerLoad("inst-a").inFlight).toBe(1); // streaming: still held
    up.end();
    expect((await reader.read()).done).toBe(true);
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(gate.getConsumerLoad("inst-a").inFlight).toBe(0);
  });

  it("client abort mid-stream releases, and after N aborted requests the consumer still gets a slot", async () => {
    vi.useRealTimers();
    const gate = createRequestGate();
    for (let i = 0; i < 5; i++) {
      const ctrl = new AbortController();
      const slot = await slotFor(gate);
      const up = blockingStream();
      const result = await runInSlot(slot, ctrl.signal, async () => ({ success: true, response: up.response }));
      const reader = result.response.body.getReader();
      up.push("data: x\n\n");
      await reader.read();
      ctrl.abort(); // the client hangs up mid-stream
      await reader.cancel().catch(() => {}); // Next.js also cancels the body
      // abort and cancel both call release; the gate counts it once (idempotent)
      expect(slot.release).toHaveBeenCalled();
      expect(gate.getConsumerLoad("inst-a").inFlight).toBe(0);
    }
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    const next = await gate.acquire("k", { ...GLOBAL, consumer: A });
    expect(next.waitedMs).toBe(0);
    next.release();
    noNegativeCounters(gate);
  });

  it("a request already aborted when the stream is handed back releases at once", async () => {
    vi.useRealTimers();
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    const ctrl = new AbortController(); ctrl.abort();
    await runInSlot(slot, ctrl.signal, async () => ({ success: true, response: blockingStream().response }));
    expect(slot.release).toHaveBeenCalledTimes(1);
  });

  it("non-streaming success releases before the body is read", async () => {
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    await runInSlot(slot, undefined, async () => ({ success: true, response: Response.json({ ok: true }) }));
    expect(slot.release).toHaveBeenCalledTimes(1);
  });

  it("upstream error releases", async () => {
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    const r = await runInSlot(slot, undefined, async () => ({ success: false, status: 503, response: new Response("x", { status: 503 }) }));
    expect(r.success).toBe(false);
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(gate.getConsumerLoad("inst-a").inFlight).toBe(0);
  });

  it("an exception before or during the upstream call releases and rethrows", async () => {
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    await expect(runInSlot(slot, undefined, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(gate.getConsumerLoad("inst-a").inFlight).toBe(0);
  });

  it("the stream safety limit releases a body nobody reads", async () => {
    const gate = createRequestGate();
    const slot = await slotFor(gate);
    await runInSlot(slot, undefined, async () => ({ success: true, response: blockingStream().response }), { maxHoldMs: 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(slot.release).toHaveBeenCalledTimes(1);
  });

  it("abort plus stream cancel plus safety timer still release once (counters stay at zero)", async () => {
    vi.useRealTimers();
    const gate = createRequestGate();
    const ctrl = new AbortController();
    const slot = await slotFor(gate);
    const result = await runInSlot(slot, ctrl.signal, async () => ({ success: true, response: blockingStream().response }));
    ctrl.abort();
    await result.response.body.cancel();
    slot.release(); // a stray extra call must be harmless
    expect(gate.getConsumerLoad("inst-a")).toEqual({ inFlight: 0, queued: 0 });
    noNegativeCounters(gate);
  });

  it("no slot (queue off): runs the call unchanged", async () => {
    const response = new Response("x");
    const r = await runInSlot(null, undefined, async () => ({ success: true, response }));
    expect(r.response).toBe(response);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequestGate, resolveQueueConfig, releaseWhenDone, GATE_ERROR } from "../../open-sse/services/requestGate.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("requestGate: concurrency", () => {
  it("lets maxConcurrent requests run and queues the rest in order", async () => {
    const gate = createRequestGate();
    const order = [];
    const start = (n) => gate.acquire("k", { maxConcurrent: 2 }).then((s) => { order.push(n); return s; });
    const [a, b, cP, dP] = [start(1), start(2), start(3), start(4)];
    await flush();
    expect(order).toEqual([1, 2]);
    expect(gate.getLoad("k")).toEqual({ inFlight: 2, queued: 2 });
    (await a).release();
    await flush();
    expect(order).toEqual([1, 2, 3]);
    (await b).release();
    await flush();
    expect(order).toEqual([1, 2, 3, 4]);
    (await cP).release(); (await dP).release();
    await flush();
    expect(gate.getLoad("k")).toEqual({ inFlight: 0, queued: 0 });
  });

  it("release is idempotent", async () => {
    const gate = createRequestGate();
    const s = await gate.acquire("k", { maxConcurrent: 1 });
    s.release(); s.release(); s.release();
    const t = await gate.acquire("k", { maxConcurrent: 1 });
    expect(gate.getLoad("k").inFlight).toBe(1);
    t.release();
  });

  it("keeps accounts independent", async () => {
    const gate = createRequestGate();
    await gate.acquire("a", { maxConcurrent: 1 });
    const second = await gate.acquire("b", { maxConcurrent: 1 });
    expect(second.waitedMs).toBe(0);
  });
});

describe("requestGate: spacing", () => {
  it("spaces request starts by minIntervalMs", async () => {
    const gate = createRequestGate();
    const starts = [];
    const t0 = Date.now();
    const go = async () => { const s = await gate.acquire("k", { maxConcurrent: 5, minIntervalMs: 1000 }); starts.push(Date.now() - t0); s.release(); };
    const all = [go(), go(), go()];
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(all);
    expect(starts).toEqual([0, 1000, 2000]);
  });
});

describe("requestGate: limits and cancellation", () => {
  it("rejects immediately when the queue is full", async () => {
    const gate = createRequestGate();
    await gate.acquire("k", { maxConcurrent: 1 });
    const q1 = gate.acquire("k", { maxConcurrent: 1, maxQueue: 1, maxWaitMs: 0 });
    await expect(gate.acquire("k", { maxConcurrent: 1, maxQueue: 1 })).rejects.toMatchObject({ code: GATE_ERROR.QUEUE_FULL });
    q1.catch(() => {});
  });

  it("rejects a waiter that waits longer than maxWaitMs and lets the next one through", async () => {
    const gate = createRequestGate();
    const first = await gate.acquire("k", { maxConcurrent: 1 });
    const slow = gate.acquire("k", { maxConcurrent: 1, maxWaitMs: 1000 });
    slow.catch(() => {});
    await vi.advanceTimersByTimeAsync(1001);
    await expect(slow).rejects.toMatchObject({ code: GATE_ERROR.QUEUE_TIMEOUT });
    expect(gate.getLoad("k").queued).toBe(0);
    first.release();
    const next = await gate.acquire("k", { maxConcurrent: 1 });
    expect(next.waitedMs).toBe(0);
  });

  it("removes an aborted waiter from the queue", async () => {
    const gate = createRequestGate();
    await gate.acquire("k", { maxConcurrent: 1 });
    const ctrl = new AbortController();
    const waiting = gate.acquire("k", { maxConcurrent: 1, signal: ctrl.signal });
    waiting.catch(() => {});
    ctrl.abort();
    await expect(waiting).rejects.toMatchObject({ code: GATE_ERROR.ABORTED });
    expect(gate.getLoad("k").queued).toBe(0);
  });

  it("rejects when already aborted", async () => {
    const gate = createRequestGate();
    const ctrl = new AbortController(); ctrl.abort();
    await expect(gate.acquire("k", { signal: ctrl.signal })).rejects.toMatchObject({ code: GATE_ERROR.ABORTED });
  });
});

describe("resolveQueueConfig", () => {
  it("gates antigravity by default and nothing else", () => {
    expect(resolveQueueConfig("antigravity", {}).enabled).toBe(true);
    expect(resolveQueueConfig("openrouter", {}).enabled).toBe(false);
  });
  it("applies and sanitises user overrides", () => {
    const c = resolveQueueConfig("openrouter", { requestQueue: { openrouter: { enabled: true, maxConcurrent: 0, minIntervalMs: -5, maxQueue: "abc", maxWaitMs: 500 } } });
    // invalid values fall back to the provider default instead of being used
    expect(c).toMatchObject({ enabled: true, maxConcurrent: 4, minIntervalMs: 0, maxWaitMs: 500 });
    expect(c.maxQueue).toBeGreaterThan(0);
    expect(resolveQueueConfig("antigravity", { requestQueue: { antigravity: { enabled: false } } }).enabled).toBe(false);
  });
});

describe("releaseWhenDone", () => {
  it("releases after the body has been fully read", async () => {
    vi.useRealTimers();
    const release = vi.fn();
    const res = releaseWhenDone(new Response("hello"), release);
    expect(release).not.toHaveBeenCalled();
    expect(await res.text()).toBe("hello");
    expect(release).toHaveBeenCalledTimes(1);
  });
  it("releases when the client cancels the stream", async () => {
    vi.useRealTimers();
    const release = vi.fn();
    const src = new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode("x")); } });
    const res = releaseWhenDone(new Response(src), release);
    await res.body.cancel();
    expect(release).toHaveBeenCalledTimes(1);
  });
  it("releases a body-less response immediately and a never-read one after the hold limit", async () => {
    const r1 = vi.fn();
    releaseWhenDone(new Response(null, { status: 204 }), r1);
    expect(r1).toHaveBeenCalledTimes(1);
    const r2 = vi.fn();
    releaseWhenDone(new Response("never read"), r2, { maxHoldMs: 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(r2).toHaveBeenCalledTimes(1);
  });
});

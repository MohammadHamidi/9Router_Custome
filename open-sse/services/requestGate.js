/**
 * Per-key request gate: a bounded FIFO queue that limits how many requests run at once and how
 * quickly new ones start, per upstream account.
 *
 * Why: a gateway turns many client calls into a burst on ONE upstream account. A gate keeps that
 * burst within what the account (and the provider's rate limits) can take: it caps concurrency,
 * spaces request starts, and refuses to queue without bound. Waiting requests are served in
 * order, abandoned requests leave the queue, and every slot is released exactly once.
 *
 * Pacing is deterministic. This module does not randomise timing and is not meant to make
 * traffic look like it came from a different client.
 *
 * A key is usually `${provider}:${connectionId}`.
 */

export const GATE_ERROR = Object.freeze({
  QUEUE_FULL: "QUEUE_FULL",
  CONSUMER_QUEUE_FULL: "CONSUMER_QUEUE_FULL",
  QUEUE_TIMEOUT: "QUEUE_TIMEOUT",
  ABORTED: "ABORTED",
});

function gateError(code, message, retryAfterMs) {
  const err = new Error(message);
  err.code = code;
  if (retryAfterMs != null) err.retryAfterMs = retryAfterMs;
  return err;
}

/**
 * Per-consumer limits (provisioning consumers, one per Korsi instance). A consumer's counters span
 * every key of the gate, so its cap holds across upstream accounts. Admission is "oldest waiter
 * whose consumer is under its cap", so a capped consumer never blocks the requests queued behind it.
 * A waiter without `consumer` (dashboard keys, CLI) is limited only by the key's own limits.
 *
 * Waiter states: queued -> admitted (counted in inFlight) -> released; queued -> rejected | aborted.
 */
export function createRequestGate({ now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  /** @type {Map<string, {inFlight:number, queue:Array, lastStart:number, timer:any}>} */
  const states = new Map();
  /** @type {Map<string, {inFlight:number, queued:number}>} */
  const consumers = new Map();

  const stateFor = (key) => {
    let s = states.get(key);
    if (!s) { s = { inFlight: 0, queue: [], lastStart: -Infinity, timer: null }; states.set(key, s); }
    return s;
  };
  const gc = (key, s) => { if (s.inFlight === 0 && s.queue.length === 0 && !s.timer) states.delete(key); };

  const consumerFor = (id) => {
    let c = consumers.get(id);
    if (!c) { c = { inFlight: 0, queued: 0 }; consumers.set(id, c); }
    return c;
  };
  const consumerAdd = (consumer, field, delta) => {
    if (!consumer) return;
    const c = consumerFor(consumer.id);
    c[field] = Math.max(0, c[field] + delta);
    if (c.inFlight === 0 && c.queued === 0) consumers.delete(consumer.id);
  };
  const underCap = (w) => !w.consumer || (consumers.get(w.consumer.id)?.inFlight ?? 0) < w.consumer.maxConcurrent;

  function pump(key) {
    const s = states.get(key);
    if (!s || s.timer) return;
    while (s.queue.length > 0) {
      if (s.inFlight >= s.queue[0].maxConcurrent) return; // a release() will pump again
      const i = s.queue.findIndex(underCap);
      if (i < 0) break; // every waiter's consumer is at its cap; their release() pumps again
      const next = s.queue[i];
      const wait = Math.max(0, s.lastStart + next.minIntervalMs - now());
      if (wait > 0) {
        s.timer = setTimer(() => { s.timer = null; pump(key); }, wait);
        return;
      }
      s.queue.splice(i, 1);
      next.cleanup();
      consumerAdd(next.consumer, "queued", -1);
      consumerAdd(next.consumer, "inFlight", 1);
      s.inFlight++;
      s.lastStart = now();
      next.resolve({ waitedMs: now() - next.enqueuedAt, release: makeRelease(key, s, next.consumer) });
    }
    gc(key, s);
  }

  function makeRelease(key, s, consumer) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.inFlight = Math.max(0, s.inFlight - 1);
      consumerAdd(consumer, "inFlight", -1);
      pump(key);
      gc(key, s);
      // The consumer may have waiters on other accounts that only its cap was holding back.
      if (consumer) for (const k of [...states.keys()]) if (k !== key) pump(k);
    };
  }

  /**
   * Wait for a slot. Resolves with { release, waitedMs }; the caller MUST call release() once the
   * request is completely finished (for streams: when the stream ends or is cancelled).
   *
   * @param {string} key
   * @param {{maxConcurrent?:number, minIntervalMs?:number, maxQueue?:number, maxWaitMs?:number, signal?:AbortSignal,
   *          consumer?:{id:string, maxConcurrent:number, maxQueued:number}|null}} [opts]
   */
  function acquire(key, opts = {}) {
    const { maxConcurrent = 1, minIntervalMs = 0, maxQueue = 50, maxWaitMs = 120000, signal, consumer = null } = opts;
    const s = stateFor(key);

    if (signal?.aborted) { gc(key, s); return Promise.reject(gateError(GATE_ERROR.ABORTED, "Request aborted before it started")); }
    if (consumer && (consumers.get(consumer.id)?.queued ?? 0) >= consumer.maxQueued) {
      gc(key, s);
      return Promise.reject(gateError(GATE_ERROR.CONSUMER_QUEUE_FULL, `Too many queued requests for this consumer (${consumer.maxQueued})`, Math.max(1000, minIntervalMs)));
    }
    if (s.queue.length >= maxQueue) {
      gc(key, s);
      return Promise.reject(gateError(GATE_ERROR.QUEUE_FULL, `Too many queued requests (${s.queue.length})`, Math.max(1000, minIntervalMs * s.queue.length)));
    }

    return new Promise((resolve, reject) => {
      const waiter = { maxConcurrent, minIntervalMs, consumer, enqueuedAt: now(), resolve, reject, cleanup: () => {} };
      let waitTimer = null;
      let onAbort = null;
      waiter.cleanup = () => {
        if (waitTimer) clearTimer(waitTimer);
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      };
      const leave = (err) => {
        const i = s.queue.indexOf(waiter);
        if (i < 0) return; // already admitted; cleanup() normally prevents this
        s.queue.splice(i, 1);
        consumerAdd(consumer, "queued", -1);
        waiter.cleanup();
        reject(err);
        gc(key, s);
        pump(key); // the next waiter may now be at the head
      };
      if (maxWaitMs > 0 && Number.isFinite(maxWaitMs)) {
        waitTimer = setTimer(() => leave(gateError(GATE_ERROR.QUEUE_TIMEOUT, `Waited ${maxWaitMs}ms in the queue`, Math.max(1000, minIntervalMs))), maxWaitMs);
      }
      if (signal) {
        onAbort = () => leave(gateError(GATE_ERROR.ABORTED, "Request aborted while queued"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      s.queue.push(waiter);
      consumerAdd(consumer, "queued", 1);
      pump(key);
    });
  }

  /** Current load for a key: used to prefer the least-busy account. */
  function getLoad(key) {
    const s = states.get(key);
    return s ? { inFlight: s.inFlight, queued: s.queue.length } : { inFlight: 0, queued: 0 };
  }

  function getConsumerLoad(id) {
    const c = consumers.get(id);
    return c ? { inFlight: c.inFlight, queued: c.queued } : { inFlight: 0, queued: 0 };
  }

  return { acquire, getLoad, getConsumerLoad, _states: states, _consumers: consumers };
}

/**
 * Gate limits for a consumer, from its stored limits (null = default) and the provider's queue
 * config. Defaults leave room for others: one slot fewer than the global limit, a fifth of the queue.
 * @param {{externalId:string, maxConcurrentRequests?:number|null, maxQueuedRequests?:number|null}|null} stored
 */
export function consumerGateLimits(stored, queueCfg) {
  if (!stored?.externalId) return null;
  return {
    id: stored.externalId,
    maxConcurrent: stored.maxConcurrentRequests ?? Math.max(1, (queueCfg?.maxConcurrent ?? 1) - 1),
    maxQueued: stored.maxQueuedRequests ?? Math.max(1, Math.floor((queueCfg?.maxQueue ?? 50) / 5)),
  };
}

// One gate per server process, shared by every route bundle.
export function getRequestGate() {
  if (!globalThis.__9routerRequestGate) globalThis.__9routerRequestGate = createRequestGate();
  return globalThis.__9routerRequestGate;
}

// Defaults per provider. Only Antigravity is gated by default: a personal OAuth account has a small
// quota and bursts are what trips its limits. Override or enable others with
// settings.requestQueue[providerId] = { enabled, maxConcurrent, minIntervalMs, maxQueue, maxWaitMs }.
export const DEFAULT_QUEUE_CONFIG = Object.freeze({
  antigravity: Object.freeze({ enabled: true, maxConcurrent: 2, minIntervalMs: 1000, maxQueue: 50, maxWaitMs: 180000 }),
});

export function resolveQueueConfig(providerId, settings) {
  const base = DEFAULT_QUEUE_CONFIG[providerId] || { enabled: false, maxConcurrent: 4, minIntervalMs: 0, maxQueue: 100, maxWaitMs: 180000 };
  const user = settings?.requestQueue?.[providerId];
  if (!user || typeof user !== "object") return { ...base };
  const num = (v, d, min = 0) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : d);
  return {
    enabled: user.enabled === undefined ? base.enabled : user.enabled === true,
    maxConcurrent: Math.max(1, Math.floor(num(user.maxConcurrent, base.maxConcurrent, 1))),
    minIntervalMs: num(user.minIntervalMs, base.minIntervalMs),
    maxQueue: Math.max(1, Math.floor(num(user.maxQueue, base.maxQueue, 1))),
    maxWaitMs: num(user.maxWaitMs, base.maxWaitMs),
  };
}

/**
 * Wrap a Response so `release` runs when its body finishes, errors, or is cancelled by the client.
 * A response without a body (or already-buffered JSON) is released immediately by the caller.
 */
export function releaseWhenDone(response, release, { maxHoldMs = 15 * 60 * 1000 } = {}) {
  // Safety net: a client that never reads or cancels the body must not hold a slot forever.
  const timer = setTimeout(release, maxHoldMs);
  timer.unref?.();
  const done = () => { clearTimeout(timer); release(); };

  if (!response?.body) { done(); return response; }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done: finished } = await reader.read();
        if (finished) { done(); controller.close(); } else controller.enqueue(value);
      } catch (e) {
        done();
        controller.error(e);
      }
    },
    cancel(reason) {
      done();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Run an upstream call inside a held slot and release it exactly once, whatever happens:
 * thrown error, upstream failure, buffered reply (released at once), or a stream (released when
 * it ends, errors, is cancelled, the client aborts, or the safety limit in releaseWhenDone fires).
 * With no slot (queue off) the call runs unchanged.
 */
export async function runInSlot(slot, signal, run, holdOpts) {
  if (!slot) return run();
  let result;
  try { result = await run(); } catch (err) { slot.release(); throw err; }
  if (!result?.success) { slot.release(); return result; }
  // A buffered (non-SSE) response is already complete, so it must not hold the slot until
  // someone reads the body. For streams, a client that hangs up frees the slot at once
  // instead of waiting for the safety timer in releaseWhenDone.
  const isStream = /text\/event-stream/i.test(result.response?.headers?.get?.("content-type") || "");
  if (!isStream) { slot.release(); return result; }
  if (signal?.aborted) slot.release();
  else signal?.addEventListener?.("abort", slot.release, { once: true });
  result.response = releaseWhenDone(result.response, slot.release, holdOpts);
  return result;
}

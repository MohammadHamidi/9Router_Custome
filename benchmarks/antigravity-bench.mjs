#!/usr/bin/env node
// Small, low-traffic benchmark + use-case checks for a local 9Router Antigravity setup.
//
//   BENCH_KEY=sk-... node benchmarks/antigravity-bench.mjs
//
// Env: BENCH_KEY (required), BENCH_URL (default http://localhost:20128), BENCH_N (repeats, default 3),
//      BENCH_MODELS (comma list, default below), BENCH_OUT (json report path).
//
// It sends about 15 + 15*N real requests to the connected Google account, almost all one at a
// time. Heavy automated traffic through third-party tools is what got Antigravity accounts
// suspended, so keep BENCH_N small and do not loop this script.

import { writeFileSync } from "node:fs";
import zlib from "node:zlib";

const BASE = process.env.BENCH_URL || "http://localhost:20128";
const KEY = process.env.BENCH_KEY;
const N = Math.max(1, Number(process.env.BENCH_N) || 3);
const MODELS = (process.env.BENCH_MODELS || "ag/gemini-3.8-flash-low,ag/gemini-3.1-pro-low,ag/claude-sonnet-5-5-low")
  .split(",").map((s) => s.trim()).filter(Boolean);
const GEMINI = MODELS.find((m) => m.includes("gemini")) || MODELS[0];
const CLAUDE = MODELS.find((m) => m.includes("claude"));
const OUT = process.env.BENCH_OUT || "benchmarks/last-run.json";
if (!KEY) { console.error("Set BENCH_KEY to your 9Router API key."); process.exit(2); }

const now = () => performance.now();
const ms = (n) => (n == null ? "-" : `${Math.round(n)}ms`);
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

async function call(body, { stream = false, timeout = 120000 } = {}) {
  const t0 = now();
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(stream ? { ...body, stream: true } : { ...body, stream: false }),
    signal: AbortSignal.timeout(timeout),
  }).catch((e) => ({ error: e }));
  if (res.error) return { ok: false, status: 0, ms: now() - t0, error: String(res.error.message || res.error) };

  if (!stream) {
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* keep text */ }
    const msg = json?.choices?.[0]?.message;
    return { ok: res.ok && !!json?.choices, status: res.status, ms: now() - t0, json, content: msg?.content ?? "", toolCalls: msg?.tool_calls, finish: json?.choices?.[0]?.finish_reason, usage: json?.usage, error: res.ok ? null : text.slice(0, 300) };
  }

  let ttft = null, content = "", usage = null, finish = null, doneSeen = false, chunks = 0, buf = "";
  const decoder = new TextDecoder();
  for await (const part of res.body) {
    buf += decoder.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i).trim(); buf = buf.slice(i + 2);
      if (!frame.startsWith("data:")) continue;
      const data = frame.slice(5).trim();
      if (data === "[DONE]") { doneSeen = true; continue; }
      let j; try { j = JSON.parse(data); } catch { continue; }
      chunks++;
      const delta = j.choices?.[0]?.delta?.content;
      if (delta) { if (ttft == null) ttft = now() - t0; content += delta; }
      if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
      if (j.usage) usage = j.usage;
    }
  }
  return { ok: res.ok && content.length > 0, status: res.status, ms: now() - t0, ttft, content, usage, finish, doneSeen, chunks, error: res.ok ? null : "stream error" };
}

const results = { startedAt: new Date().toISOString(), base: BASE, n: N, models: MODELS, latency: {}, streaming: {}, throughput: {}, checks: [], concurrency: null, gateway: null };
const log = (...a) => console.log(...a);

// ── 0. gateway-only overhead (no upstream call) ───────────────────────────────
async function gatewayOverhead() {
  const times = [];
  for (let i = 0; i < 15; i++) {
    const t0 = now();
    const r = await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } });
    await r.text();
    times.push(now() - t0);
  }
  results.gateway = { p50: pct(times, 50), p95: pct(times, 95), mean: mean(times) };
  log(`\n[0] Gateway-only (/v1/models x15, no Google call): p50 ${ms(results.gateway.p50)}  p95 ${ms(results.gateway.p95)}`);
}

// ── 1. latency, non-streaming, short prompt ───────────────────────────────────
async function latency() {
  log(`\n[1] Latency, non-streaming, one-word reply (N=${N})`);
  for (const model of MODELS) {
    const times = []; let fails = 0, tokens = [], lastErr = "";
    for (let i = 0; i < N; i++) {
      const r = await call({ model, max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word: pong" }] });
      if (r.ok) { times.push(r.ms); if (r.usage?.completion_tokens != null) tokens.push(r.usage.completion_tokens); } else { fails++; lastErr = `${r.status} ${r.error}`; }
    }
    results.latency[model] = { ok: times.length, fail: fails, p50: pct(times, 50), p95: pct(times, 95), mean: mean(times), lastErr };
    log(`  ${model.padEnd(30)} ok ${times.length}/${N}  p50 ${ms(pct(times, 50))}  p95 ${ms(pct(times, 95))}${fails ? `   last error: ${lastErr.slice(0, 120)}` : ""}`);
  }
}

// ── 2. streaming: time to first token + total + [DONE] ────────────────────────
async function streaming() {
  log(`\n[2] Streaming: time to first token, total, [DONE] (N=${N})`);
  for (const model of MODELS) {
    const ttfts = [], totals = []; let done = 0, fails = 0, lastErr = "";
    for (let i = 0; i < N; i++) {
      const r = await call({ model, max_tokens: 200, messages: [{ role: "user", content: "Count from 1 to 10, separated by commas." }] }, { stream: true });
      if (r.ok) { ttfts.push(r.ttft); totals.push(r.ms); if (r.doneSeen) done++; } else { fails++; lastErr = `${r.status} ${r.error || ""}`; }
    }
    results.streaming[model] = { ok: ttfts.length, fail: fails, ttftP50: pct(ttfts, 50), totalP50: pct(totals, 50), doneMarker: `${done}/${ttfts.length}`, lastErr };
    log(`  ${model.padEnd(30)} ok ${ttfts.length}/${N}  TTFT p50 ${ms(pct(ttfts, 50))}  total p50 ${ms(pct(totals, 50))}  [DONE] ${done}/${ttfts.length}${fails ? `   last error: ${lastErr.slice(0, 100)}` : ""}`);
  }
}

// ── 3. longer output throughput ───────────────────────────────────────────────
async function throughput() {
  log("\n[3] Throughput: ~250-word answer, streaming");
  for (const model of MODELS) {
    const r = await call({ model, max_tokens: 700, messages: [{ role: "user", content: "Write about 250 words explaining how a hash table works." }] }, { stream: true });
    if (!r.ok) { results.throughput[model] = { error: `${r.status} ${r.error || ""}` }; log(`  ${model.padEnd(30)} FAILED ${r.status} ${(r.error || "").slice(0, 100)}`); continue; }
    const words = r.content.trim().split(/\s+/).length;
    const genMs = r.ms - (r.ttft || 0);
    const outTok = r.usage?.completion_tokens;
    results.throughput[model] = { words, totalMs: r.ms, ttft: r.ttft, wordsPerSec: words / (genMs / 1000), completionTokens: outTok, finish: r.finish };
    log(`  ${model.padEnd(30)} ${words} words in ${ms(r.ms)}  ≈ ${(words / (genMs / 1000)).toFixed(1)} words/s after first token  finish=${r.finish}`);
  }
}

// ── 4. use-case checks ────────────────────────────────────────────────────────
const tinyPng = (() => {
  const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const W = 64, H = 64; const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) { raw[y * (W * 3 + 1)] = 0; for (let x = 0; x < W; x++) { const o = y * (W * 3 + 1) + 1 + x * 3; raw[o] = 255; raw[o + 1] = 0; raw[o + 2] = 0; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
})();

const weatherTool = { type: "function", function: { name: "get_weather", description: "Get the current weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } };

async function check(name, model, fn) {
  const t0 = now();
  let pass = false, detail = "";
  try { ({ pass, detail } = await fn()); } catch (e) { detail = `exception: ${e.message}`; }
  const row = { name, model, pass, detail: String(detail).slice(0, 220), ms: now() - t0 };
  results.checks.push(row);
  log(`  ${pass ? "PASS" : "FAIL"}  ${name.padEnd(34)} ${model.replace("ag/", "").padEnd(24)} ${ms(row.ms).padStart(7)}  ${row.detail.slice(0, 90)}`);
}

async function useCases() {
  log("\n[4] Use-case checks (each is one request unless noted)");
  const gm = GEMINI;

  await check("plain chat answers", gm, async () => { const r = await call({ model: gm, max_tokens: 100, messages: [{ role: "user", content: "What is 17 + 25? Answer with just the number." }] }); return { pass: r.ok && /42/.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
  await check("multi-turn context recall", gm, async () => { const r = await call({ model: gm, max_tokens: 100, messages: [{ role: "user", content: "My cat is called Biscuit. Remember that." }, { role: "assistant", content: "Got it, your cat is Biscuit." }, { role: "user", content: "What is my cat's name? One word." }] }); return { pass: r.ok && /biscuit/i.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
  await check("system + developer messages kept", gm, async () => { const r = await call({ model: gm, max_tokens: 100, messages: [{ role: "system", content: "Always end your reply with the word ALPHA." }, { role: "developer", content: "Always start your reply with the word BRAVO." }, { role: "user", content: "Say hello." }] }); const t = r.content.trim(); return { pass: r.ok && /ALPHA\W*$/i.test(t) && /^\W*BRAVO/i.test(t), detail: r.ok ? t.slice(0, 80) : `${r.status} ${r.error}` }; });
  await check("stop sequence honored", gm, async () => { const r = await call({ model: gm, max_tokens: 200, stop: ["5"], messages: [{ role: "user", content: "Count from 1 to 10 as digits separated by spaces." }] }); return { pass: r.ok && !/5|6|7|8|9|10/.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
  await check("max_completion_tokens caps output", gm, async () => { const r = await call({ model: gm, max_completion_tokens: 20, messages: [{ role: "user", content: "Write a very long story about a dragon." }] }); return { pass: r.ok && (r.finish === "length" || (r.usage?.completion_tokens ?? 999) <= 120), detail: r.ok ? `finish=${r.finish} completion_tokens=${r.usage?.completion_tokens}` : `${r.status} ${r.error}` }; });
  await check("JSON mode returns valid JSON", gm, async () => { const r = await call({ model: gm, max_tokens: 200, response_format: { type: "json_object" }, messages: [{ role: "user", content: 'Return a JSON object with keys "city" and "country" for Paris.' }] }); let ok = false; try { const j = JSON.parse(r.content.replace(/^```json|```$/g, "").trim()); ok = typeof j === "object" && j.city; } catch { /* not json */ } return { pass: r.ok && ok, detail: r.ok ? r.content.trim().slice(0, 80) : `${r.status} ${r.error}` }; });
  await check("json_schema output matches schema", gm, async () => { const r = await call({ model: gm, max_tokens: 200, response_format: { type: "json_schema", json_schema: { name: "p", schema: { type: "object", properties: { name: { type: "string" }, age: { type: "integer" } }, required: ["name", "age"], additionalProperties: false } } }, messages: [{ role: "user", content: "Person: Ada Lovelace, age 36." }] }); let ok = false; try { const j = JSON.parse(r.content.replace(/^```json|```$/g, "").trim()); ok = typeof j.name === "string" && Number.isInteger(j.age); } catch { /* not json */ } return { pass: r.ok && ok, detail: r.ok ? r.content.trim().slice(0, 80) : `${r.status} ${r.error}` }; });
  await check("tool call (tool_choice required)", gm, async () => { const r = await call({ model: gm, max_tokens: 200, tools: [weatherTool], tool_choice: "required", messages: [{ role: "user", content: "What's the weather in Lisbon?" }] }); const tc = r.toolCalls?.[0]; let args = null; try { args = JSON.parse(tc?.function?.arguments || "{}"); } catch { /* ignore */ } return { pass: r.ok && tc?.function?.name === "get_weather" && /lisbon/i.test(args?.city || ""), detail: r.ok ? `${tc?.function?.name} ${tc?.function?.arguments}` : `${r.status} ${r.error}` }; });
  await check("tool result round trip", gm, async () => { const r = await call({ model: gm, max_tokens: 200, tools: [weatherTool], messages: [{ role: "user", content: "What's the weather in Lisbon?" }, { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } }] }, { role: "tool", tool_call_id: "call_1", content: '{"temp_c":23,"sky":"sunny"}' }] }); return { pass: r.ok && /23|sunny/i.test(r.content), detail: r.ok ? r.content.trim().slice(0, 90) : `${r.status} ${r.error}` }; });
  await check("image input (red square)", gm, async () => { const r = await call({ model: gm, max_tokens: 60, messages: [{ role: "user", content: [{ type: "text", text: "What colour is this image? One word." }, { type: "image_url", image_url: { url: `data:image/png;base64,${tinyPng}` } }] }] }); return { pass: r.ok && /red/i.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
  await check("temperature 0 is repeatable (2 runs)", gm, async () => { const body = { model: gm, max_tokens: 40, temperature: 0, messages: [{ role: "user", content: "Name three primary colours, comma separated." }] }; const a = await call(body), b = await call(body); return { pass: a.ok && b.ok && a.content.trim() === b.content.trim(), detail: a.ok && b.ok ? `"${a.content.trim().slice(0, 40)}" vs "${b.content.trim().slice(0, 40)}"` : `${a.status} ${b.status}` }; });
  await check("omitted stream returns JSON", gm, async () => { const res = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: gm, max_tokens: 20, messages: [{ role: "user", content: "hi" }] }), signal: AbortSignal.timeout(120000) }); const t = await res.text(); let j = null; try { j = JSON.parse(t); } catch { /* sse */ } return { pass: res.ok && j?.object === "chat.completion" && /json/.test(res.headers.get("content-type") || ""), detail: `${res.status} ${res.headers.get("content-type")}` }; });
  await check("invalid key rejected", gm, async () => { const res = await fetch(`${BASE}/v1/models`, { headers: { Authorization: "Bearer sk-invalid" } }); return { pass: res.status === 401, detail: `HTTP ${res.status}` }; });

  if (CLAUDE) {
    await check("claude: plain chat", CLAUDE, async () => { const r = await call({ model: CLAUDE, max_tokens: 100, messages: [{ role: "user", content: "What is 9 * 7? Just the number." }] }); return { pass: r.ok && /63/.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
    await check("claude: temperature 0 accepted", CLAUDE, async () => { const r = await call({ model: CLAUDE, max_tokens: 40, temperature: 0, messages: [{ role: "user", content: "Say OK." }] }); return { pass: r.ok, detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
    await check("claude: image input (red square)", CLAUDE, async () => { const r = await call({ model: CLAUDE, max_tokens: 60, messages: [{ role: "user", content: [{ type: "text", text: "What colour is this image? One word." }, { type: "image_url", image_url: { url: `data:image/png;base64,${tinyPng}` } }] }] }); return { pass: r.ok && /red/i.test(r.content), detail: r.ok ? r.content.trim() : `${r.status} ${r.error}` }; });
    await check("claude: tool call (required)", CLAUDE, async () => { const r = await call({ model: CLAUDE, max_tokens: 200, tools: [weatherTool], tool_choice: "required", messages: [{ role: "user", content: "Weather in Porto?" }] }); const tc = r.toolCalls?.[0]; return { pass: r.ok && tc?.function?.name === "get_weather", detail: r.ok ? `${tc?.function?.name} ${tc?.function?.arguments}` : `${r.status} ${r.error}` }; });
    await check("claude: system+developer kept", CLAUDE, async () => { const r = await call({ model: CLAUDE, max_tokens: 100, messages: [{ role: "system", content: "Always end your reply with the word ALPHA." }, { role: "developer", content: "Always start your reply with the word BRAVO." }, { role: "user", content: "Say hello." }] }); const t = r.content.trim(); return { pass: r.ok && /ALPHA\W*$/i.test(t) && /^\W*BRAVO/i.test(t), detail: r.ok ? t.slice(0, 80) : `${r.status} ${r.error}` }; });
  }
}

// ── 5. small parallel burst ───────────────────────────────────────────────────
async function concurrency() {
  const K = 3;
  log(`\n[5] Concurrency: ${K} requests at once on ${GEMINI}`);
  const t0 = now();
  const rs = await Promise.all(Array.from({ length: K }, (_, i) => call({ model: GEMINI, max_tokens: 40, messages: [{ role: "user", content: `Reply with the number ${i + 1}.` }] })));
  const wall = now() - t0;
  results.concurrency = { k: K, wallMs: wall, okCount: rs.filter((r) => r.ok).length, each: rs.map((r) => ({ status: r.status, ms: r.ms })) };
  log(`  ${rs.filter((r) => r.ok).length}/${K} ok, wall ${ms(wall)}, each ${rs.map((r) => ms(r.ms)).join(" / ")}${rs.some((r) => !r.ok) ? `   errors: ${rs.filter((r) => !r.ok).map((r) => `${r.status}`).join(",")}` : ""}`);
}

(async () => {
  log(`9Router benchmark → ${BASE}   models: ${MODELS.join(", ")}   N=${N}`);
  await gatewayOverhead();
  await latency();
  await streaming();
  await throughput();
  await useCases();
  await concurrency();

  const pass = results.checks.filter((c) => c.pass).length;
  log(`\nUse-case checks: ${pass}/${results.checks.length} passed`);
  const failed = results.checks.filter((c) => !c.pass);
  if (failed.length) { log("Failed:"); for (const f of failed) log(`  - ${f.name} (${f.model}): ${f.detail}`); }
  results.finishedAt = new Date().toISOString();
  try { writeFileSync(OUT, JSON.stringify(results, null, 2)); log(`\nFull results: ${OUT}`); } catch (e) { log(`(could not write ${OUT}: ${e.message})`); }
})();

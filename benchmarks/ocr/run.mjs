import { readFileSync, writeFileSync } from "node:fs";
const KEY = process.env.BENCH_KEY, B = "http://localhost:20128";
const truth = JSON.parse(readFileSync("truth.json", "utf8"));
const b64 = (f) => readFileSync(f).toString("base64");
const norm = (s) => s.replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٬،,]/g, ",").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/[‌‏‎]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const lev = (a, b) => { const m = a.length, n = b.length; let p = Array.from({ length: n + 1 }, (_, j) => j); for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; } return p[n]; };
const sim = (got, want) => { const a = norm(got), w = norm(want); return Math.max(0, 1 - lev(a, w) / Math.max(w.length, 1)); };
const call = async (model, content, extra = {}) => { const t0 = performance.now(); const r = await fetch(`${B}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model, max_tokens: 1200, messages: [{ role: "user", content }], ...extra }), signal: AbortSignal.timeout(180000) }); const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {} return { ok: r.ok, status: r.status, ms: Math.round(performance.now() - t0), text: j.choices?.[0]?.message?.content ?? "", usage: j.usage, err: r.ok ? "" : t.slice(0, 200) }; };
const img = (f) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${b64(f)}` } });
const pdf = { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${b64("doc.pdf")}` } };
const T = "Transcribe all text in this image exactly as written, line by line. Output only the text, no commentary.";
const out = [];
for (const model of ["ag/gemini-3.8-flash", "ag/claude-sonnet-4-6"]) {
  for (const [name, f, want] of [["EN clean", "en-clean.png", truth.en], ["FA clean", "fa-clean.png", truth.fa], ["FA noisy", "fa-noisy.png", truth.fa]]) {
    const r = await call(model, [{ type: "text", text: T }, img(f)]);
    const row = { model, test: name, ok: r.ok, ms: r.ms, accuracy: r.ok ? sim(r.text, want) : null, text: r.text, err: r.err };
    out.push(row); console.log(`${model.padEnd(22)} ${name.padEnd(9)} ok=${r.ok} ${String(r.ms).padStart(6)}ms  accuracy ${row.accuracy == null ? "-" : (row.accuracy * 100).toFixed(1) + "%"} ${r.err.slice(0, 120)}`);
  }
  const p = await call(model, [{ type: "text", text: "Extract all text from this PDF, page by page. Output only the text." }, pdf]);
  const need = ["INVOICE", "0457", "TX-900", "1,782.00", "72.00", "Cable kit CK-12", "آریا", "14,808,000", "IR06 2960 0000 0100 3242 4000 01"];
  const got = norm(p.text); const hit = need.filter((k) => got.includes(norm(k)));
  out.push({ model, test: "PDF 2 pages", ok: p.ok, ms: p.ms, keyHits: `${hit.length}/${need.length}`, missing: need.filter((k) => !hit.includes(k)), text: p.text, err: p.err });
  console.log(`${model.padEnd(22)} PDF       ok=${p.ok} ${String(p.ms).padStart(6)}ms  key values ${hit.length}/${need.length}  missing: ${need.filter((k) => !hit.includes(k)).join(" | ") || "none"} ${p.err.slice(0, 120)}`);
}
// structured extraction from the Persian invoice image
const ex = await call("ag/gemini-3.8-flash", [{ type: "text", text: "Extract the invoice fields from this image." }, img("fa-clean.png")], { response_format: { type: "json_schema", json_schema: { name: "invoice", schema: { type: "object", properties: { invoice_number: { type: "integer" }, date: { type: "string" }, customer: { type: "string" }, quantity: { type: "integer" }, unit_price_rial: { type: "integer" }, total_rial: { type: "integer" }, iban: { type: "string" } }, required: ["invoice_number", "date", "customer", "quantity", "unit_price_rial", "total_rial", "iban"], additionalProperties: false } } } });
console.log("\nEXTRACTION", ex.ok, ex.ms + "ms", ex.text.replace(/\s+/g, " ").slice(0, 400), ex.err);
out.push({ model: "ag/gemini-3.8-flash", test: "JSON extraction", ok: ex.ok, ms: ex.ms, text: ex.text });
writeFileSync("results.json", JSON.stringify(out, null, 1));

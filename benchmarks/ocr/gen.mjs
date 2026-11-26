import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FONT = "file:///Users/macbook_1/.claude/skills/persian-writing/assets/fonts/Vazirmatn-Regular.ttf";
const EN = ["INVOICE No. 2026-11-0457", "Date: 19 November 2026", "Customer: Acme Trading Ltd.", "Item: Industrial sensor, model TX-900 x 12", "Unit price: USD 148.50", "Total: USD 1,782.00", "IBAN: GB82 WEST 1234 5698 7654 32", "Payment due within 14 days."];
const FA = ["فاکتور فروش شمارهٔ ۴۵۷", "تاریخ: ۲۸ آبان ۱۴۰۵", "خریدار: شرکت بازرگانی آریا", "کالا: حسگر صنعتی مدل TX-900، تعداد ۱۲ عدد", "قیمت واحد: ۱٬۲۳۴٬۰۰۰ ریال", "جمع کل: ۱۴٬۸۰۸٬۰۰۰ ریال", "شمارهٔ شبا: IR06 2960 0000 0100 3242 4000 01", "مهلت پرداخت: ۱۴ روز"];
const page = (lines, { dir, font, extra = "", body = "" }) => `<!doctype html><html dir="${dir}" lang="${dir === "rtl" ? "fa" : "en"}"><meta charset="utf-8"><style>
@font-face{font-family:V;src:url(${FONT})}
html,body{margin:0}body{background:#fff;padding:36px 48px;font-family:${font};font-size:30px;line-height:1.9;color:#111;${body}}
.p{${extra}}</style><body><div class="p">${lines.map((l) => `<div>${l}</div>`).join("")}</div></html>`;
const shots = {
  "en-clean": page(EN, { dir: "ltr", font: "Helvetica, Arial, sans-serif" }),
  "fa-clean": page(FA, { dir: "rtl", font: "V, Tahoma" }),
  "fa-noisy": page(FA, { dir: "rtl", font: "V, Tahoma", body: "background:#f3ecd2;", extra: "transform:rotate(-2.5deg);filter:blur(0.8px) contrast(.55);color:#666;font-size:22px" }),
};
for (const [name, html] of Object.entries(shots)) {
  writeFileSync(`${name}.html`, html);
  execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--screenshot=${process.cwd()}/${name}.png`, "--window-size=1000,560", `file://${process.cwd()}/${name}.html`], { stdio: "ignore" });
}
// two-page PDF: English invoice + table, then Persian
const pdf = `<!doctype html><meta charset="utf-8"><style>@font-face{font-family:V;src:url(${FONT})}@page{size:A4;margin:2cm}body{font-family:Helvetica,Arial,sans-serif;font-size:14px}
table{border-collapse:collapse}td,th{border:1px solid #444;padding:6px 10px}.pb{break-before:page}.fa{direction:rtl;font-family:V,Tahoma;font-size:16px;line-height:2}</style>
<h2>${EN[0]}</h2><p>${EN[1]}<br>${EN[2]}</p><table><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Total</th></tr><tr><td>Industrial sensor TX-900</td><td>12</td><td>148.50</td><td>1,782.00</td></tr><tr><td>Cable kit CK-12</td><td>3</td><td>24.00</td><td>72.00</td></tr></table><p>${EN[7]}</p>
<div class="pb fa">${FA.map((l) => `<div>${l}</div>`).join("")}</div>`;
writeFileSync("doc.html", pdf);
execFileSync(CHROME, ["--headless=new", "--disable-gpu", `--print-to-pdf=${process.cwd()}/doc.pdf`, "--no-pdf-header-footer", `file://${process.cwd()}/doc.html`], { stdio: "ignore" });
writeFileSync("truth.json", JSON.stringify({ en: EN.join("\n"), fa: FA.join("\n") }, null, 1));
console.log("done");

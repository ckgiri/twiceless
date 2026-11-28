// Renders twiceless/assets/demo.png from a REAL run of an Express checkout endpoint.
// Usage: node scripts/screenshot.mjs   (after `npm run build`)
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const PKG = "c:/Users/mypc/OneDrive/Documents/npm/packages/mage2devs/twiceless";
const require = createRequire(`${PKG}/package.json`);
const puppeteer = require("c:/Users/mypc/OneDrive/Documents/npm/packages/mage2devs/squishfly/node_modules/puppeteer-core");
const sharp = require("c:/Users/mypc/OneDrive/Documents/npm/packages/mage2devs/favikon/node_modules/sharp");
const express = require("express");
const { expressIdempotency, memoryStore } = await import(pathToFileURL(`${PKG}/dist/index.js`).href);
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

// ---------- Real run ----------
let charges = 0;
const store = memoryStore();
const app = express();
app.use(express.json());
app.post("/checkout", expressIdempotency({ store }), (req, res) => {
  charges++; // stands in for the payment provider call
  const amount = `₹${req.body.amount.toLocaleString("en-IN")}`;
  res.status(201).json({ charge: `ch_${charges}`, charged: amount });
});
const server = await new Promise((resolve) => {
  const s = app.listen(4820, "127.0.0.1", () => resolve(s));
});

const key = crypto.randomUUID();
const post = async (amount) => {
  const res = await fetch("http://127.0.0.1:4820/checkout", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ amount }),
  });
  return {
    status: res.status,
    statusText: res.statusText,
    replayed: res.headers.get("idempotent-replayed"),
    body: await res.json(),
    chargesAfter: charges,
  };
};
const runs = [await post(4200), await post(4200), await post(9900)];
await new Promise((r) => server.close(r));
store.dispose();
console.log(JSON.stringify(runs, null, 1));
if (runs[0].status !== 201 || runs[1].replayed !== "true" || runs[2].status !== 422 || charges !== 1) {
  throw new Error("demo run did not behave as expected");
}

// ---------- HTML ----------
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const FONT = `"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif`;
const MONO = `"Cascadia Mono",Consolas,monospace`;

const labels = ["Pay clicked", "Double-click / retry", "Same key, new amount"];
const amounts = ["₹4,200", "₹4,200", "₹9,900"];
const notes = [
  (r) => `<span class="good">charged ${esc(r.body.charged)}</span>`,
  (r) => `<span class="good">replayed · not charged again</span>`,
  () => `<span class="bad">different body for this key · not charged</span>`,
];
const rows = runs
  .map((r, i) => {
    const cls = r.status === 422 ? "bad" : "ok";
    const replay = r.replayed ? `<span class="hdr">Idempotent-Replayed: true</span>` : "";
    return `<div class="row">
      <span class="num">#${i + 1}</span>
      <div class="what"><b>POST</b> /checkout <span class="amt">${amounts[i]}</span><div class="lbl">${labels[i]}</div></div>
      <div class="res"><span class="badge ${cls}">${r.status} ${esc(r.statusText)}</span>${replay}<div class="note">${notes[i](r)}</div></div>
      <span class="charges">charges: ${r.chargesAfter}</span>
    </div>`;
  })
  .join("");

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}
#card{width:916px;box-sizing:border-box;padding:32px 28px 26px;background:#fff;border-radius:24px;font-family:${FONT};color:#0f172a}
.top{display:flex;justify-content:space-between;align-items:flex-start}
h1{margin:0;font-size:25px;font-weight:800;letter-spacing:-.3px}
.sub{margin:8px 0 0;color:#475569;font-size:16px}
.pill{background:#dcfce7;color:#166534;font-weight:700;border-radius:999px;padding:9px 16px;font-size:15px;white-space:nowrap}
.req{margin-top:22px;display:flex;gap:10px;align-items:center;font-family:${MONO};font-size:13.5px;color:#334155}
.req .k{background:#ede9fe;color:#5b21b6;border-radius:6px;padding:3px 8px}
.log{margin-top:14px;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden}
.row{display:grid;grid-template-columns:40px 250px 1fr 110px;align-items:center;padding:14px 18px;border-top:1px solid #f1f5f9;font-size:15px}
.row:first-child{border-top:0}
.num{color:#64748b;font-weight:700}
.what{font-family:${MONO};font-size:13.5px;color:#334155}
.what b{background:#0f172a;color:#fff;border-radius:6px;padding:2px 7px;font-weight:600;margin-right:4px}
.amt{color:#0f172a;font-weight:700;margin-left:4px}
.lbl{font-family:${FONT};color:#94a3b8;font-size:13px;margin-top:5px}
.badge{display:inline-block;border-radius:8px;padding:4px 10px;font-weight:700;font-family:${MONO};font-size:13.5px}
.badge.ok{background:#dcfce7;color:#15803d}
.badge.bad{background:#fee2e2;color:#b91c1c}
.hdr{display:inline-block;margin-left:8px;background:#e0f2fe;color:#0369a1;border-radius:8px;padding:4px 9px;font-family:${MONO};font-size:12.5px;font-weight:600}
.note{margin-top:6px;font-weight:600;font-size:14.5px}
.good{color:#15803d}.bad{color:#b91c1c}
.charges{justify-self:end;font-family:${MONO};font-size:13.5px;color:#475569;background:#f1f5f9;border-radius:8px;padding:4px 10px}
.code{margin-top:18px;background:#f1f5f9;border-radius:12px;padding:15px 18px;font-family:${MONO};font-size:14px;color:#334155}
.code .k{color:#7c3aed}.code .s{color:#047857}
.foot{margin-top:14px;display:flex;justify-content:space-between;align-items:center}
.done{color:#15803d;font-weight:800;font-size:17px}
.fine{color:#94a3b8;font-size:12.5px}
</style></head><body><div id="card">
  <div class="top">
    <div><h1>twiceless</h1><p class="sub">Do it once, never twice. Idempotency-Key handling for any framework.</p></div>
    <div class="pill">charged once</div>
  </div>
  <div class="req"><span>Idempotency-Key:</span><span class="k">${esc(key)}</span></div>
  <div class="log">${rows}</div>
  <div class="code">app.post(<span class="s">"/checkout"</span>, expressIdempotency({ store }), handler)</div>
  <div class="foot">
    <div class="done">✔ Real run · charges made: ${charges}</div>
    <div class="fine">Express 5 · three requests with the same key</div>
  </div>
</div></body></html>`;

const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 900, deviceScaleFactor: 2 });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  const card = await page.$("#card");
  const png = await card.screenshot({ omitBackground: true });
  const out = `${PKG}/assets/demo.png`;
  await sharp(png).png({ compressionLevel: 9 }).toFile(out);
  const meta = await sharp(out).metadata();
  console.log(`wrote ${out} (${meta.width}x${meta.height})`);
} finally {
  await browser.close();
}

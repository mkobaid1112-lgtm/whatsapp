const express = require("express");
const QRCode = require("qrcode");
const { Client, LocalAuth } = require("whatsapp-web.js");

const fs = require("fs");
const path = require("path");

// all installed Chromium-based browsers (Edge ships with Windows)
function findBrowsers() {
  const env = process.env, cands = [];
  if (env.CHROME_PATH) cands.push(env.CHROME_PATH);
  if (process.platform === "win32") {
    const bases = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const rel of ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe", "BraveSoftware/Brave-Browser/Application/brave.exe"])
      for (const base of bases) cands.push(path.join(base, rel));
  } else if (process.platform === "darwin") {
    for (const root of ["/Applications", path.join(env.HOME || "", "Applications")]) {
      cands.push(root + "/Google Chrome.app/Contents/MacOS/Google Chrome",
                 root + "/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                 root + "/Brave Browser.app/Contents/MacOS/Brave Browser",
                 root + "/Chromium.app/Contents/MacOS/Chromium");
    }
  } else {
    cands.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge");
  }
  return [...new Set(cands)].filter((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

const DATA_DIR = process.env.WA_DATA_DIR || path.join(__dirname, ".wwebjs_auth");
fs.mkdirSync(DATA_DIR, { recursive: true });
const LOG_FILE = path.join(DATA_DIR, "log.txt");
function log(...a) {
  const line = new Date().toISOString() + " " + a.map(String).join(" ");
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.static(__dirname + "/public"));
app.get("/vendor/xlsx.full.min.js", (req, res) => res.sendFile(require.resolve("xlsx/dist/xlsx.full.min.js")));

// ---------- WhatsApp client ----------
let waState = "starting"; // starting | qr | ready | disconnected | nobrowser
let qrDataUrl = null, lastError = null, attempt = 0, client = null;
const browsers = findBrowsers();
log("platform", process.platform, "browsers:", JSON.stringify(browsers));

function startClient() {
  if (!browsers.length) { waState = "nobrowser"; log("no browser found"); return; }
  const browserPath = browsers[attempt % browsers.length];
  attempt++;
  waState = "starting"; qrDataUrl = null;
  log("starting attempt", attempt, "with", browserPath);
  const c = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(DATA_DIR, "session") }), // keeps you logged in
    webVersionCache: { type: "local", path: path.join(DATA_DIR, "cache") },
    puppeteer: { headless: true, executablePath: browserPath, timeout: 120000, protocolTimeout: 300000,
                 args: ["--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check"] },
  });
  client = c;
  c.on("qr", async (qr) => { if (client !== c) return; waState = "qr"; lastError = null; qrDataUrl = await QRCode.toDataURL(qr); log("qr ready"); });
  c.on("authenticated", () => log("authenticated"));
  c.on("auth_failure", (m) => { lastError = "فشل تسجيل الدخول: " + m; log("auth_failure", m); });
  c.on("ready", () => { if (client !== c) return; waState = "ready"; qrDataUrl = null; lastError = null; log("ready"); });
  c.on("disconnected", (r) => { if (client !== c) return; waState = "disconnected"; log("disconnected", r); retry(5000); });
  c.initialize().catch((e) => {
    if (client !== c) return;
    lastError = (e && e.message) || String(e);
    waState = "disconnected"; log("initialize failed:", e && e.stack || e);
    retry(10000);
  });
}
let retryTimer = null;
function retry(ms) {
  clearTimeout(retryTimer);
  const old = client;
  retryTimer = setTimeout(async () => { try { await old.destroy(); } catch {} startClient(); }, ms);
}
startClient();

// ---------- campaign state ----------
let job = null; // { total, sent, failed, notOnWa, running, log: [] }
let stopFlag = false;

function toLatinDigits(s) {
  return s.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d));
}
function normalize(raw, cc) {
  let n = toLatinDigits(raw).replace(/[^\d+]/g, "");
  if (n.startsWith("+")) n = n.slice(1);
  else if (n.startsWith("00")) n = n.slice(2);
  else if (n.startsWith("0")) n = cc + n.slice(1);
  else if (n.length === 9 && n.startsWith("5") && cc === "966") n = cc + n;
  return /^\d{8,15}$/.test(n) ? n : null;
}
// each line: a number, optionally followed by a name (any separator)
function parseContacts(text, cc) {
  const seen = new Set(), out = [];
  for (const line of toLatinDigits(text).split(/\r?\n/)) {
    const m = line.match(/\+?\d[\d \t\-().]{6,}\d/);
    if (!m) continue;
    const num = normalize(m[0], cc);
    if (!num || seen.has(num)) continue;
    seen.add(num);
    const name = line.replace(m[0], "").replace(/[,;\t"|]+/g, " ").trim();
    out.push({ num, name });
  }
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

app.get("/api/status", (req, res) => res.json({ waState, qr: qrDataUrl, job, lastError, attempt, logFile: LOG_FILE }));
app.post("/api/retry", (req, res) => { retry(0); res.json({ ok: true }); });

app.post("/api/preview", (req, res) => {
  const list = parseContacts(req.body.text || "", String(req.body.cc || "966").replace(/\D/g, ""));
  res.json({ count: list.length, sample: list.slice(0, 5) });
});

app.post("/api/send", async (req, res) => {
  if (waState !== "ready") return res.status(400).json({ error: "واتساب مو متصل، امسح الباركود أول" });
  if (job && job.running) return res.status(400).json({ error: "فيه إرسال شغّال" });
  const { text, message, cc, minDelay = 8, maxDelay = 20 } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: "اكتب الرسالة" });
  const list = parseContacts(text || "", String(cc || "966").replace(/\D/g, ""));
  if (!list.length) return res.status(400).json({ error: "ما فيه أرقام صالحة" });

  stopFlag = false;
  job = { total: list.length, sent: 0, failed: 0, notOnWa: 0, running: true, log: [] };
  res.json({ ok: true, total: list.length });

  const lo = Math.max(3, +minDelay), hi = Math.max(lo, +maxDelay);
  for (let i = 0; i < list.length && !stopFlag; i++) {
    const { num, name } = list[i];
    const body = message.replace(/\{(الاسم|name)\}/g, name || "");
    let status, info = "";
    try {
      const id = await client.getNumberId(num);
      if (!id) { status = "notOnWa"; job.notOnWa++; info = "الرقم ما عليه واتساب"; }
      else { await client.sendMessage(id._serialized, body); status = "sent"; job.sent++; }
    } catch (e) { status = "failed"; job.failed++; info = e.message; }
    job.log.push({ i: i + 1, num, name, status, info, time: new Date().toLocaleTimeString() });
    console.log(`${i + 1}/${list.length} +${num} ${status} ${info}`);
    if (i < list.length - 1 && !stopFlag) await sleep(rand(lo, hi) * 1000);
  }
  job.running = false;
  job.stopped = stopFlag;
});

app.post("/api/stop", (req, res) => { stopFlag = true; res.json({ ok: true }); });

app.post("/api/logout", async (req, res) => {
  try { await client.logout(); } catch {}
  res.json({ ok: true });
  retry(1000);
});

module.exports = (port = process.env.PORT || 3000) => new Promise((resolve) => {
  const srv = app.listen(port, "127.0.0.1", () => { console.log("http://localhost:" + srv.address().port); resolve(srv.address().port); });
});
module.exports.shutdown = () => (client ? client.destroy().catch(() => {}) : Promise.resolve());
if (require.main === module) module.exports();

const express = require("express");
const QRCode = require("qrcode");
const { Client, LocalAuth } = require("whatsapp-web.js");

const fs = require("fs");
const path = require("path");

// find an installed Chromium-based browser (Edge ships with Windows)
function findBrowser() {
  const env = process.env, cands = [];
  if (process.platform === "win32") {
    for (const base of [env["PROGRAMFILES(X86)"], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean)) {
      cands.push(path.join(base, "Google/Chrome/Application/chrome.exe"),
                 path.join(base, "Microsoft/Edge/Application/msedge.exe"),
                 path.join(base, "BraveSoftware/Brave-Browser/Application/brave.exe"));
    }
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
  return cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.static(__dirname + "/public"));
app.get("/vendor/xlsx.full.min.js", (req, res) => res.sendFile(require.resolve("xlsx/dist/xlsx.full.min.js")));

// ---------- WhatsApp client ----------
let waState = "starting"; // starting | qr | ready | disconnected | nobrowser
let qrDataUrl = null;

const browserPath = process.env.CHROME_PATH || findBrowser();
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: process.env.WA_DATA_DIR || path.join(__dirname, ".wwebjs_auth") }), // keeps you logged in
  puppeteer: { headless: true, executablePath: browserPath, args: ["--no-sandbox"] },
});
client.on("qr", async (qr) => { waState = "qr"; qrDataUrl = await QRCode.toDataURL(qr); console.log("امسح الباركود من الصفحة"); });
client.on("ready", () => { waState = "ready"; qrDataUrl = null; console.log("واتساب جاهز ✔"); });
client.on("disconnected", () => { waState = "disconnected"; console.log("انفصل واتساب"); });
function startClient() {
  if (!browserPath) { waState = "nobrowser"; console.log("ما لقيت Chrome أو Edge"); return; }
  client.initialize().catch((e) => {
    waState = "disconnected"; console.error(e.message);
    setTimeout(() => client.destroy().catch(() => {}).finally(startClient), 15000); // retry (e.g. no internet)
  });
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

app.get("/api/status", (req, res) => res.json({ waState, qr: qrDataUrl, job }));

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
  waState = "disconnected";
  res.json({ ok: true });
  setTimeout(startClient, 1000);
});

module.exports = (port = process.env.PORT || 3000) => new Promise((resolve) => {
  const srv = app.listen(port, "127.0.0.1", () => { console.log("http://localhost:" + srv.address().port); resolve(srv.address().port); });
});
module.exports.shutdown = () => client.destroy().catch(() => {});
if (require.main === module) module.exports();

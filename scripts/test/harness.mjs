// Shared by the smoke suite and the journey runner: serve dist/, drive headless Chrome over the DevTools protocol.

import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { zipSync, unzipSync } from "fflate";
import gifenc from "gifenc";
const { GIFEncoder, quantize, applyPalette } = gifenc;

const root = new URL("../..", import.meta.url).pathname;
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const tmp = mkdtempSync(join(tmpdir(), "goodbye-smoke-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const procs = [];

/* ---------- results ---------- */
const results = [];
// Pages a check opens are closed when it ends, pass or fail. A failed check used to leave its page open with its engine
// still running, and every check after it timed out competing for the CPU and GPU (2026-12-01: 6 such pages took 3
// photos from 3.5 s to over 120 s). Contexts are not disposed: that broke the CPU engine in the next context.
let opened = null;
async function closeOpened() {
  const o = opened; opened = null;
  for (const x of (o || []).reverse()) try { await x.dispose(); } catch {}
}
async function check(name, fn, needs = []) {
  const failed = needs.find((n) => results.find((r) => r.name === n && r.status !== "PASS"));
  if (failed) { report(name, "FAIL", 0, `skipped: "${failed}" did not pass`); return false; }
  if (process.env.ONLY && !process.env.ONLY.split(",").some((o) => name.includes(o))) return false; // ONLY=<part of a name>[,<another>] runs just those checks ("basics" first when a check needs the GPU engine)
  const s = Date.now();
  opened = [];
  try {
    const note = await fn();
    if (note && typeof note === "object" && note.skip) { report(name, "SKIP", Date.now() - s, note.skip); return false; }
    report(name, "PASS", Date.now() - s, note || "");
    return true;
  } catch (e) {
    report(name, "FAIL", Date.now() - s, e?.message || String(e));
    return false;
  } finally { await closeOpened(); }
}
function report(name, status, ms, note) {
  results.push({ name, status });
  console.log(`${status.padEnd(4)}  ${name}${ms ? ` (${(ms / 1000).toFixed(1)} s)` : ""}${note ? `  ${note}` : ""}`);
}
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };

/* ---------- fixtures ---------- */
// A tiny PNG encoder (RGB, no filter), enough for test photos inside a ZIP.
function pngBytes(w, h, px) {
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length); b.write(type, 4); data.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length); return b; };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
// A subject the model keeps: a red body with a skin-coloured head on a soft grey-blue gradient.
const figure = (w, h, dx = 0) => (x, y) => {
  const cx = w / 2 + dx, inBody = ((x - cx) / (w * 0.28)) ** 2 + ((y - h * 0.62) / (h * 0.3)) ** 2 < 1, inHead = (x - cx) ** 2 + (y - h * 0.24) ** 2 < (w * 0.15) ** 2;
  if (inHead) return [240, 200, 160];
  if (inBody) return [192, 48, 42];
  const t = (x + y) / (w + h); return [216 - 80 * t, 232 - 70 * t, 240 - 70 * t];
};
function gifBytes() {
  const W = 240, H = 240, enc = GIFEncoder();
  for (let f = 0; f < 3; f++) {
    const rgba = new Uint8ClampedArray(W * H * 4), px = figure(W, H, (f - 1) * 30);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [r, g, b] = px(x, y); rgba.set([r, g, b, 255], (y * W + x) * 4); }
    const pal = quantize(rgba, 64); enc.writeFrame(applyPalette(rgba, pal), W, H, { palette: pal, delay: 150 });
  }
  enc.finish(); return Buffer.from(enc.bytes());
}
const fx = join(tmp, "fixtures"); mkdirSync(fx);
writeFileSync(join(fx, "wave.gif"), gifBytes());
writeFileSync(join(fx, "pair.zip"), zipSync({ "b-second.png": pngBytes(320, 400, figure(320, 400)), "a-first.png": pngBytes(320, 400, figure(320, 400, 20)), "__MACOSX/._a-first.png": new Uint8Array(10) }));

// What a downloaded file is.
const magic = (b) => b.subarray(0, 4).toString("hex");
const kind = (b) => (magic(b) === "89504e47" ? "png" : magic(b).startsWith("ffd8ff") ? "jpg" : magic(b) === "504b0304" ? "zip" : b.subarray(0, 3).toString() === "GIF" ? "gif" : magic(b) === "52494646" && b.subarray(8, 12).toString() === "WEBP" ? "webp" : "?" + magic(b));
const gifFrames = (b) => { let n = 0; for (let i = 0; i < b.length - 3; i++) if (b[i] === 0x21 && b[i + 1] === 0xf9 && b[i + 2] === 4) n++; return n; }; // graphic control extensions

/* ---------- server and Chrome ---------- */
const freePort = () => new Promise((ok) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: root, stdio: opts.stdio || "ignore", env: { ...process.env, ...opts.env } });
  procs.push(p); return p;
}
// Chrome keeps writing its profile for a moment after the kill; deleting at once left a folder behind every run.
function cleanup() {
  for (const p of procs) try { p.kill("SIGKILL"); } catch {}
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
process.on("SIGINT", () => { cleanup(); process.exit(130); });

let browser; // { send, on }
async function startChrome() {
  const port = await freePort();
  run(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${join(tmp, "chrome")}`, "--no-first-run", "--no-default-browser-check",
    "--hide-scrollbars", "--mute-audio", "--enable-unsafe-webgpu", "--enable-features=Vulkan,WebGPU", "--use-angle=metal", "about:blank"]);
  let ver;
  for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(100); } }
  assert(ver, `Chrome did not start (${CHROME}); set CHROME=`);
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.addEventListener("open", ok, { once: true }); ws.addEventListener("error", no, { once: true }); });
  let id = 0; const pending = new Map(), listeners = new Set();
  ws.addEventListener("message", (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.no(new Error(`${p.method}: ${d.error.message}`)) : p.ok(d.result); }
    else for (const l of listeners) l(d);
  });
  let gone = null; // Chrome died or the socket closed: every call fails at once instead of waiting forever
  ws.addEventListener("close", () => { gone = new Error("Chrome closed the DevTools connection"); for (const p of pending.values()) p.no(gone); pending.clear(); });
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    if (gone) return no(gone);
    const i = ++id; pending.set(i, { ok, no, method }); ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  browser = { send, on: (f) => (listeners.add(f), () => listeners.delete(f)), ws };
}

// A fresh browser context (its own storage, like a new visitor) with downloads going to a folder of its own.
async function context() {
  const { browserContextId } = await browser.send("Target.createBrowserContext", { disposeOnDetach: true });
  const dir = join(tmp, "dl-" + browserContextId.slice(0, 8)); mkdirSync(dir);
  await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true, browserContextId });
  return { id: browserContextId, dir };
}

// Installed before any page script on every load: layout shifts and CSP violations.
const OBSERVE = `
  window.__ls = []; window.__csp = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__ls.push(+e.value.toFixed(5)); }).observe({ type: "layout-shift", buffered: true }); } catch {}
  addEventListener("securitypolicyviolation", (e) => window.__csp.push(e.violatedDirective + " " + e.blockedURI));
`;

async function page(ctx, { w = 1280, h = 800, dark = false, mobile = false, lang = "" } = {}) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId: ctx.id });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => browser.send(m, p, sessionId);
  const errors = [], votes = [];
  const off = browser.on((d) => {
    if (d.sessionId !== sessionId) return;
    if (d.method === "Network.requestWillBeSent" && /\/api\/rate$/.test(d.params.request.url)) try { votes.push(JSON.parse(d.params.request.postData)); } catch {}
    if (d.method === "Network.requestWillBeSent" && /\/api\/crash$/.test(d.params.request.url)) errors.push("crash report: " + (d.params.request.postData || "").slice(0, 200));
    if (d.method === "Runtime.exceptionThrown") errors.push("exception: " + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text).split("\n")[0]);
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push("console.error: " + d.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200));
    if (d.method === "Log.entryAdded" && d.params.entry.level === "error") errors.push("log: " + d.params.entry.text.slice(0, 200) + (d.params.entry.url ? " " + d.params.entry.url : ""));
  });
  await s("Page.enable"); await s("Runtime.enable"); await s("Log.enable"); await s("Network.enable");
  await s("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVE });
  if (lang) { // the browser's language list (navigator.languages and Accept-Language), as a browser set to that language sends it
    const { result } = await s("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true });
    await s("Network.setUserAgentOverride", { userAgent: result.value, acceptLanguage: lang });
  }
  await s("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 3 : 1, mobile });
  await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
  const p = {
    s, errors, votes, targetId,
    async go(url) { await s("Page.navigate", { url }); await p.until("document.readyState === 'complete'", 20000); },
    async reload() { await s("Page.reload", {}); await sleep(200); await p.until("document.readyState === 'complete'", 20000); },
    async ev(expr) {
      const r = await s("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("in page: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text).split("\n")[0]);
      return r.result.value;
    },
    async until(expr, ms = 30000, what = expr) {
      const end = Date.now() + ms;
      for (;;) {
        let v; try { v = await p.ev(expr); } catch {}
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
        await sleep(100);
      }
    },
    async files(paths) {
      const { root: doc } = await s("DOM.getDocument", {});
      const { nodeId } = await s("DOM.querySelector", { nodeId: doc.nodeId, selector: "#file" });
      await s("DOM.setFileInputFiles", { nodeId, files: paths });
    },
    closed: false,
    close: () => { if (p.closed) return; p.closed = true; off(); return browser.send("Target.closeTarget", { targetId }); },
  };
  opened?.push({ dispose: () => p.close() });
  return p;
}

// Runs fn (which clicks something) and returns the file it downloads.
async function download(ctx, fn, ms = 30000) {
  let guid, name, done, failed;
  const off = browser.on((d) => {
    if (d.method === "Browser.downloadWillBegin" && !guid) { guid = d.params.guid; name = d.params.suggestedFilename; }
    if (d.method === "Browser.downloadProgress" && d.params.guid === guid) { if (d.params.state === "completed") done = true; if (d.params.state === "canceled") failed = true; }
  });
  try {
    await fn();
    const end = Date.now() + ms;
    while (!done && !failed && Date.now() < end) await sleep(50);
    assert(done, failed ? "download canceled" : guid ? "download did not finish" : "no download started");
    const bytes = readFileSync(join(ctx.dir, guid));
    return { name, bytes, kind: kind(bytes) };
  } finally { off(); }
}

// Adds n JPEG photos made in the page (a figure on a gradient), through the real file input's change event.
const addPhotos = (p, names) => p.ev(`(async () => {
  const dt = new DataTransfer();
  for (const [k, name] of ${JSON.stringify(names)}.entries()) {
    const c = document.createElement("canvas"); c.width = 900 + k * 40; c.height = 1200; const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, 900, 1200); g.addColorStop(0, "#d8e8f0"); g.addColorStop(1, "#8aa"); x.fillStyle = g; x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = ["#c0302a", "#2050c0", "#20a040", "#e0b020"][k % 4]; x.beginPath(); x.ellipse(450, 650, 260, 380, 0, 0, 7); x.fill();
    x.fillStyle = "#f0c8a0"; x.beginPath(); x.arc(450, 260, 150, 0, 7); x.fill();
    const b = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9)); dt.items.add(new File([b], name + ".jpg", { type: "image/jpeg" }));
  }
  const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
})()`);
const CARDS = `[...document.querySelectorAll("#grid > .card:not(.gone)")]`; // a removed photo's cell, held for Undo, isn't a photo
// Which engine made a card's cut-out: 👍 sends it to /api/rate (local; serve.mjs doesn't pass it on).
async function engineOf(p, sel = "#grid > .card") {
  const n = p.votes.length;
  await click(p, `${sel} .rate`);
  for (let i = 0; i < 100 && p.votes.length === n; i++) await sleep(50);
  assert(p.votes.length > n, "👍 sent no vote");
  return p.votes.at(-1).engine;
}
// All n cards finished (Download on); a failed card ends the wait at once.
const allDone = (p, n, ms = 60000) => p.until(`(() => { const c = ${CARDS};
  if (c.some((x) => x.classList.contains("failed"))) throw new Error("failed card");
  return c.length === ${n} && c.every((x) => !x.querySelector(".dl").disabled && !x.classList.contains("working") && !x.classList.contains("queued"));
})()`, ms, `${n} finished card(s)`).catch(async (e) => {
  const failed = await p.ev(`${CARDS}.filter((x) => x.classList.contains("failed")).map((x) => x.innerText.replace(/\\s+/g, " ")).join(" | ")`).catch(() => "");
  throw new Error(failed ? `a card failed: ${failed}` : e.message);
});
const names = (p) => p.ev(`${CARDS}.map((c) => c.getAttribute("aria-label"))`);
// Everything the page wrote to IndexedDB: states in grid order.
// Never opens a database the app hasn't made (that would create an empty one the app can't upgrade).
const KEPT = `indexedDB.databases().then((l) => l.some((d) => d.name === "goodbye-bg")).then((has) => !has ? [] : new Promise((ok) => { const r = indexedDB.open("goodbye-bg"); r.onerror = () => ok([]);
  r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains("state")) return ok([]);
    const q = db.transaction("state").objectStore("state").getAll(); q.onsuccess = () => { db.close(); ok(q.result.map((s) => ({ name: s.name, bg: s.bg, out: s.out || null, mask: !!s.mask, anim: s.anim }))); }; q.onerror = () => ok([]); }; }))`;
const kept = (p) => p.ev(KEPT);
const noErrors = (p, allow = []) => {
  const bad = p.errors.filter((e) => !allow.some((a) => a.test(e)));
  assert(!bad.length, `${bad.length} error(s): ${bad.slice(0, 3).join(" | ")}`);
};
const cspClean = async (p) => { const v = await p.ev("window.__csp"); assert(!v?.length, "CSP violations: " + v.join(", ")); };
const click = (p, sel) => p.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("no ${sel.replace(/"/g, "'")}"); el.click(); return true; })()`);

// What must hold at any window size: the page doesn't spill out of the window, cells don't overlap or leave it,
// nothing sits on a card (the Undo pill, the bubble, the footer, the buttons), a bar keeps its controls inside, and
// the cards of a row are the same height. Returns the problems found.
const LAYOUT = `(() => {
  const bad = [], vw = innerWidth, vh = innerHeight, de = document.documentElement, g = document.getElementById("grid"), scroll = g.classList.contains("scroll");
  const R = (e) => e.getBoundingClientRect(), f = (r) => [r.left, r.top, r.right, r.bottom].map((v) => Math.round(v)).join(",");
  const vis = (e) => { if (!e || !e.getClientRects().length) return false; const s = getComputedStyle(e); return s.visibility !== "hidden" && +s.opacity > 0.05; };
  const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5;
  if (de.scrollWidth > vw + 1) bad.push("page wider than the window (" + de.scrollWidth + " > " + vw + ")");
  if (de.scrollHeight > vh + 1) bad.push("page taller than the window (" + de.scrollHeight + " > " + vh + ")");
  const fixed = {};
  for (const [k, sel] of Object.entries({ wordmark: ".mark", choose: "#pick", paste: "#paste", "Download all": "#all", footer: ".foot", bubble: "#tell" })) {
    const e = document.querySelector(sel); if (!vis(e)) continue;
    const r = (fixed[k] = R(e));
    if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) bad.push(k + " outside the window (" + f(r) + ")");
  }
  for (const [a, b] of [["wordmark", "choose"], ["wordmark", "paste"], ["wordmark", "Download all"], ["choose", "paste"], ["paste", "Download all"], ["footer", "Download all"]])
    if (fixed[a] && fixed[b] && hit(fixed[a], fixed[b])) bad.push(a + " overlaps " + b);
  const cells = [...g.children].filter((e) => e.matches(".card, .adcard")), cr = cells.map(R);
  const tall = new Set(cr.map((r) => Math.round(r.height)));
  if (tall.size > 1) bad.push("cards of different heights (" + [...tall].join(", ") + ")");
  cells.forEach((e, i) => {
    const r = cr[i];
    if (r.left < -1 || r.right > vw + 1) bad.push("card " + i + " off the side (" + f(r) + ")");
    if (!scroll && (r.top < -1 || r.bottom > vh + 1)) bad.push("card " + i + " outside the window (" + f(r) + ")");
    for (let j = i + 1; j < cells.length; j++) if (hit(r, cr[j])) bad.push("cards " + i + " and " + j + " overlap");
    for (const k of Object.keys(fixed)) if (k !== "Download all" && !(scroll && k === "footer") && hit(r, fixed[k])) bad.push(k + " over card " + i);
    if (!scroll && fixed["Download all"] && document.getElementById("tools").parentNode === g && hit(r, fixed["Download all"])) bad.push("Download all over card " + i);
    const bar = e.querySelector(".bar"); if (!bar || !e.matches(".card")) return;
    const br = R(bar);
    if (br.bottom > r.bottom + 1) bad.push("card " + i + ": bar cut off");
    for (const k of [...bar.children].filter(vis)) { const kr = R(k); if (kr.left < br.left - 1 || kr.right > br.right + 1 || kr.top < br.top - 1 || kr.bottom > br.bottom + 1) bad.push("card " + i + ": " + k.className + " sticks out of the bar"); }
  });
  return [...new Set(bad)];
})()`;
// Waits for the layout to settle (a resize is laid out over a few frames, cards glide), then fails with what is wrong.
const laidOut = async (p, what) => {
  let bad = [];
  for (let i = 0; i < 30; i++) { await sleep(150); bad = await p.ev(LAYOUT); if (!bad.length && i >= 3) return; }
  throw new Error(`${what}: ${bad.slice(0, 4).join("; ")}`);
};

export { root, CHROME, tmp, sleep, t0, procs, results, check, report, assert, pngBytes, figure, gifBytes, fx, magic, kind, gifFrames, freePort, run, cleanup, browser, startChrome, context, OBSERVE, page, download, addPhotos, CARDS, engineOf, allDone, names, KEPT, kept, noErrors, cspClean, click, LAYOUT, laidOut };

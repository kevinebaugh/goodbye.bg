// Smoke tests: build, serve dist/ with scripts/serve.mjs, drive headless Chrome over the DevTools protocol.
// No test framework, no puppeteer: Node's own fetch and WebSocket talk to Chrome.
//
//   npm run test                 build, then run everything (about a minute and a half on an M-series Mac)
//   node scripts/test/smoke.mjs --no-build      reuse dist/
//   CHROME=/path/to/chrome npm run test         another Chrome
//
// Each check prints PASS, FAIL or SKIP; the exit code is 1 when any check fails.
// Note: scripts/serve.mjs passes /api/count through to the live site, so each cut-out here adds one to the
// public count (Kevin: tests count). Nothing else reaches production; ad cards are never clicked.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { zipSync, unzipSync } from "fflate";
import { root, CHROME, tmp, sleep, t0, procs, results, check, report, assert, pngBytes, figure, gifBytes, fx, magic, kind, gifFrames, freePort, run, cleanup, browser, startChrome, context, OBSERVE, page, download, addPhotos, CARDS, engineOf, allDone, names, KEPT, kept, noErrors, cspClean, click, LAYOUT, laidOut } from "./harness.mjs";

/* ---------- the checks ---------- */
const TRANSLATED = ["de", "es", "fr", "pt-br", "id"].flatMap((l) => [`/${l}/remove-bg-alternative/`, `/${l}/how-to-remove-background/`, `/${l}/bulk-background-remover/`, `/${l}/remove-background-from-gif/`]);
// Text pages in English only (so far): no hreflang, same rules otherwise.
const ENGLISH_ONLY = ["/background-removal-in-the-browser/"];
let base, engine;
try {
  if (!process.argv.includes("--no-build")) {
    const b = run(process.execPath, ["scripts/build.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
    const code = await new Promise((ok) => b.on("exit", ok));
    if (code) { console.log("FAIL  build"); process.exit(1); }
  }
  const port = await freePort();
  run(process.execPath, ["scripts/serve.mjs"], { env: { PORT: String(port) } });
  base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + "/version.txt"); break; } catch { await sleep(100); } }
  await startChrome();

  await check("build: placeholders filled in", () => {
    const app = readFileSync(join(root, "dist/app.js"), "utf8"), eng = readFileSync(join(root, "dist/engine.js"), "utf8");
    for (const [f, s, ph] of [["app.js", app, '"%PARTNERS%"'], ["app.js", app, "%BUILD%"], ["app.js", app, "%ENGINE%"], ["engine.js", eng, "%ORT%"], ["engine.js", eng, "%BIREFNET%"], ["engine.js", eng, "%BIREFNET640%"]]) assert(!s.includes(ph), `${ph} left in dist/${f}`);
    assert(!readFileSync(join(root, "dist/early.js"), "utf8").includes("%I18N%"), "/*%I18N%*/ left in dist/early.js");
    for (const f of readdirSync(join(root, "dist"), { recursive: true }).filter((f) => /\.(html|xml|txt)$/.test(f) && !f.startsWith("m/") && !f.startsWith("rt/"))) {
      const t = readFileSync(join(root, "dist", f), "utf8");
      for (const ph of ["%SITE%", "%HREFLANG%"]) assert(!t.includes(ph), `${ph} left in dist/${f}`);
    }
  });

  // Every English string the page can show has a translation in each language, and no translation is left over
  // after its English changed (src/i18n.js is keyed by the English text; a missing key shows English).
  await check("i18n: every string translated, none stale", async () => {
    const { LANGS } = await import(join(root, "src/i18n.js"));
    const app = readFileSync(join(root, "src/app.js"), "utf8"), idx = readFileSync(join(root, "src/index.html"), "utf8");
    const { PARTNERS } = await import(join(root, "lib/partners.mjs"));
    const said = (f) => [...readFileSync(join(root, f), "utf8").matchAll(/(?:fail\(\d+, |new Error\()"([^"]+)"/g)].map((m) => m[1]);
    const used = new Set([
      ...[...app.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)+)"/g)].map((m) => m[1]),
      // t(a ? "one" : "other"): both, from lines that call t()
      ...app.split("\n").filter((l) => /\bt\(/.test(l)).flatMap((l) => [...l.matchAll(/\bt\((?:[^"\n]|"[^"\n]*")*?\? "((?:[^"\\]|\\.)+)" : "((?:[^"\\]|\\.)+)"/g)]).flatMap((m) => [m[1], m[2]]),
      ...[...idx.matchAll(/<[^>]*\sdata-t(?:="html")?(?=[\s>])[^>]*>([^<]*(?:<br>[^<]*)?)</g)].map((m) => m[1].trim()).filter(Boolean),
      ...[...idx.matchAll(/title="([^"]+)" data-t-title/g)].map((m) => m[1]),
      idx.match(/<title>([^<]+)<\/title>/)[1],
      ...PARTNERS.flatMap((p) => [p, ...(p.variants || [])]).flatMap((x) => [x.line, x.cta, ...(x.ctas || [])]).filter(Boolean),
      "Ad", "Sponsored",
      ...said("functions/api/fetch.js").filter((m) => !/endpoint|too large/.test(m)), ...said("src/formats.js").filter((m) => m !== "RAW"),
      "The other site answered {status}.",
    ]);
    const problems = [];
    for (const [code, l] of Object.entries(LANGS)) {
      const missing = [...used].filter((k) => !(k in l.t)), stale = Object.keys(l.t).filter((k) => !used.has(k));
      if (missing.length) problems.push(`${code} lacks ${missing.slice(0, 4).map((k) => JSON.stringify(k)).join(", ")}${missing.length > 4 ? ` and ${missing.length - 4} more` : ""}`);
      if (stale.length) problems.push(`${code} has unused ${stale.slice(0, 4).map((k) => JSON.stringify(k)).join(", ")}`);
      for (const [k, v] of Object.entries(l.t)) { const slots = (x) => (x.match(/\{\w+\}/g) || []).sort().join(); if (slots(k) !== slots(v)) problems.push(`${code}: slots differ in ${JSON.stringify(k)}`); }
    }
    assert(!problems.length, problems.join(" | "));
    return `${used.size} strings, ${Object.keys(LANGS).join(", ")}`;
  });

  await check("basics: headers (CSP, COOP/COEP)", async () => {
    const r = await fetch(base + "/");
    const csp = r.headers.get("content-security-policy") || "";
    assert(/connect-src 'self'(;|$)/.test(csp) && /default-src 'self'/.test(csp) && /script-src 'self' 'wasm-unsafe-eval'(;|$)/.test(csp), "CSP missing or widened: " + csp);
    assert(r.headers.get("cross-origin-embedder-policy") === "require-corp" && r.headers.get("cross-origin-opener-policy") === "same-origin", "COOP/COEP missing");
  });

  // One fresh visitor for the main run: photo -> background -> batch -> zip -> reload -> remove/undo.
  const ctx = await context();
  const p = await page(ctx);

  await check("basics: empty page loads clean", async () => {
    await p.go(base + "/");
    await p.until(`document.getElementById("pick") && getComputedStyle(document.getElementById("hero")).display !== "none"`, 10000, "the empty page");
    assert(await p.ev("crossOriginIsolated"), "not cross-origin isolated (threads need it)");
    assert(await p.ev(`document.querySelectorAll("#grid > .card").length === 0`), "cards on an empty page");
    await sleep(800);
    noErrors(p); await cspClean(p);
    const cls = (await p.ev("window.__ls")).reduce((a, b) => a + b, 0);
    assert(cls < 0.001, `layout shift on load: ${cls.toFixed(4)}`);
  });

  // GPU if this headless Chrome has WebGPU with shader-f16 (the app's own test), else the CPU engine for everything.
  const gpu = await p.ev(`(async () => { try { const a = await navigator.gpu?.requestAdapter(); return !!a && a.features.has("shader-f16"); } catch { return false; } })()`).catch(() => false);
  engine = gpu ? "gpu" : "cpu";
  console.log(`      (engine for the main run: ${engine}${gpu ? "" : ", no WebGPU in this headless Chrome"})`);
  const app = (q = "") => `${base}/?engine=${engine}&adtest=1&adpartner=zazzle&confetti=0${q}`;

  await check(`one photo (${engine}): result and PNG download`, async () => {
    await p.go(app());
    await addPhotos(p, ["one"]);
    await allDone(p, 1, 90000);
    await p.until(`document.querySelector("#grid > .card img")?.complete && document.querySelector("#grid > .card img").naturalWidth > 0 || document.querySelector("#grid > .card canvas")?.width > 0`, 10000, "the cut-out drawn");
    const f = await download(ctx, () => click(p, "#grid > .card .dl"));
    assert(f.kind === "png", `got ${f.kind}`); assert(f.name === "one-goodbye-bg.png", "file name " + f.name);
    // The cut-out has see-through pixels: PNG colour type 6 (RGBA).
    assert(f.bytes[25] === 6, "PNG has no alpha channel");
    const e = await engineOf(p), want = engine === "gpu" ? /^gpu/ : /^cpu(-birefnet640)?$/;
    assert(want.test(e), `ran on ${e}`);
    return `${f.name}, ${(f.bytes.length / 1024).toFixed(0)} KB, engine ${e}`;
  });

  await check("ads: one card beside one photo (?adtest=1)", async () => {
    await p.until(`document.querySelectorAll("#grid > .adcard").length === 1`, 15000, "1 ad card next to 1 photo");
    await p.until(`[...document.querySelectorAll("#grid > .adcard")].every((a) => !a.classList.contains("loading") && a.getBoundingClientRect().width > 50)`, 15000, "ad cards drawn");
    const labels = await p.ev(`[...document.querySelectorAll("#grid > .adcard")].map((a) => a.getAttribute("aria-label").split(":")[0])`);
    assert(labels.every((l) => /^(Ad|Sponsored)$/.test(l)), "ad label: " + labels.join(", "));
    await sleep(1000); // a failed product drawing reports itself (ad-failed, mug-failed, 3d-failed)
    noErrors(p);
  }, [`one photo (${engine}): result and PNG download`]);

  // Ad cards that don't send the cut-out (?zazzlecap=0, Printful, Printify) save it as the see-through PNG.
  await check("ads: a click saves the see-through PNG", async () => {
    const c7 = await context(), a = await page(c7);
    try {
      await a.go(app("&zazzlecap=0"));
      await addPhotos(a, ["adsave"]);
      await allDone(a, 1, 90000);
      await a.until(`document.querySelectorAll("#grid > .adcard.artcard:not(.loading)").length > 0`, 20000, "an ad card with the cut-out");
      await a.ev(`(document.addEventListener("click", (e) => { if (e.target.closest(".adcard")) e.preventDefault(); }), true)`); // the partner's tab stays shut
      const f = await download(c7, () => click(a, "#grid > .adcard.artcard"));
      assert(f.kind === "png" && f.name === "adsave-goodbye-bg.png", `${f.kind} ${f.name}`);
      assert(f.bytes[25] === 6, "PNG has no alpha channel");
      return f.name;
    } finally { await a.close(); }
  }, [`one photo (${engine}): result and PNG download`]);

  // Ads among a batch (Kevin, 2026-11-22): one after every 6th photo, never in the first row, its cell kept from the
  // start so no photo moves when it arrives.
  await check("ads: one after the 6th photo of 8, never in the first row", async () => {
    const c8 = await context(), b = await page(c8);
    try {
      await b.go(app());
      await addPhotos(b, ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"]);
      const at = () => b.ev(`[...document.getElementById("grid").children].filter((e) => e.matches(".card, .adcard, .spare")).map((e) => e.matches(".card") ? "P" : "A").join("")`);
      const pos = () => b.ev(`${CARDS}.map((c) => { const r = c.getBoundingClientRect(); return Math.round(r.x) + "," + Math.round(r.y); }).join(" ")`);
      await sleep(700); // after the cards' pop-in (0.35 s), before the first cut-out
      const before = await pos(), slots = await at();
      await allDone(b, 8, 240000);
      await b.until(`document.querySelectorAll("#grid > .adcard:not(.loading)").length === 1`, 15000, "1 ad card");
      const after = await pos(), cells = await at();
      const cols = +(await b.ev(`getComputedStyle(document.getElementById("main")).getPropertyValue("--cols")`));
      const i = cells.indexOf("A");
      assert(cells.replace("A", "").length === 8 && cells.split("A").length === 2, "cells " + cells);
      assert(i >= Math.min(6, 8) && (cells.length <= cols || i >= cols), `ad at ${i} of ${cells} with ${cols} columns`);
      assert(slots === cells, `kept cells ${slots}, then ${cells}`);
      assert(before === after, `photos moved when the ad came in: ${before} -> ${after}`);
      noErrors(b);
      return `${cells}, ${cols} columns`;
    } finally { await b.close(); }
  });

  // An ad blocker hiding the cards (goodbye.bg##.adcard): no ads then, and no empty cell kept for one (Kevin,
  // 2026-11-30: one photo sat off centre beside an empty cell).
  await check("ads: a blocker hides them, no empty cell is kept", async () => {
    const cb = await context(), b = await page(cb);
    try {
      await b.go(app());
      await b.ev(`(() => { const s = [...document.styleSheets].find((x) => { try { return x.cssRules.length; } catch { return false; } }); s.insertRule(".adcard { display: none !important; }", s.cssRules.length); return true; })()`);
      await addPhotos(b, ["blocked"]);
      await allDone(b, 1, 90000);
      await sleep(2500); // past ADS_PAUSE
      const cells = await b.ev(`[...document.getElementById("grid").children].filter((e) => e.matches(".adcard, .spare")).length`);
      assert(cells === 0, `${cells} ad cells kept`);
      const off = await b.ev(`(() => { const r = document.querySelector("#grid > .card").getBoundingClientRect(); return Math.round(r.left + r.width / 2 - innerWidth / 2); })()`);
      assert(Math.abs(off) <= 2, `the photo is ${off} px off centre`);
    } finally { await b.close(); }
  });

  // Every 4 s an ad card changes product on a new element (swapProduct). In a centred last row it must keep the row's
  // shift, or it lands on the photo beside it (Kevin's iPhone, 2026-11-30: 4 photos, 3 columns).
  await check("ads: a product change keeps the centred last row", async () => {
    const c9 = await context(), b = await page(c9, { w: 440, h: 956 });
    try {
      await b.go(app());
      await addPhotos(b, ["r1", "r2", "r3", "r4"]);
      await allDone(b, 4, 180000);
      await b.until(`document.querySelectorAll("#grid > .adcard:not(.loading)").length === 1`, 15000, "1 ad card");
      const row = () => b.ev(`[...document.querySelectorAll("#grid > .card, #grid > .adcard")].map((e) => e.style.translate)`);
      const first = await row();
      assert(first.at(-1), "the ad's last row isn't centred (the check needs it to be): " + JSON.stringify(first));
      await b.ev(`window.__ad = document.querySelector("#grid > .adcard"), window.__swaps = 0, new MutationObserver((m) => { for (const r of m) for (const n of r.addedNodes) if (n.matches?.(".adcard") && n !== window.__ad) window.__swaps++; }).observe(document.getElementById("grid"), { childList: true })`);
      await b.until(`window.__swaps > 0`, 12000, "the ad card changed product");
      const tr = await row();
      assert(JSON.stringify(tr) === JSON.stringify(first), `ad left the centred row: ${JSON.stringify(first)} -> ${JSON.stringify(tr)}`);
      noErrors(b);
      return `shift ${tr.at(-1)}`;
    } finally { await b.close(); }
  });

  await check("batch: 3 photos and Download all (zip names)", async () => {
    await addPhotos(p, ["two", "three"]);
    await allDone(p, 3, 120000);
    const order = await names(p);
    assert(order.length === 3, "cards: " + order.join(", "));
    await p.until(`!document.getElementById("tools").hidden`, 5000, "Download all shown");
    const f = await download(ctx, () => click(p, "#all"), 60000);
    assert(f.kind === "zip", `got ${f.kind}`);
    const entries = Object.keys(unzipSync(new Uint8Array(f.bytes))).sort();
    const want = ["one-goodbye-bg.png", "three-goodbye-bg.png", "two-goodbye-bg.png"];
    assert(JSON.stringify(entries) === JSON.stringify(want), "zip holds " + entries.join(", "));
    assert(f.name === "goodbye-bg-3-images.zip", "zip name " + f.name);
    await p.until(`document.querySelectorAll("#grid > .adcard").length === 1`, 10000, "1 ad card next to 3 photos");
    return `${f.name}: ${entries.join(", ")}`;
  }, [`one photo (${engine}): result and PNG download`]);

  await check("reload: kept photos come back, CLS 0", async () => {
    await p.until(`(${KEPT}).then((k) => k.length === 3 && k.every((s) => s.mask))`, 15000, "3 photos kept in IndexedDB").catch(async (e) => {
      throw new Error(e.message + ": " + JSON.stringify(await kept(p)));
    });
    const before = await names(p);
    p.errors.length = 0;
    await p.reload();
    await allDone(p, 3, 15000);
    await sleep(1500); // the ads and the footer settle
    const after = await names(p);
    assert(JSON.stringify(after) === JSON.stringify(before), `order ${before} -> ${after}`);
    const ls = await p.ev("window.__ls"), cls = ls.reduce((a, b) => a + b, 0);
    assert(cls < 0.001, `CLS ${cls.toFixed(4)} (${ls.join(", ")})`);
    noErrors(p); await cspClean(p);
    return `CLS ${cls.toFixed(4)}`;
  }, ["batch: 3 photos and Download all (zip names)"]);

  await check("removal: Remove, Undo puts it back in place", async () => {
    const before = await names(p);
    // Undo sits in the removed photo's own cell, and no other card moves meanwhile.
    const pos = () => p.ev(`${CARDS}.map((c) => { const r = c.getBoundingClientRect(); return Math.round(r.x) + "," + Math.round(r.y); }).join(" ")`);
    const was = await pos();
    await click(p, "#grid > .card:nth-of-type(2) .x");
    await p.until(`document.querySelectorAll("#grid > .card:not(.gone)").length === 2 && document.querySelector("#grid > .card.gone .undo")`, 3000, "photo gone, Undo in its cell");
    const kept = was.split(" "); kept.splice(1, 1);
    assert(await pos() === kept.join(" "), `cards moved while Undo was up: ${was} -> ${await pos()}`);
    await click(p, "#grid > .card.gone .undo button");
    await p.until(`document.querySelectorAll("#grid > .card:not(.gone)").length === 3 && !document.querySelector("#grid .undo")`, 3000, "photo back, Undo gone");
    const after = await names(p);
    assert(JSON.stringify(after) === JSON.stringify(before), `order ${before} -> ${after}`);
    // Undone removal is kept again: it survives a reload.
    await p.until(`(${KEPT}).then((k) => k.length === 3)`, 10000, "3 photos kept again");
    await p.reload(); await allDone(p, 3, 15000);
    assert(JSON.stringify(await names(p)) === JSON.stringify(before), "order after reload: " + (await names(p)));
  }, ["reload: kept photos come back, CLS 0"]);

  // Kevin, 2026-11-30: removing several in a row ended the others' Undo early, and removing the last brought the empty
  // page back under a held cell. Each removal keeps its own Undo; the page stays until the last one's time is up.
  await check("removal: several in a row each keep their Undo", async () => {
    const before = await names(p);
    for (let k = 0; k < 3; k++) { await click(p, "#grid > .card:not(.gone) .x"); await sleep(400); }
    const s = await p.ev(`({ undos: document.querySelectorAll("#grid > .card.gone .undo").length, photos: document.querySelectorAll("#grid > .card:not(.gone)").length, work: document.body.classList.contains("has-work") })`);
    assert(s.undos === 3 && s.photos === 0 && s.work, "after 3 removals: " + JSON.stringify(s));
    for (let k = 0; k < 3; k++) await p.ev(`document.querySelector("#grid > .card.gone .undo button").click(), true`);
    await p.until(`document.querySelectorAll("#grid > .card:not(.gone)").length === 3 && !document.querySelector("#grid .undo")`, 3000, "all 3 back");
    const after = await names(p);
    assert(JSON.stringify(after) === JSON.stringify(before), `order ${before} -> ${after}`);
    noErrors(p);
  }, ["reload: kept photos come back, CLS 0"]);

  await check("removal: a removed photo stays gone after a reload", async () => {
    const before = await names(p);
    await click(p, "#grid > .card:nth-of-type(1) .x");
    await p.until(`document.querySelectorAll("#grid > .card:not(.gone)").length === 2`, 3000, "card gone");
    await sleep(500); // the delete is queued
    await p.reload(); await allDone(p, 2, 15000);
    const after = await names(p);
    assert(JSON.stringify(after) === JSON.stringify(before.slice(1)), `${before} -> ${after}`);
    await p.until(`document.querySelectorAll("#grid > .adcard").length === 1`, 10000, "1 ad card next to 2 photos");
  }, ["reload: kept photos come back, CLS 0"]);
  // iPhones (2026-11-30): a photo that crashed the tab (out of memory) ran again on reload and crashed it again. Here a
  // kept photo is made unfinished and the crash note is faked as its second crash in a row: it comes back failed, is
  // dropped from storage, and the report sent leaves out which photo it was.
  await check("crash loop: a photo that crashed the tab twice comes back failed", async () => {
    const key = await p.ev(`new Promise((ok) => { const r = indexedDB.open("goodbye-bg"); r.onsuccess = () => { const db = r.result, s = db.transaction("state", "readwrite").objectStore("state"), q = s.getAll();
      q.onsuccess = () => { const st = q.result[0]; st.mask = null; s.put(st).onsuccess = () => { db.close(); ok(st.id); }; }; }; })`);
    // Planted as the next page starts: a reload's pagehide clears the note (a real crash never runs it).
    const { identifier } = await p.s("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("goodbye-bg:working", JSON.stringify({ step: "model", engine: "cpu", dev: "desktop", done: 0, mp: 1, key: ${key}, t: 1 })); localStorage.setItem("gb-crashed", JSON.stringify({ key: ${key}, n: 1 }));` });
    p.errors.length = 0;
    await p.reload();
    await p.s("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await p.until(`document.querySelectorAll("#grid > .card.failed").length === 1`, 15000, "the crashed photo failed");
    const crash = p.errors.find((e) => e.startsWith("crash report:"));
    assert(crash && !/"key"/.test(crash), "crash report " + (crash || "not sent"));
    await p.until(`(${KEPT}).then((k) => k.length === 1)`, 5000, "the failed photo dropped from storage");
    await sleep(1500);
    assert(await p.ev(`document.querySelectorAll("#grid > .card.working").length === 0`), "the photo ran again");
    p.errors.length = 0;
  }, ["removal: a removed photo stays gone after a reload"]);
  // The same, but the page was in the background when it went (iOS throws such tabs away): reported as "background",
  // not held against the photo, which runs again and finishes.
  await check("crash loop: a tab thrown away in the background isn't held against the photo", async () => {
    const key = await p.ev(`new Promise((ok) => { const r = indexedDB.open("goodbye-bg"); r.onsuccess = () => { const db = r.result, s = db.transaction("state", "readwrite").objectStore("state"), q = s.getAll();
      q.onsuccess = () => { const st = q.result[0]; st.mask = null; s.put(st).onsuccess = () => { db.close(); ok(st.id); }; }; }; })`);
    const { identifier } = await p.s("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("goodbye-bg:working", JSON.stringify({ step: "model", engine: "cpu", dev: "desktop", done: 0, mp: 1, key: ${key}, hidden: true, t: 1 })); localStorage.setItem("gb-crashed", JSON.stringify({ key: ${key}, n: 1 }));` });
    p.errors.length = 0;
    await p.reload();
    await p.s("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await allDone(p, 1, 60000);
    const crash = p.errors.find((e) => e.startsWith("crash report:"));
    assert(crash && /"step":"background"/.test(crash) && !/"key"|"hidden"/.test(crash), "crash report " + (crash || "not sent"));
    p.errors.length = 0;
  }, ["crash loop: a photo that crashed the tab twice comes back failed"]);
  await p.close();

  // Formats, in a fresh visitor: an animated GIF stays animated, a ZIP opens into its photos (by name, no __MACOSX).
  const ctx2 = await context();
  const q = await page(ctx2);
  await check(`formats: animated GIF comes back animated (${engine})`, async () => {
    await q.go(app());
    await q.files([join(fx, "wave.gif")]);
    await allDone(q, 1, 90000);
    await q.until(`document.querySelector("#grid > .card img")?.src.startsWith("blob:")`, 5000, "the GIF on the card");
    const f = await download(ctx2, () => click(q, "#grid > .card .dl"));
    assert(f.kind === "gif", `got ${f.kind}`); assert(f.name === "wave-goodbye-bg.gif", "file name " + f.name);
    const n = gifFrames(f.bytes); assert(n >= 3, `${n} frame(s)`);
    return `${n} frames`;
  });
  await check("formats: a ZIP opens into its photos", async () => {
    await q.files([join(fx, "pair.zip")]);
    await allDone(q, 3, 90000);
    const n = await names(q);
    assert(n.includes("a-first") && n.includes("b-second") && n.indexOf("a-first") < n.indexOf("b-second"), "cards: " + n.join(", "));
    noErrors(q); await cspClean(q);
    return n.join(", ");
  });
  await q.close();


  // A file that can't be opened in a batch that fitted (second review, problem 3): no card for it, so the cards keep
  // their size, no ad cell opens and nothing scrolls. notes.txt is skipped before any card exists; a "JPG" that fails
  // to decode loses its card once it fails. Phone 390x844 and desktop 1280x800, 12 photos each.
  await check("layout: a file that can't be opened doesn't reflow 12 photos", async () => {
    const out = [];
    for (const v of [{ w: 390, h: 844, mobile: true }, { w: 1280, h: 800 }]) {
      const cx = await context(), q = await page(cx, v);
      await q.go(app());
      await addPhotos(q, Array.from({ length: 12 }, (_, i) => `f${i + 1}`));
      await q.until(`document.querySelectorAll("#grid > .card").length === 12`, 10000, "12 cards");
      await sleep(400);
      const look = `(() => { const m = document.querySelector("main").style, g = document.getElementById("grid");
        return { p: m.getPropertyValue("--p"), cols: m.getPropertyValue("--cols"), cards: document.querySelectorAll("#grid > .card").length,
          ads: document.querySelectorAll("#grid > .adcard").length, scroll: g.classList.contains("scroll"),
          over: document.documentElement.scrollHeight - innerHeight, tell: document.getElementById("tell").hidden ? "" : document.getElementById("tell").textContent }; })()`;
      const before = await q.ev(look);
      await q.ev(`(() => { const dt = new DataTransfer();
        dt.items.add(new File(["shopping list"], "notes.txt", { type: "text/plain" }));
        const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await sleep(300);
      const now = await q.ev(look);
      assert(now.cards === 12 && now.p === before.p && now.cols === before.cols, `right after notes.txt: ${JSON.stringify(now)} (was ${JSON.stringify(before)})`);
      assert(/notes\.txt/.test(now.tell), "nothing says notes.txt was skipped: " + JSON.stringify(now.tell));
      await q.ev(`(() => { const dt = new DataTransfer();
        dt.items.add(new File(["not really a jpeg"], "broken.jpg", { type: "image/jpeg" }));
        const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await q.until(`document.querySelectorAll("#grid > .card").length === 12 && /broken\.jpg/.test(document.getElementById("tell").textContent)`, 10000, "broken.jpg skipped");
      // Ads come in once a cut-out is done (plus a 1.1 s pause): 12 photos fill whole rows here, so none may appear.
      await q.until(`[...document.querySelectorAll("#grid > .card")].some((c) => !c.querySelector(".dl").disabled && !c.classList.contains("working") && !c.classList.contains("queued"))`, 120000, "a first cut-out");
      await sleep(2000);
      const after = await q.ev(look), want = Math.ceil(12 / +before.cols) * +before.cols - 12;
      assert(after.cards === 12 && after.p === before.p && after.cols === before.cols, `after: ${JSON.stringify(after)} (was ${JSON.stringify(before)})`);
      assert(after.ads === want, `${after.ads} ad cards, ${want} expected for 12 photos`);
      assert(!after.scroll && after.over <= 0, `the page scrolls: ${JSON.stringify(after)}`);
      out.push(`${v.w}x${v.h}: ${after.cols} x ${after.p}`);
      await q.close();
    }
    return out.join("; ");
  });

  // A subject on hard stripes: blur has to smooth them out behind a sharp subject (a smooth gradient would pass even
  // with no blur at all).
  const addStriped = (p, names) => p.ev(`(async () => {
    const dt = new DataTransfer();
    for (const name of ${JSON.stringify(names)}) {
      const c = document.createElement("canvas"); c.width = 900; c.height = 1200; const x = c.getContext("2d");
      for (let i = 0; i < 900; i += 40) { x.fillStyle = (i / 40) % 2 ? "#204060" : "#e8d070"; x.fillRect(i, 0, 40, 1200); }
      x.fillStyle = "#c0302a"; x.beginPath(); x.ellipse(450, 744, 252, 360, 0, 0, 7); x.fill();
      x.fillStyle = "#f0c8a0"; x.beginPath(); x.arc(450, 288, 135, 0, 7); x.fill();
      const b = await new Promise((r) => c.toBlob(r, "image/png")); dt.items.add(new File([b], name + ".png", { type: "image/png" }));
    }
    const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  // Pixels of a downloaded image, read back in the page: [r, g, b, a] at fractions of its size.
  const pixels = (p, f, at) => p.ev(`(async () => {
    const b = await createImageBitmap(new Blob([Uint8Array.from(atob(${JSON.stringify(f.bytes.toString("base64"))}), (c) => c.charCodeAt(0))]));
    const c = new OffscreenCanvas(b.width, b.height), x = c.getContext("2d"); x.drawImage(b, 0, 0);
    const px = (u, v) => [...x.getImageData(Math.min(b.width - 1, Math.floor(u * b.width)), Math.min(b.height - 1, Math.floor(v * b.height)), 1, 1).data];
    return { w: b.width, h: b.height, at: ${JSON.stringify(at)}.map(([u, v]) => px(u, v)) };
  })()`);

  // Phone width, a slow connection: the case that jittered before (jitter-design: CLS 0.24 with 2 photos at 300 ms).
  await check("reload at phone width, 300 ms latency: CLS 0", async () => {
    const c5 = await context(), m = await page(c5, { w: 390, h: 844 }); // no touch: Download stays a download
    await m.go(app());
    await addPhotos(m, ["p1", "p2"]);
    await allDone(m, 2, 90000);
    await m.until(`(${KEPT}).then((k) => k.length === 2 && k.every((s) => s.mask))`, 15000, "2 photos kept");
    await m.s("Network.emulateNetworkConditions", { offline: false, latency: 300, downloadThroughput: -1, uploadThroughput: -1 });
    await m.reload();
    await allDone(m, 2, 20000);
    await m.until(`document.querySelectorAll("#grid > .adcard").length === 1`, 10000, "1 ad card");
    await sleep(2000);
    const ls = await m.ev("window.__ls"), cls = ls.reduce((a, b) => a + b, 0);
    assert(cls < 0.001, `CLS ${cls.toFixed(4)} (${ls.join(", ")})`);
    noErrors(m);
    await m.close();
    return `CLS ${cls.toFixed(4)}`;
  });

  // The guided filter on hair and fur (refineEdge, docs/mask-postprocess.md) runs by default after BiRefNet on a furry
  // subject, changes some soft pixels, and the cut-out still saves; ?pp=0 turns it off. ?debug=1 reports its step
  // (name and numbers only).
  await check("edge refinement (BiRefNet, on by default, off with ?pp=0): refines a furry edge, PNG saves", async () => {
    if (engine !== "gpu") return { skip: "BiRefNet only, and it needs WebGPU with shader-f16" };
    const c6 = await context(), q = await page(c6), steps = [];
    const off = browser.on((d) => {
      if (d.method !== "Network.requestWillBeSent" || !/\/api\/diag$/.test(d.params.request.url)) return;
      try { const b = JSON.parse(d.params.request.postData); if (b.step === "edge") steps.push(b); } catch {}
    });
    const fluffy = `(async () => { // a round furry animal: a body, then a few thousand thin light hairs sticking out, on a dark blurred backdrop
        const c = document.createElement("canvas"); c.width = 1000; c.height = 1000; const x = c.getContext("2d");
        const g = x.createRadialGradient(500, 500, 100, 500, 500, 700); g.addColorStop(0, "#3a4a3a"); g.addColorStop(1, "#101810"); x.fillStyle = g; x.fillRect(0, 0, 1000, 1000);
        x.fillStyle = "#d8c8a8"; x.beginPath(); x.arc(500, 560, 280, 0, 7); x.fill();
        let s = 7; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
        x.lineWidth = 1.2;
        for (let k = 0; k < 6000; k++) { const a = rnd() * 7, r0 = 230 + rnd() * 40, r1 = r0 + 30 + rnd() * 70, w = (rnd() - 0.5) * 0.25;
          x.strokeStyle = "rgba(240,228,205," + (0.5 + rnd() * 0.5) + ")"; x.beginPath(); x.moveTo(500 + r0 * Math.cos(a), 560 + r0 * Math.sin(a)); x.lineTo(500 + r1 * Math.cos(a + w), 560 + r1 * Math.sin(a + w)); x.stroke(); }
        x.fillStyle = "#222"; x.beginPath(); x.arc(420, 520, 22, 0, 7); x.arc(580, 520, 22, 0, 7); x.fill();
        const b = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92)), dt = new DataTransfer(); dt.items.add(new File([b], "fluffy.jpg", { type: "image/jpeg" }));
        const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`;
    try {
      await q.go(`${base}/?engine=${engine}&debug=1&confetti=0`);
      await q.ev(fluffy);
      await allDone(q, 1, 90000);
      for (let i = 0; i < 50 && !steps.length; i++) await sleep(50);
      assert(steps.length === 1, `${steps.length} "edge" steps`);
      assert(steps[0].px > 0, "the filter changed no pixels on a furry edge");
      const f = await download(c6, () => click(q, "#grid > .card .dl"));
      assert(f.kind === "png" && f.bytes[25] === 6, `got ${f.kind}`);
      noErrors(q);
      const on = steps[0];
      const c7 = await context(), q0 = await page(c7); steps.length = 0;
      try {
        await q0.go(`${base}/?engine=${engine}&pp=0&debug=1&confetti=0`);
        await q0.ev(fluffy);
        await allDone(q0, 1, 90000); await sleep(500);
        assert(steps.length === 0, `${steps.length} "edge" steps with ?pp=0`);
        noErrors(q0);
      } finally { await q0.close(); }
      return `${on.px} px refined in ${on.ms} ms; none with ?pp=0`;
    } finally { off(); await q.close(); }
  });

  // The CPU engine on its own, when the main run used the GPU.
  await check("one photo (cpu): result and PNG download", async () => {
    if (engine === "cpu") return { skip: "the main run already used the CPU engine" };
    const c3 = await context(), r = await page(c3);
    await r.go(`${base}/?engine=cpu&confetti=0`);
    await addPhotos(r, ["cpu"]);
    await allDone(r, 1, 60000);
    const f = await download(c3, () => click(r, "#grid > .card .dl"));
    assert(f.kind === "png" && f.name === "cpu-goodbye-bg.png", `${f.kind} ${f.name}`);
    const e = await engineOf(r); assert(/^cpu(-birefnet640)?$/.test(e), `ran on ${e}`);
    noErrors(r);
    await r.close();
    return `${f.name}, engine ${e}`;
  });

  // 👎 on a BiRefNet 640 result (the CPU engine) retries with ISNet 1024; the next photo runs on 640 again.
  await check("cpu 👎: the retry runs ISNet, the next photo 640 again", async () => {
    const c4 = await context(), r = await page(c4);
    await r.go(`${base}/?engine=cpu&confetti=0`);
    await addPhotos(r, ["thumbs"]);
    await allDone(r, 1, 60000);
    const DOWN = "#grid > .card .rates > .rate:last-child";
    const label = await r.ev(`document.querySelector(${JSON.stringify(DOWN)}).getAttribute("aria-label")`);
    if (!/try again/.test(label)) return { skip: `the CPU engine runs ISNet here (${label})` };
    const n = r.votes.length;
    await click(r, DOWN);
    await r.until(`(() => { const c = document.querySelector("#grid > .card"), up = c.querySelector(".rate");
      return !c.classList.contains("working") && !up.disabled && up.style.visibility !== "hidden"; })()`, 90000, "the retry's result");
    const first = r.votes[n]; assert(first?.vote === "down" && first.engine === "cpu-birefnet640" && !first.retry, "👎 vote " + JSON.stringify(first));
    const e1 = await engineOf(r), v = r.votes.at(-1);
    assert(e1 === "cpu" && v.retry === true, `retry: engine ${e1}, retry ${v.retry}`);
    await addPhotos(r, ["after"]);
    await allDone(r, 2, 90000);
    const e2 = await engineOf(r); // new photos go in front
    assert((await names(r))[0] === "after", "order " + (await names(r)));
    assert(e2 === "cpu-birefnet640", `next photo ran on ${e2}`);
    noErrors(r);
    await r.close();
    return `👎 ${first.engine}, retry ${e1}, next ${e2}`;
  });

  // A 👎 cuts in line (Kevin, 2026-11-22): its ISNet retry comes back while photos of the batch are still waiting,
  // and the batch then finishes on 640.
  await check("cpu 👎 during a batch: the retry cuts in line", async () => {
    const c6 = await context(), r = await page(c6);
    await r.go(`${base}/?engine=cpu&confetti=0`);
    await addPhotos(r, ["one", "two", "three", "four"]);
    const DONE = `${CARDS}.find((x) => !x.classList.contains("working") && !x.classList.contains("queued") && !x.querySelector(".dl").disabled)`;
    await r.until(`!!${DONE}`, 90000, "a first finished photo");
    const label = await r.ev(`${DONE}.querySelector(".rate:last-child").getAttribute("aria-label")`);
    if (!/try again/.test(label)) return { skip: `the CPU engine runs ISNet here (${label})` };
    await r.ev(`(() => { const c = ${DONE}; c.dataset.cut = "1"; c.querySelector(".rate:last-child").click(); })()`);
    await r.until(`(() => { const c = document.querySelector('[data-cut="1"]'); return c && !c.classList.contains("working") && !c.querySelector(".rate").disabled; })()`, 120000, "the retry's result");
    const waiting = await r.ev(`${CARDS}.filter((x) => x.classList.contains("queued") || x.classList.contains("working")).length`);
    assert(waiting > 0, "the retry came back only after the whole batch");
    await allDone(r, 4, 180000);
    noErrors(r);
    await r.close();
    return `${waiting} photo(s) still waiting when the retry came back`;
  });

  /* ---------- real-world situations (2026-11-22): a turned phone, a resized window, Undo, odd file names ---------- */
  const turn = (p, w, h) => p.s("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 3, mobile: true });

  // Kevin's example (2026-11-22): turning the phone. Upright, on its side and back without a reload: while the batch
  // runs, once it is done (ads in), and with Undo up in a removed photo's cell. 3 photos fit; 12 pack the grid (no footer).
  await check("rotation: a phone turned on its side and back, mid-batch, done and with Undo up", async () => {
    const out = [];
    for (const n of [3, 12]) {
      const cx = await context(), m = await page(cx, { w: 390, h: 844, mobile: true });
      await m.s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await m.go(app());
      assert(await m.ev(`matchMedia("(pointer: coarse)").matches`), "the page doesn't see a touch screen");
      await addPhotos(m, Array.from({ length: n }, (_, i) => `r${i + 1}`));
      await m.until(`document.querySelectorAll("#grid > .card").length === ${n}`, 10000, `${n} cards`);
      for (const [w, h] of [[390, 844], [844, 390], [390, 844]]) { await turn(m, w, h); await laidOut(m, `${n} photos, batch running, ${w}x${h}`); }
      await allDone(m, n, 120000);
      await m.until(`!document.querySelector("#grid > .spare")`, 15000, "the ads in their cells");
      for (const [w, h] of [[844, 390], [390, 844]]) { await turn(m, w, h); await laidOut(m, `${n} photos, done, ${w}x${h}`); }
      // Remove one upright: Undo holds its cell, also after a turn and back.
      await click(m, "#grid > .card:nth-of-type(2) .x");
      await m.until(`document.querySelector("#grid > .card.gone .undo") && getComputedStyle(document.querySelector("#grid > .card.gone .undo")).opacity === "1"`, 3000, "Undo in the photo's cell");
      await m.ev(`document.querySelector("#grid > .card.gone .undo button").focus()`); // focus holds its countdown
      for (const [w, h] of [[390, 844], [844, 390], [390, 844]]) { await turn(m, w, h); await laidOut(m, `${n - 1} photos, Undo up, ${w}x${h}`); }
      await click(m, "#grid > .card.gone .undo button");
      await m.until(`document.querySelectorAll("#grid > .card:not(.gone)").length === ${n} && !document.querySelector("#grid .undo")`, 3000, "the photo back");
      // Remove one on its side, then upright again.
      await turn(m, 844, 390); await laidOut(m, `${n} photos, on its side`);
      await click(m, "#grid > .card:nth-of-type(1) .x");
      await m.until(`document.querySelector("#grid > .card.gone .undo") && getComputedStyle(document.querySelector("#grid > .card.gone .undo")).opacity === "1"`, 3000, "Undo in the photo's cell, on its side");
      await m.ev(`document.querySelector("#grid > .card.gone .undo button").focus()`);
      await laidOut(m, `${n - 1} photos, removed on its side`);
      await turn(m, 390, 844); await laidOut(m, `${n - 1} photos, upright again, Undo up`);
      const cols = await m.ev(`document.getElementById("main").style.getPropertyValue("--cols") + " x " + document.getElementById("main").style.getPropertyValue("--p")`);
      noErrors(m); await cspClean(m);
      await m.close();
      out.push(`${n}: ${cols}`);
    }
    return out.join("; ");
  });

  // A window dragged narrow and wide, iPad split-view widths, a computer zoomed to 200% and 400% (a smaller window in
  // CSS pixels), with a batch running and then done.
  await check("resize: a window dragged narrow and wide, split view, browser zoom", async () => {
    const cx = await context(), w = await page(cx);
    await w.go(app());
    await addPhotos(w, ["w1", "w2", "w3", "w4", "w5", "w6"]);
    await w.until(`document.querySelectorAll("#grid > .card").length === 6`, 10000, "6 cards");
    const sizes = [[320, 700], [1600, 900], [507, 800], [678, 1024], [640, 400], [1280, 800]];
    const size = (x, y) => w.s("Emulation.setDeviceMetricsOverride", { width: x, height: y, deviceScaleFactor: 1, mobile: false });
    for (const [x, y] of sizes) { await size(x, y); await laidOut(w, `batch running, ${x}x${y}`); }
    await allDone(w, 6, 120000);
    await w.until(`!document.querySelector("#grid > .spare")`, 15000, "the ads in their cells");
    for (const [x, y] of sizes) { await size(x, y); await laidOut(w, `done, ${x}x${y}`); }
    // 400%: the cards can't fit a 320x200 window. The page may scroll there (computers only), never sideways.
    await size(320, 200); await sleep(800);
    const z = await w.ev(`({ wide: document.documentElement.scrollWidth - innerWidth, p: document.getElementById("main").style.getPropertyValue("--p") })`);
    assert(z.wide <= 1, `at 400% the page scrolls sideways by ${z.wide} px`);
    noErrors(w); await cspClean(w);
    await w.close();
  });

  // No quip may make the card being worked on taller than its neighbours (83 did at a phone's 165 px cards, by 6 px,
  // after the bar lost its second row): every quip of every language, at every card width.
  await check("quips: none makes the working card's bar taller, at any card width", async () => {
    const { LANGS } = await import(join(root, "src/i18n.js"));
    const src = readFileSync(join(root, "src/app.js"), "utf8");
    const list = (name) => [...src.split(`const ${name} = [`)[1].split("];")[0].matchAll(/^\s*"((?:[^"\\]|\\.)+)",?\s*$/gm)].map((m) => m[1]);
    const all = { en: [...list("QUIPS_EN"), ...list("RETRY_QUIPS_EN")] };
    for (const [k, l] of Object.entries(LANGS)) all[k] = [...l.quips, ...l.retryQuips, l.t["Downloading model: {n}%"].replace("{n}", 100)];
    all.en.push("Downloading model: 100%"); // a slow download's line, in the quips' place
    assert(all.en.length > 30, `only ${all.en.length} English quips found in src/app.js`);
    const cx = await context(), q = await page(cx, { w: 1280, h: 900 });
    await q.go(`${base}/?ads=0`);
    await q.ev(`(() => { const c = document.createElement("canvas"); c.width = c.height = 64; c.toBlob((b) => { const dt = new DataTransfer(); dt.items.add(new File([b], "q.png", { type: "image/png" }));
      const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true })); }); return true; })()`);
    await q.until(`document.querySelector("#grid > .card")`, 10000, "a card");
    const bad = await q.ev(`(() => { const c = document.querySelector("#grid > .card"), say = c.querySelector(".say"), bar = c.querySelector(".bar"), main = document.getElementById("main"), out = [];
      c.classList.remove("queued", "failed");
      for (let w = 84; w <= 420; w += 2) {
        main.style.setProperty("--p", w + "px"); main.style.setProperty("--bar", (w <= 242 ? 49 : 57) + "px"); c.style.width = w + "px";
        c.classList.remove("working"); const h0 = bar.offsetHeight; c.classList.add("working");
        for (const [lang, qs] of Object.entries(${JSON.stringify(all)})) for (const t of qs) { say.textContent = t; const grow = bar.offsetHeight - h0, cut = say.scrollHeight - say.clientHeight;
          if (grow > 0 || cut > 1) out.push(w + " px, " + lang + ": " + t + " (bar +" + grow + " px, " + cut + " px cut)"); }
      }
      return out; })()`);
    await q.close();
    assert(!bad.length, `${bad.length} quip(s) don't fit, e.g. ${bad.slice(0, 3).join(" | ")}`);
    return `${Object.values(all).flat().length} quips, cards 84 to 420 px`;
  });

  // The ad card's button names the product; on narrow cards it was cut off at both ends ("ut it on an ornamer" at 103 px,
  // Portuguese and Spanish from 160 px down). Every label of every language, at every card width.
  await check("ads: no button label is cut off, at any card width", async () => {
    const { LANGS } = await import(join(root, "src/i18n.js"));
    const { PARTNERS } = await import(join(root, "lib/partners.mjs"));
    const en = [...new Set(PARTNERS.flatMap((x) => [x, ...(x.variants || [])]).flatMap((x) => [x.cta, ...(x.ctas || [])]).filter(Boolean))];
    const all = { en }; for (const [k, l] of Object.entries(LANGS)) all[k] = en.map((e) => l.t[e]).filter(Boolean);
    const cx = await context(), q = await page(cx, { w: 1280, h: 900 });
    await q.go(app());
    await addPhotos(q, ["label"]);
    await allDone(q, 1, 90000);
    await q.until(`document.querySelector("#grid > .adcard .adcta")`, 15000, "the ad card");
    const bad = await q.ev(`(() => { const a = document.querySelector("#grid > .adcard"), b = a.querySelector(".adcta"), main = document.getElementById("main"), out = [];
      for (let w = 84; w <= 300; w += 2) { main.style.setProperty("--p", w + "px"); a.style.width = w + "px";
        for (const [lang, ls] of Object.entries(${JSON.stringify(all)})) for (const t of ls) { b.textContent = t; const cut = Math.max(b.scrollWidth - b.clientWidth, b.scrollHeight - b.clientHeight); if (cut > 0) out.push(w + " px, " + lang + ": " + t + " (" + cut + " px)"); } }
      return out; })()`);
    await q.close();
    assert(!bad.length, `${bad.length} label(s) cut, e.g. ${bad.slice(0, 3).join(" | ")}`);
    return `${Object.values(all).flat().length} labels, cards 84 to 300 px`;
  });

  // File names: "#" and "?" belong to a file's name (only a link loses its query: "Logo #2 (final?).jpg" was ")"),
  // and a long name is cut between characters, never through an emoji.
  await check("file names: # and ? stay, a long emoji name is cut between emoji", async () => {
    const cx = await context(), q = await page(cx);
    await q.go(`${base}/?ads=0`);
    const given = ["Logo #2 (final?).jpg", "🐶".repeat(90) + "x.jpg", "a/b\\c.d.png", "صورة العائلة.jpg"];
    await q.ev(`(() => { const c = document.createElement("canvas"); c.width = c.height = 64; c.toBlob((b) => { const dt = new DataTransfer();
      for (const n of ${JSON.stringify(given)}) dt.items.add(new File([b], n, { type: "image/png" }));
      const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true })); }); return true; })()`);
    await q.until(`document.querySelectorAll("#grid > .card").length === 4`, 10000, "4 cards");
    const got = await names(q);
    await q.close();
    assert(got[0] === "Logo #2 (final?)", `"${given[0]}" became "${got[0]}"`);
    assert(got[1] === "🐶".repeat(80), `90 emoji became ${[...got[1]].length} characters, ${got[1].length} units`);
    assert(got[2] === "c.d" && got[3] === "صورة العائلة", `got ${JSON.stringify(got.slice(2))}`);
  });

  // A first visit, photos picked, and the connection drops before the model is in: the photos wait (they used to fail
  // one by one with "Could not process this image", be forgotten, and send crash reports) and finish once it is back.
  // A server of its own, stopped and started again: the page is a phone's, so the model isn't asked for on load.
  await check("connection lost before the model is in: photos wait, then finish", async () => {
    const port2 = await freePort(), base2 = `http://localhost:${port2}`;
    const serve = async () => { const s = run(process.execPath, ["scripts/serve.mjs"], { env: { PORT: String(port2) } });
      for (let i = 0; i < 100; i++) { try { await fetch(base2 + "/version.txt"); break; } catch { await sleep(100); } } return s; };
    let srv = await serve();
    const cx = await context(), o = await page(cx, { w: 390, h: 844, mobile: true });
    try {
      await o.s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await o.go(`${base2}/?ads=0`);
      srv.kill("SIGKILL"); await sleep(300);
      await addPhotos(o, ["o1", "o2", "o3"]);
      await o.until(`!document.getElementById("tell").hidden && /connection/.test(document.getElementById("tell").textContent)`, 30000, "the bubble that says it could not load");
      await sleep(1000);
      const waiting = await o.ev(`${CARDS}.map((c) => c.className).join(" | ")`);
      assert(!/failed/.test(waiting) && (await o.ev(`${CARDS}.length`)) === 3, "photos while the server is away: " + waiting);
      assert((await kept(o)).length === 3, "the waiting photos are not kept");
      srv = await serve();
      await o.ev(`dispatchEvent(new Event("online"))`);
      await allDone(o, 3, 120000);
      const reports = o.errors.filter((e) => /crash report/.test(e));
      assert(!reports.length, "crash reports for a lost connection: " + reports[0]);
    } finally { try { srv.kill("SIGKILL"); } catch {} await o.close(); }
  });

  // A subject small enough for 👎 to retry zoomed in (the GPU engine's retry; the usual test figure fills its photo).
  const addSmall = (p, names) => p.ev(`(async () => {
    const dt = new DataTransfer();
    for (const [k, name] of ${JSON.stringify(names)}.entries()) {
      const c = document.createElement("canvas"); c.width = 1600; c.height = 1200; const x = c.getContext("2d");
      const g = x.createLinearGradient(0, 0, 1600, 1200); g.addColorStop(0, "#d8e8f0"); g.addColorStop(1, "#8aa"); x.fillStyle = g; x.fillRect(0, 0, 1600, 1200);
      x.fillStyle = ["#c0302a", "#2050c0", "#20a040", "#e0b020"][k % 4]; x.beginPath(); x.ellipse(800, 700, 130, 190, 0, 0, 7); x.fill();
      x.fillStyle = "#f0c8a0"; x.beginPath(); x.arc(800, 500, 75, 0, 7); x.fill();
      const b = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9)); dt.items.add(new File([b], name + ".jpg", { type: "image/jpeg" }));
    }
    const i = document.getElementById("file"); i.files = dt.files; i.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  // 👎 while the batch is still running, on the GPU: the retry and the batch's next photo used to reach the engine
  // together, one never came back, and that read as a GPU failure (BiRefNet off for 30 days, two crash reports, the
  // batch waiting forever). No ?engine= here: the remembered tier (gb-gpu) is only written without test switches.
  const c7 = await context(), d = await page(c7);
  await check("gpu 👎 during a batch: the batch finishes, BiRefNet stays", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    await d.go(`${base}/?ads=0`);
    await addSmall(d, ["d1", "d2", "d3", "d4", "d5", "d6"]);
    const DONE = `${CARDS}.find((x) => !x.classList.contains("working") && !x.classList.contains("queued") && !x.querySelector(".dl").disabled)`;
    await d.until(`!!${DONE}`, 90000, "a first finished photo");
    const label = await d.ev(`${DONE}.querySelector(".rate:last-child").getAttribute("aria-label")`);
    assert(/try again/.test(label), `👎 would not retry this photo (${label})`);
    await d.ev(`${DONE}.querySelector(".rate:last-child").click()`);
    await allDone(d, 6, 60000);
    const tier = await d.ev(`JSON.parse(localStorage.getItem("gb-gpu") || "{}").tier || ""`);
    assert(!/isnet|cpu/.test(tier), `the GPU was marked down to ${tier}`);
    noErrors(d); // a step-down posts to /api/crash
    const e = await engineOf(d, "#grid > .card:last-of-type");
    assert(e === "gpu-birefnet", `the last photo ran on ${e}`);
    return `6 done, last on ${e}`;
  });
  // 👎, Remove while the retry runs, Undo once it is back: the card shows the new result, so it gets that result's
  // votes (it came back with the old 👎 lit and both off: no vote, and no second 👎 to restore the first result).
  await check("👎, Remove, Undo after the retry: the new result can be rated", async () => {
    if (engine !== "gpu") return { skip: "needs the GPU engine's zoomed retry (the CPU retry outlasts Undo)" };
    await d.ev(`(() => { const c = document.querySelector("#grid > .card:nth-of-type(2)"); window.__c = c; c.querySelector(".rate:last-child").click(); c.querySelector(".x").click(); document.querySelector("#grid > .card.gone .undo button").focus(); return true; })()`);
    assert(await d.ev(`__c.classList.contains("gone")`), "the card was not removed mid-retry");
    await sleep(1500); // the retry runs (a quick one never shows "working": QUIP_AFTER)
    await d.until(`!__c.classList.contains("working")`, 30000, "the retry back");
    await click(d, "#grid > .card.gone .undo button");
    await d.until(`!__c.classList.contains("gone")`, 3000, "the card back");
    const s = await d.ev(`(() => { const [up, down] = __c.querySelectorAll(".rate"); return { up: !up.disabled && up.style.visibility !== "hidden", down: !down.disabled && !down.classList.contains("chosen"), dl: !__c.querySelector(".dl").disabled }; })()`);
    assert(s.up && s.down && s.dl, "after Undo: " + JSON.stringify(s));
    await click(d, "#grid > .card:nth-of-type(2) .rate:last-child"); // 👎 on the retry: the first result comes back
    await sleep(300);
    noErrors(d);
    await allDone(d, 6, 10000);
  });
  await d.close();

  // The GPU gate: BiRefNet fails to start (?gpufail=birefnet-init, after a 3 s delay), ISNet on the GPU takes over, and a
  // photo added while it starts still finishes there. Fallback reports are expected here (they go to /api/crash).
  await check("gpu gate: BiRefNet fails to start, ISNet on the GPU finishes", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    const c5 = await context(), g = await page(c5);
    await g.go(`${base}/?gpufail=birefnet-init&confetti=0`);
    await addPhotos(g, ["first"]);
    const failed = () => g.errors.find((e) => e.includes('"birefnet-start-failed"'));
    for (let i = 0; i < 300 && !failed(); i++) await sleep(100);
    assert(failed(), "no birefnet-start-failed report");
    assert(failed().includes('"engine":"gpu-birefnet"'), "the report names another engine: " + failed());
    await addPhotos(g, ["second"]); // ISNet on the GPU is starting now
    await allDone(g, 2, 90000);
    const e1 = await engineOf(g, '#grid > .card[aria-label^="first"]'), e2 = await engineOf(g, '#grid > .card[aria-label^="second"]');
    assert(e1 === "gpu" && e2 === "gpu", `ran on ${e1} and ${e2}`);
    assert(!(await g.ev(`localStorage.getItem("gb-gpu")`)), "kept the outcome under ?gpufail=");
    noErrors(g, [/birefnet-start-failed/]);
    await g.close();
    return `${e1}, ${e2}`;
  });

  await check("gpu gate: an Intel gen-9 GPU starts on ISNet, no BiRefNet try", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    const c6 = await context(), g = await page(c6);
    await g.s("Page.addScriptToEvaluateOnNewDocument", { source: `if (navigator.gpu) { const r = navigator.gpu.requestAdapter.bind(navigator.gpu); navigator.gpu.requestAdapter = async (o) => { const a = await r(o); if (a) Object.defineProperty(a, "info", { value: { vendor: "intel", architecture: "gen-9" } }); return a; }; }` });
    await g.go(`${base}/?confetti=0`);
    await addPhotos(g, ["first"]);
    await allDone(g, 1, 90000);
    const e = await engineOf(g, '#grid > .card[aria-label^="first"]');
    assert(e === "gpu", `ran on ${e}`);
    assert(!g.errors.some((x) => x.includes("birefnet-")), "BiRefNet was tried: " + g.errors.join(" "));
    assert(!(await g.ev(`localStorage.getItem("gb-gpu")`)), "stored a gate outcome without a step-down");
    noErrors(g);
    await g.close();
    return e;
  });

  // A slow BiRefNet start (10 s) steps down to BiRefNet 640 on the GPU, and the next visit starts there. The failure goes in
  // through the worker's init message, not ?gpufail=, because the tier is only remembered without test switches.
  await check("gpu gate: BiRefNet too slow, 640 takes over and is remembered", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    const c8 = await context(), g = await page(c8);
    await g.s("Page.addScriptToEvaluateOnNewDocument", { source: `{ const post = Worker.prototype.postMessage; Worker.prototype.postMessage = function (m, ...a) { return post.call(this, m?.type === "init" ? { ...m, fail: "birefnet-slow" } : m, ...a); }; }` });
    await g.go(`${base}/?ads=0`);
    await addPhotos(g, ["first"]);
    await allDone(g, 1, 90000);
    const e1 = await engineOf(g, '#grid > .card[aria-label^="first"]'); assert(e1 === "gpu-birefnet640", `ran on ${e1}`);
    assert(g.errors.some((x) => x.includes('"birefnet-slow-start"')), "no birefnet-slow-start report");
    const tier = await g.ev(`JSON.parse(localStorage.getItem("gb-gpu") || "{}").tier`); assert(tier === "birefnet640", `remembered ${tier}`);
    const n = g.errors.length;
    await g.go(`${base}/?ads=0`);
    await addPhotos(g, ["second"]);
    await allDone(g, 2, 60000);
    const e2 = await engineOf(g, '#grid > .card[aria-label^="second"]'); assert(e2 === "gpu-birefnet640", `the next visit ran on ${e2}`);
    assert(g.errors.length === n, "BiRefNet was tried again: " + g.errors.slice(n).join(" "));
    await g.close();
    return `${e1}, then ${e2}`;
  });

  const gen12 = `if (navigator.gpu) { const r = navigator.gpu.requestAdapter.bind(navigator.gpu); navigator.gpu.requestAdapter = async (o) => { const a = await r(o); if (a) Object.defineProperty(a, "info", { value: { vendor: "intel", architecture: "gen-12lp" } }); return a; }; }`;
  await check("gpu gate: Iris Xe starts on 640; a 👎 runs ISNet, the next photo 640 again", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    const c9 = await context(), g = await page(c9);
    await g.s("Page.addScriptToEvaluateOnNewDocument", { source: gen12 });
    await g.go(`${base}/?confetti=0`);
    await addPhotos(g, ["first"]);
    await allDone(g, 1, 60000);
    const n = g.votes.length;
    await click(g, "#grid > .card .rates > .rate:last-child");
    await g.until(`(() => { const c = document.querySelector("#grid > .card"), up = c.querySelector(".rate");
      return !c.classList.contains("working") && !up.disabled && up.style.visibility !== "hidden"; })()`, 60000, "the retry's result");
    assert(g.votes[n]?.engine === "gpu-birefnet640", "👎 vote " + JSON.stringify(g.votes[n]));
    const e1 = await engineOf(g); assert(e1 === "gpu", `the retry ran on ${e1}`);
    await addPhotos(g, ["after"]);
    await allDone(g, 2, 60000);
    const e2 = await engineOf(g, '#grid > .card[aria-label^="after"]'); assert(e2 === "gpu-birefnet640", `the next photo ran on ${e2}`);
    noErrors(g);
    await g.close();
    return `gpu-birefnet640, ${e1}, ${e2}`;
  });

  await check("gpu gate: 640 fails to start, ISNet on the GPU finishes", async () => {
    if (engine !== "gpu") return { skip: "no WebGPU with shader-f16 in this headless Chrome" };
    const c10 = await context(), g = await page(c10);
    await g.s("Page.addScriptToEvaluateOnNewDocument", { source: gen12 });
    await g.go(`${base}/?gpufail=birefnet640-init&confetti=0`);
    await addPhotos(g, ["first"]);
    await allDone(g, 1, 90000);
    const e = await engineOf(g); assert(e === "gpu", `ran on ${e}`);
    const r = g.errors.find((x) => x.includes('"birefnet-start-failed"')); assert(r?.includes('"engine":"gpu-birefnet640"'), "report: " + r);
    noErrors(g, [/birefnet-start-failed/]);
    await g.close();
    return e;
  });

  // Other languages: a browser set to German gets the page in German from the first paint, with no layout shift.
  await check("i18n: a German browser gets German, from the first paint", async () => {
    const c = await context(), d = await page(c, { w: 390, h: 844, mobile: true, lang: "de-DE,de;q=0.9,en;q=0.8" });
    // What the first frame that holds the hero's line shows (animation frames run just before painting).
    await d.s("Page.addScriptToEvaluateOnNewDocument", { source: `requestAnimationFrame(function f() { const h = document.querySelector("#hero .sub"); if (h) window.__firstSub = h.textContent; else requestAnimationFrame(f); });` });
    await d.go(base + "/?confetti=0");
    const st = await d.ev(`({ lang: document.documentElement.lang, h1: document.querySelector("h1").textContent, pick: document.getElementById("pick").textContent,
      paste: document.getElementById("paste").textContent, alt: document.querySelector(".foot a").getAttribute("href"), title: document.title, langs: navigator.languages.join() })`);
    assert(st.lang === "de", `lang ${st.lang} (navigator.languages ${st.langs})`);
    assert(st.h1 === "Tschüss,Hintergrund." && st.pick === "Fotos wählen" && st.paste === "Einfügen", `not German: ${st.h1} / ${st.pick} / ${st.paste}`);
    assert(st.alt === "de/remove-bg-alternative/", "footer link goes to " + st.alt);
    assert(/^Hintergrund entfernen/.test(st.title), "title " + st.title);
    const first = await d.ev("window.__firstSub");
    assert(first && /Gerät/.test(first), "the parser showed this before the German: " + first);
    await sleep(500);
    const cls = (await d.ev("window.__ls")).reduce((a, b) => a + b, 0);
    assert(cls < 0.001, `layout shift on load: ${cls.toFixed(4)}`);
    await addPhotos(d, ["eins"]);
    await allDone(d, 1, 120000);
    const card = await d.ev(`({ dl: document.querySelector("#grid > .card .dl").getAttribute("aria-label"), x: document.querySelector("#grid > .card .x").title,
      w: document.querySelector("#grid > .card .dl").getBoundingClientRect().width, wide: document.documentElement.scrollWidth > innerWidth + 1 })`);
    assert(card.dl === "Speichern" && card.x === "Entfernen", `card not German: ${card.dl} / ${card.x}`);
    assert(card.w >= 40 && !card.wide, `Download ${card.w} px wide, page wider than the screen: ${card.wide}`);
    noErrors(d); await cspClean(d);
    await d.close();
    // English first in the list stays English; ?lang= overrides (for testing).
    const e = await page(c, { lang: "en-US,de;q=0.9" });
    await e.go(base + "/");
    assert(await e.ev(`document.documentElement.lang === "en" && document.getElementById("pick").textContent === "Choose photos"`), "en-US, de: not English");
    await e.go(base + "/?lang=pt-BR");
    assert(await e.ev(`document.documentElement.lang === "pt-BR" && document.getElementById("pick").textContent === "Escolher fotos"`), "?lang=pt-BR: not Portuguese");
    await e.close();
  });

  // Text pages.
  await check("pages: unknown path gives the 404 page", async () => {
    for (const path of ["/no-such-page", "/a/b/c.png"]) {
      const r = await fetch(base + path), t = await r.text();
      assert(r.status === 404, `${path}: status ${r.status}`);
      assert(/This page said goodbye/.test(t), `${path}: not the 404 page`);
    }
    const r = await fetch(base + "/share", { redirect: "manual" });
    assert(r.status === 303 && r.headers.get("location") === "/", "/share does not send to the app");
  });
  await check("pages: SEO and 404 pages load clean, in Nunito", async () => {
    for (const path of ["/remove-bg-alternative/", "/how-to-remove-background/", "/bulk-background-remover/", "/remove-background-from-gif/", ...ENGLISH_ONLY, ...TRANSLATED, "/no-such-page", "/"]) {
      const r = await fetch(base + path);
      assert(r.status === (path === "/no-such-page" ? 404 : 200), `${path}: status ${r.status}`);
      if (/\/.+\/$/.test(path)) assert(/script-src 'none'/.test(r.headers.get("content-security-policy") || ""), `${path}: CSP missing`);
      // A first visit each (fresh context, empty cache, 150 ms latency): font-display: optional shows the fallback font
      // unless the font is preloaded.
      const c4 = await context(), s = await page(c4, { w: 390, h: 844, mobile: true });
      await s.s("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: -1, uploadThroughput: -1 }); // a real connection
      await s.go(base + path);
      await sleep(300);
      const info = await s.ev(`({ h1: document.querySelector("h1")?.textContent || "", css: [...document.styleSheets].some((x) => { try { return x.cssRules.length > 0; } catch { return false; } }),
        wide: document.documentElement.scrollWidth > innerWidth + 1 })`);
      assert(info.h1 && info.css, `${path}: no heading or no styles`);
      assert(!info.wide, `${path}: scrolls sideways at 390 px`);
      // The font the heading is actually drawn in (document.fonts says "loaded" even when the page kept the fallback).
      await s.s("DOM.enable"); await s.s("CSS.enable");
      const { root: doc } = await s.s("DOM.getDocument", {}), { nodeId } = await s.s("DOM.querySelector", { nodeId: doc.nodeId, selector: "h1" });
      const { fonts } = await s.s("CSS.getPlatformFontsForNode", { nodeId });
      assert(fonts.some((f) => /nunito/i.test(f.familyName)), `${path}: first visit draws the heading in ${fonts.map((f) => f.familyName).join(", ")}, not Nunito`);
      noErrors(s, path === "/no-such-page" ? [/404/] : []); await cspClean(s);
      await s.close();
    }
    const t = await (await fetch(base + "/")).text();
    assert(/<title>[^<]{10,}/.test(t) && /name="description"/.test(t), "home page has no title/description");
  });
  await check("pages: translations link each other (hreflang, canonical, sitemap)", async () => {
    const sitemap = await (await fetch(base + "/sitemap.xml")).text();
    for (const path of ["/remove-bg-alternative/", "/how-to-remove-background/", "/bulk-background-remover/", "/remove-background-from-gif/", ...ENGLISH_ONLY, ...TRANSLATED]) {
      const t = await (await fetch(base + path)).text();
      const canon = t.match(/<link rel="canonical" href="([^"]+)"/)?.[1] || "";
      assert(canon.endsWith(path), `${path}: canonical ${canon}`);
      assert(!t.includes("%HREFLANG%") && !t.includes("%SITE%"), `${path}: a build placeholder is left`);
      assert(sitemap.includes(path + "</loc>"), `${path}: not in the sitemap`);
      const alts = [...t.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"/g)].map((m) => [m[1], new URL(m[2]).pathname]);
      if (ENGLISH_ONLY.includes(path)) { assert(!alts.length, `${path}: hreflang for translations that don't exist`); continue; }
      const slug = path.split("/").at(-2);
      assert(alts.length === 7 && alts.find(([l]) => l === "x-default")?.[1] === `/${slug}/`, `${path}: hreflang ${JSON.stringify(alts)}`);
      const lang = t.match(/<html lang="([^"]+)"/)[1];
      assert(alts.find(([l]) => l === lang)?.[1] === path, `${path}: lang ${lang} doesn't match its hreflang`);
      assert(sitemap.includes(path + "</loc>"), `${path}: not in the sitemap`);
      if (path !== `/${slug}/`) { const words = t.replace(/<script[\s\S]*?<\/script>|<[^>]+>/g, " ").match(/\b(the|your|and|with)\b/gi); assert(!words, `${path}: English words left: ${words?.slice(0, 5)}`); }
    }
  });
} catch (e) {
  report("harness", "FAIL", 0, e?.stack?.split("\n").slice(0, 3).join(" ") || String(e));
} finally {
  const fails = results.filter((r) => r.status === "FAIL").length;
  const pass = results.filter((r) => r.status === "PASS").length, skip = results.filter((r) => r.status === "SKIP").length;
  console.log(`\n${pass} passed, ${fails} failed${skip ? `, ${skip} skipped` : ""} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  try { browser?.ws.close(); } catch {}
  cleanup();
  process.exit(fails ? 1 : 0);
}

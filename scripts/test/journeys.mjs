// Journeys (docs/test-plan.md, step 1): seeded random sequences of real actions, fast and out of order, with the page
// checked after every step. The smoke suite checks each feature once, calmly; Kevin finds bugs by using the page the
// way people do (2026-11-30: X on several photos in a row, the last X, a product swap mid-row).
//
//   node scripts/test/journeys.mjs                 build, then 12 journeys (about 8 minutes)
//   node scripts/test/journeys.mjs --no-build      reuse dist/
//   JOURNEYS=30 STEPS=20 node scripts/test/journeys.mjs
//   SEED=1234 node scripts/test/journeys.mjs       replay one journey (a failure prints its seed)
//
// Exit code 1 when any journey breaks an invariant. A failure prints the steps so far, what broke, and a screenshot.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sleep, assert, run, cleanup, freePort, startChrome, context, page, addPhotos, LAYOUT, KEPT } from "./harness.mjs";

const N = +(process.env.JOURNEYS || 12), STEPS = +(process.env.STEPS || 14), ONE = process.env.SEED;
const OUT = join(tmpdir(), "goodbye-journeys"); mkdirSync(OUT, { recursive: true });

// A small seeded random generator (mulberry32): the same seed replays the same journey.
function rng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n) => Math.floor(next() * n), pick: (l) => l[Math.floor(next() * l.length)] };
}

const SIZES = [
  { name: "computer", w: 1280, h: 800 },
  { name: "laptop", w: 1024, h: 640 },
  { name: "phone", w: 390, h: 844, mobile: true },
  { name: "phone on its side", w: 844, h: 390, mobile: true },
];
// Waits after an action: at once, a tap later, around QUIP_AFTER (0.7 s), a beat, past UNDO_MS (5 s).
const WAITS = [0, 0, 100, 100, 700, 1500, 5600];

/* ---------- what must hold, in the page ---------- */
// At every moment (no waiting): returns the problems.
const ALWAYS = `(() => {
  const bad = [], g = document.getElementById("grid"), b = document.body;
  if (b.classList.contains("restoring")) return bad;
  const cards = [...g.querySelectorAll(":scope > .card")];
  // The empty page shows only when no photo and no held Undo is left (2026-11-30: the last X brought it back).
  if (cards.length && !b.classList.contains("has-work")) bad.push("empty page shown with " + cards.length + " card(s) in the grid");
  // Each removed photo's cell holds exactly one Undo, and no Undo is anywhere else.
  for (const c of g.querySelectorAll(":scope > .card.gone:not(.leaving)")) if (c.querySelectorAll(".undo").length !== 1) bad.push("a held cell with " + c.querySelectorAll(".undo").length + " Undo buttons");
  for (const u of document.querySelectorAll(".undo")) if (u.id !== "undo" && !u.closest("#grid > .card.gone")) bad.push("an Undo outside a held cell");
  if (!document.getElementById("undo")?.hidden) bad.push("the Undo template is showing");
  // Focus never sits inside something inert (a held cell's photo or bar).
  const a = document.activeElement; if (a && a !== b && a.closest("[inert]")) bad.push("focus inside an inert element: " + a.className);
  return bad;
})()`;
// Once things settle (retried for a few seconds): returns the problems.
const SETTLED = `(async () => {
  const bad = [...${ALWAYS}];
  const g = document.getElementById("grid"), photos = [...g.querySelectorAll(":scope > .card:not(.gone)")];
  // Download all says what is on screen.
  const all = document.getElementById("all"), done = photos.filter((c) => !c.querySelector(".dl").disabled && !c.classList.contains("failed")).length;
  const live = photos.filter((c) => !c.classList.contains("failed")).length;
  if (!document.getElementById("tools").hidden && getComputedStyle(all).visibility !== "hidden") {
    const t = all.textContent.trim(), want = done < live ? done + " of " + live + " done" : "Download all (" + done + ")";
    if (!all.hasAttribute("aria-busy") && t !== want) bad.push("Download all says \\"" + t + "\\", expected \\"" + want + "\\"");
  }
  // What is kept for the next visit is what is on screen (removed photos go at once, Undo writes them back).
  const kept = await ${KEPT};
  const on = photos.map((c) => c.getAttribute("aria-label")).sort().join(" | "), saved = kept.map((k) => k.name).sort().join(" | ");
  if (on !== saved) bad.push("kept " + (saved || "nothing") + " but showing " + (on || "nothing"));
  bad.push(...${LAYOUT});
  return [...new Set(bad)];
})()`;

/* ---------- actions ---------- */
let added = 0;
const inPage = (p, fn) => p.ev(`(${fn})()`);
const ACTIONS = [
  { name: "add 1", w: 3, can: (s) => s.photos < 12, do: (p) => addPhotos(p, ["j" + ++added]) },
  { name: "add 3", w: 2, can: (s) => s.photos < 10, do: (p) => addPhotos(p, ["j" + ++added, "j" + ++added, "j" + ++added]) },
  { name: "add 6", w: 1, can: (s) => s.photos < 7, do: (p) => addPhotos(p, Array.from({ length: 6 }, () => "j" + ++added)) },
  { name: "X a photo", w: 5, can: (s) => s.photos > 0, do: (p, r) => inPage(p, `() => { const c = [...document.querySelectorAll("#grid > .card:not(.gone) .x")]; c[${r.next()} * c.length | 0].click(); }`) },
  { name: "X the first photo twice fast", w: 1, can: (s) => s.photos > 1, do: (p) => inPage(p, `() => { document.querySelector("#grid > .card:not(.gone) .x").click(); document.querySelector("#grid > .card:not(.gone) .x")?.click(); }`) },
  { name: "Undo", w: 3, can: (s) => s.held > 0, do: (p, r) => inPage(p, `() => { const u = [...document.querySelectorAll("#grid > .card.gone:not(.leaving) .undo button")]; u[${r.next()} * u.length | 0]?.click(); }`) },
  { name: "Cmd+Z", w: 2, can: () => true, do: (p) => p.s("Input.dispatchKeyEvent", { type: "keyDown", key: "z", code: "KeyZ", modifiers: 4, windowsVirtualKeyCode: 90 }).then(() => p.s("Input.dispatchKeyEvent", { type: "keyUp", key: "z", code: "KeyZ", modifiers: 4, windowsVirtualKeyCode: 90 })) },
  { name: "Escape on an Undo", w: 1, can: (s) => s.held > 0, do: (p) => inPage(p, `() => { const u = document.querySelector("#grid > .card.gone:not(.leaving) .undo button"); u?.focus(); u?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }`) },
  { name: "👍", w: 1, can: (s) => s.done > 0, do: (p, r) => inPage(p, `() => { const c = [...document.querySelectorAll("#grid > .card:not(.gone) .rate:first-child:not([disabled])")].filter((b) => b.style.visibility !== "hidden"); c[${r.next()} * c.length | 0]?.click(); }`) },
  { name: "👎", w: 2, can: (s) => s.done > 0, do: (p, r) => inPage(p, `() => { const c = [...document.querySelectorAll("#grid > .card:not(.gone) .rate:last-child:not([disabled])")].filter((b) => b.style.visibility !== "hidden"); c[${r.next()} * c.length | 0]?.click(); }`) },
  { name: "Download", w: 1, can: (s) => s.done > 0, do: (p) => inPage(p, `() => { const d = [...document.querySelectorAll("#grid > .card:not(.gone) .dl:not(:disabled)")]; d[0]?.click(); }`) },
  { name: "Download all", w: 1, can: (s) => s.done > 1, do: (p) => inPage(p, `() => { const a = document.getElementById("all"); if (!a.disabled) a.click(); }`) },
  { name: "reload", w: 1, can: (s) => s.photos > 0, do: (p) => p.reload() },
  { name: "turn or resize", w: 2, can: () => true, do: (p, r, j) => { const m = j.size.mobile; if (m) { [j.w, j.h] = [j.h, j.w]; } else { j.w = 700 + r.int(900); j.h = 480 + r.int(500); } return p.s("Emulation.setDeviceMetricsOverride", { width: j.w, height: j.h, deviceScaleFactor: m ? 3 : 1, mobile: !!m }); } },
];
const stateOf = (p) => p.ev(`({ photos: document.querySelectorAll("#grid > .card:not(.gone)").length, held: document.querySelectorAll("#grid > .card.gone:not(.leaving)").length,
  done: [...document.querySelectorAll("#grid > .card:not(.gone) .dl")].filter((d) => !d.disabled).length })`);

/* ---------- one journey ---------- */
async function journey(seed, base) {
  const r = rng(seed), size = SIZES[seed % SIZES.length], dark = r.next() < 0.5;
  const j = { size, w: size.w, h: size.h }, trail = [];
  const ctx = await context(), p = await page(ctx, { w: size.w, h: size.h, mobile: !!size.mobile, dark });
  if (size.mobile) await p.s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  const fail = async (what) => {
    const shot = join(OUT, `seed-${seed}.png`);
    try { const { data } = await p.s("Page.captureScreenshot", { format: "png" }); writeFileSync(shot, Buffer.from(data, "base64")); } catch {}
    throw new Error(`${what}\n      steps: ${trail.join(" → ")}\n      screenshot: ${shot}\n      replay: SEED=${seed} node scripts/test/journeys.mjs --no-build`);
  };
  const settled = async (what) => {
    let bad = [];
    for (let i = 0; i < 25; i++) { bad = await p.ev(SETTLED).catch((e) => ["page: " + e.message]); if (!bad.length) return; await sleep(200); }
    await fail(`${what}: ${bad.slice(0, 4).join("; ")}`);
  };
  try {
    await p.go(`${base}/?adtest=1&adpartner=zazzle&confetti=0`);
    for (let k = 0; k < STEPS; k++) {
      const s = await stateOf(p), can = ACTIONS.filter((a) => a.can(s));
      let x = r.next() * can.reduce((t, a) => t + a.w, 0), a = can[0];
      for (const c of can) { if ((x -= c.w) < 0) { a = c; break; } }
      const wait = r.pick(WAITS);
      trail.push(`${a.name}${wait ? ` +${wait}ms` : ""}`);
      await a.do(p, r, j);
      // Watched through the wait: what must hold at every moment.
      const end = Date.now() + wait;
      do {
        const bad = await p.ev(ALWAYS).catch(() => []);
        if (bad.length) await fail(bad.join("; "));
        await sleep(50);
      } while (Date.now() < end);
      if (p.errors.length) await fail("error in the page: " + p.errors.slice(0, 3).join(" | "));
      if (wait >= 1500) await settled("after " + a.name);
    }
    // The end: everything finishes, every held Undo runs out, and the page agrees with itself.
    await p.until(`![...document.querySelectorAll("#grid > .card")].some((c) => c.classList.contains("working") || c.classList.contains("queued"))`, 90000, "every photo finished").catch((e) => fail(e.message));
    await sleep(6500);
    const left = await p.ev(`document.querySelectorAll("#grid > .card.gone").length`);
    if (left) await fail(left + " held cell(s) still there 6.5 s after the last step");
    await settled("at the end");
    if (p.errors.length) await fail("error in the page: " + p.errors.slice(0, 3).join(" | "));
    return `${size.name}${dark ? ", dark" : ""}: ${trail.length} steps`;
  } finally { await p.close().catch(() => {}); }
}

/* ---------- run ---------- */
let failed = 0;
try {
  if (!process.argv.includes("--no-build")) {
    const b = run(process.execPath, ["scripts/build.mjs"], { stdio: ["ignore", "ignore", "inherit"] });
    if (await new Promise((ok) => b.on("exit", ok))) { console.log("FAIL  build"); process.exit(1); }
  }
  const port = await freePort();
  run(process.execPath, ["scripts/serve.mjs"], { env: { PORT: String(port) } });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + "/version.txt"); break; } catch { await sleep(100); } }
  await startChrome();
  const seeds = ONE ? [+ONE] : Array.from({ length: N }, (_, i) => (Date.now() % 100000) + i * 7919);
  for (const seed of seeds) {
    const s = Date.now();
    try { console.log(`PASS  journey ${seed} (${((Date.now() - s) / 1000).toFixed(0)} s)  ${await journey(seed, base)}`.replace(/\(0 s\)/, `(${((Date.now() - s) / 1000).toFixed(0)} s)`)); }
    catch (e) { failed++; console.log(`FAIL  journey ${seed} (${((Date.now() - s) / 1000).toFixed(0)} s)  ${e.message}`); }
  }
  console.log(`${seeds.length - failed} passed, ${failed} failed`);
} finally { cleanup(); }
process.exit(failed ? 1 : 0);

# Test plan: find the bugs Kevin keeps finding

Kevin, 2026-11-30: "I'm finding bad UX or straight-up bugs every time I use this." The smoke suite checks that each
feature works once, in a calm order, at a few sizes. What it misses comes from how people actually use the page:
fast, out of order, several things at once, and with eyes on motion.

## What slipped through (2026-11-30), by kind

| Kind | Found by Kevin | Why the smoke suite missed it |
|---|---|---|
| Sequences | X on several photos in a row ended the others' Undo; X on the last brought the empty page back | Each check does one action, then waits |
| State after time | An ad card that changed product (every 4 s) left the centred row | No check waited for the swap |
| Motion | Progress bar jumped; quips and light hopped card to card twice a second; Undo's end jumped | Checks look at end states, never at what moved and how often |
| Environment | An ad blocker left an empty cell beside the photo | No check ran with ads hidden |
| Looks | Sticker and shirt didn't read as the product; pale prints | No one looked at product renders with real photos |
| Hand-off | Zazzle opened the mug on its blank side | Only the link was checked, not what Zazzle shows |

Each of these is a class, not a one-off. The plan covers each class.

## 1. Sequences: a journey runner with invariants (automated)

**Built 2026-11-30** (`npm run test:journeys`, `scripts/test/journeys.mjs`; helpers shared with the smoke suite in
`scripts/test/harness.mjs`). First version: 14 actions, 4 sizes, light and dark; checks the empty page, held cells,
focus, Download all's text, IndexedDB against the screen, and the `LAYOUT` audit. Proven by putting back the last-X
bug: 3 of 6 journeys failed on it. Not yet: GIFs, broken files, paste, product clicks, offline, hidden tab.

A new `scripts/test/journeys.mjs`: random but seeded sequences of real actions, with the page checked after every
step and on every frame in between.

- **Actions:** add 1, 3 or 12 photos (generated, plus a GIF and a broken file); X; Undo; Cmd+Z; Escape; 👍; 👎; a
  second 👎; Download; Download all; click a product card (navigation stopped); paste; reload mid-batch; turn the
  phone; resize; switch tab away and back; go offline. Timing: at once, 100 ms, 700 ms (around `QUIP_AFTER`), 5 s
  (around `UNDO_MS`), during a batch and after.
- **Invariants, checked after every step:** the `LAYOUT` audit; the empty page shows only when there are no photos
  and no held Undo; every photo in `items` has exactly one card; card count + held cells + ad cells = grid cells;
  the count on Download all matches what's done; nothing in IndexedDB that isn't on screen (after Undo time) and
  nothing on screen missing from it; focus is never on `body` after a keyboard action; no script error or crash
  report.
- **Runs:** 50 seeded journeys at computer, phone and phone-on-its-side sizes, light and dark; a failing seed is
  printed so it can be replayed. About 10 minutes; run before risky pushes and nightly in the twice-daily check.
- Every bug Kevin finds becomes a fixed journey (as `removal: several in a row each keep their Undo` did).

## 2. Motion: a jitter audit (automated)

Record every visible change while a journey runs (MutationObserver, `PerformanceObserver` for layout shifts,
`getAnimations()`), then flag:

- **Flashes:** text or an element that appears and disappears within 500 ms (the hopping quips).
- **Jumps:** an element that moves or resizes with no transition (the Undo end, the progress steps); allowed only for
  layout that follows the window size.
- **Busy screens:** more than 3 separate places changing within one second while the person does nothing.
- **Layout shifts** during an interaction, not only on load (CLS counts only the first 500 ms after input).
- Same counts at 6x CPU throttling and with `prefers-reduced-motion` (where nothing may animate).

The audit prints a timeline per journey; the thresholds fail the run.

## 3. Environments (automated)

Run the smoke suite and the journeys again with: ad cards hidden (`.adcard { display: none }`, as an ad blocker
does); `/go/` blocked; no WebGPU (CPU engine); WebGPU that fails (`?gpufail=run`); offline after the first photo;
storage refused (private window); slow network for the model (20 Mbps); each of the six languages; 200% text zoom.

## 4. Looks: a contact sheet reviewed by eye

`scripts/shoot.mjs` grows a `--sheet` mode: every state worth seeing, rendered with the CC0 launch photos (a corgi, a
cat, a car, a teapot) plus a portrait and a child on a bike, each at computer and phone sizes, light and dark, as one
page of screenshots:

- each of the 8 products with each photo (sticker, shirt, mug, tote, ornament, phone case, pillow, keychain);
- each card state: waiting, working, done, failed, 👎 retry, held for Undo, GIF;
- the empty page, one photo, 4, 12, with and without ads, Download all as progress and as button.

Claude reviews the sheet against a fixed list (does each product read as that product, are colours true, does
anything overlap, is anything cut off, is the spacing even) and publishes it as a private page for Kevin. After any
change to `render3d.js` or the card layout, the sheet is redone and compared with the last one.

## 5. Hand-offs (semi-automated)

For each Zazzle template: open the create link with a real cut-out, screenshot the first view and every thumbnail,
check that the image is on the side shown first and not cut off. Redo whenever a template changes and once a month
(Zazzle changes its pages).

## 6. Real devices (Kevin, 10 minutes)

What no emulator covers, as a short script Kevin runs on his iPhone and Mac before a launch: add 10 photos from the
camera roll; X three in a row, Undo one; turn the phone mid-batch; long-press save; Download all and the share sheet;
click a product card and look at the Zazzle page; leave the tab for a minute and come back.

## Order of work

1. Journeys with invariants (section 1): the most bugs per hour, since most of today's were sequences.
2. Motion audit (section 2), on the same runner.
3. Contact sheet (section 4) and the product renders it shows up.
4. Environments (section 3), mostly configuration of 1 and 2.
5. Hand-offs and the device script (sections 5 and 6).

Each step: build it, run it, fix what it finds (smallest fix, a regression check for each), push, then report what was
found and fixed.

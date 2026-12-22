# BiRefNet 640 on the GPU (2026-12-22)

**Why:** from 9 to 22 December, first results from ISNet on the GPU got 13 👎 and no 👍; BiRefNet 640 (CPU) got 11 👍 and 8 👎.
On 923 photos with real masks: IoU 0.948 (640) against 0.894 (ISNet) (`docs/platforms-and-phone-model.md`).

## Measured (M5 Pro, 8 to 12 real photos; `engine.js` driven directly)

| | ISNet | BiRefNet 640 | BiRefNet 1024 |
|---|---|---|---|
| Chrome: a photo | 96 ms | 135 ms | 295 ms |
| Chrome: start after the download | 0.5 s | 1.1 s | 2.0 s |
| Chrome: GPU process memory, peak over idle | +1.2 GB | +2.0 GB | +2.7 GB |
| Firefox: a photo | 0.39 s | 0.58 s | 1.3 s |
| Firefox: start after the download | 0.9 s | 1.7 s | 3.5 s |

- The 640 export runs on WebGPU as it is. GPU and CPU masks differ by 0.0003 or less on average, so its quality scores carry over.
- **Firefox:** BiRefNet, both sizes, failed at every start with the same error as visitors' reports (`buffer_manager.cc:571`).
  Two shader compiler bugs: `bitcast<vec2<f16>>(x)[0]` in Pad, and aliases of one array type counted as different types
  in Concat with 5 dimensions or more (this one seen on Metal). `firefoxShader` in `engine.js` rewrites both. Masks
  match Chrome's (0.0006 or less). Drop it once Firefox or ONNX Runtime fixes them.

## Who gets it

| | Was | Now |
|---|---|---|
| Firefox on computers | ISNet | 640 |
| Intel gen-12lp (Iris Xe) | ISNet | 640 |
| BiRefNet 1024 too slow (start over 10 s, first photo over 2 s) on a computer | ISNet | 640 |
| BiRefNet 1024 failed (error, out of memory, hang) | ISNet | ISNet |
| `deviceMemory` under 8, Intel gen-9 and older, Android | ISNet | ISNet (memory; ISNet itself timed out once on gen-9) |

640 steps down to ISNet on the GPU when it fails or its start takes over 10 s. A 👎 on its result runs ISNet on the whole
photo, as on the CPU engine (640 loses thin legs and cables). Browsers that already remember `isnet` keep it for up to 30 days.

## Not known

Only an M5 Pro was tested. Windows (Firefox, Iris Xe, slow starts) is the point of the change and is untested: watch
`birefnet-*` reports with engine `gpu-birefnet640`, and 👍 👎 on `gpu-birefnet640` against `gpu`.
Firefox needs a window: Playwright's headless Firefox has no WebGPU adapter, so the suites don't cover it.

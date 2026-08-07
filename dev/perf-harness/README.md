# Canvas performance baseline

Run from the repository root:

```powershell
node dev/perf-harness/test-canvas-perf.js
```

Optional controls:

```powershell
node dev/perf-harness/test-canvas-perf.js --counts=1000,5000,10000 --samples=7 --port=5207 --debug-port=9457
```

The harness launches the Phase 1 app in headless Chrome (Edge is the fallback)
with a fresh temporary `--user-data-dir`. It creates rectangle-only scenes and
reports median plus min/max/p95 data (full data is on the `RESULT_JSON` line)
for:

- worst-case `App.hitTest()` miss, which scans every object;
- idle `pointermove` dispatch through the real canvas listener;
- rectangle-drag `pointermove` with magnetic snapping, which scans all object
  bounds on every event;
- direct `App._render()` frames using the browser's real 2D canvas context.

This is a controlled main-thread microbenchmark, not an end-to-end frame-rate
test. Direct render timing excludes `requestAnimationFrame` queueing and screen
composition. Headless browser graphics and rectangle-only scenes do not model
every annotation kind or a visible Electron window. Compare changes on the same
machine with similar background load.

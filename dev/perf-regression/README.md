# Performance regression checks

Run from the repository root:

```powershell
node dev/perf-regression/test-perf-regression.mjs
```

The harness verifies the select-tool pointer-move redraw contract, canvas
resize no-op behavior, and `Scene.byId()` index synchronization. It also prints
a non-gating same-process comparison of linear and indexed id lookup time.

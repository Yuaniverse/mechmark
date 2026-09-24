# MechMark QA regression

Runs the seven bug regressions recorded in `QA-REPORT-2026-07-22.md`, plus the
independent line-width bucket regression.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File dev/qa-regression/run-regression.ps1
```

Coverage:

- Node: BUG-001 export bounds plus `renderToCanvas()` sizing integration,
  Balloon reset API support, width-bucket API support, and BUG-004 Scene history
  notification.
- Headless Chromium: BUG-002, BUG-003, BUG-005, BUG-006, BUG-007, and
  REG-WIDTH-BUCKETS (five independent buckets, mixed selection, new document,
  and restart defaults).

The UI runner performs DOM reconnaissance after `networkidle`, uses an isolated
temporary Chromium profile, and removes it on exit. Screenshots are written only
to the OS temporary directory and are retained only when a UI case fails.

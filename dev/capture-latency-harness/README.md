# Capture latency validation

## Implementation

Normal Windows captures use `electron/native-capture.js` and a persistent PowerShell helper calling GDI BitBlt. Frames are fresh opaque BGRA, sent over binary stdio; no screenshot files or periodic full-screen capture. Electron DIP rectangles are converted with `screen.dipToScreenRect`. Output remains native resolution; only the dimmed preview uses JPEG.

`截圖預熱` keeps the helper available (one discarded pixel at warm-up). With prewarm off the helper is stopped, starts on demand, and closes after 30 seconds idle. First helper start takes about 2–3 seconds here. Failure uses Electron and a 60-second native retry cooldown; the helper timeout is 8 seconds. Setting process-local `MECHMARK_CAPTURE_BACKEND=electron` forces the old path for comparisons. Do not change a global environment variable.

Direct long captures retain Electron. Switching a normal capture to L resolves its Electron screen id lazily. Stale async source lookups are rejected by session and shot identity.

PowerShell cannot open `app.asar`: package.json explicitly unpacks `electron/native-capture.ps1`; the JS wrapper resolves the unpacked location. No execution-policy override or package installation.

## Tests (2026-09-23)

- `benchmark.cjs`: real two-display capture/preview encode comparison, no overlay timing.
- `e2e.mjs`: real app, isolated userData, both overlays painted, cancel, repeat, visible main, 25-second idle. The request timestamp is injected at the capture entry point, NOT an actual OS hotkey measurement. Renderer image decode + two animation frames is a paint acknowledgement, not physical display presentation proof.
- `quality.cjs`: real color fixtures on both displays (1920×1200 at 150%, 1920×1080 at 100%). Native size, BGRA/alpha, known colors, crop/PNG roundtrip, fresh changed image, concurrent guard, invalid rectangle, interruption, restart and prewarm toggle PASS. Repeat against JS imported from built app.asar PASS.
- `integration.mjs`: native normal → L long capture and direct long capture, video dimensions, first stitched frame, cancellation/stream release PASS. Prewarm off cold start PASS. Interrupt helper during a capture → actual Electron fallback PASS.
- Existing 28 robustness scenarios and 15 overlay integration scenarios PASS.
- Existing `test-scroll-stitch.js`: functional assertions through scenario 22 PASS; performance assertion FAILED twice (17.79 ms / 16.83 ms vs <10 ms). This harness loads the existing stitching engine, not the new capture module. Do not claim the whole test suite passes; do not loosen its limit to hide failure.

Earlier controlled E2E paint acknowledgements, both screens:

| State | Electron | Windows |
|---|---:|---:|
| Hidden, first after warm-up | 922 ms | 319 ms |
| Hidden, repeated | 875 ms | 195 ms |
| Main visible (hide settle included) | 1058 ms | 415 ms |
| Idle 25 seconds | 800 ms | 280 ms |

Later integration run native warm capture: 519 ms. These numbers vary with machine load, not a latency guarantee.

## Running

Use installed local Electron. Set `MECHMARK_USER_DATA` to a unique temporary directory for e2e/integration, so the installed MechMark and its settings are untouched. Spawn with redirected logs and wait for process exit. Avoid top-level await of app.whenReady() in an ESM Electron entry: it blocks app readiness. Fixtures briefly occupy the screens. Tests cancel instead of committing to preserve the clipboard.

Directory-only package validated with local electron-builder and local Electron distribution; no installer made. Built exe, archive and unpacked PS1 size/timestamp were checked. Generated logs, fixtures and package-check output are ignored.

## Still requires human acceptance

Actual hotkey, CAD/GPU-rendered content, drawing clarity and no self-window capture; scrolling real documents end to end. HDR, remote desktop, monitor disconnect/rearrangement, negative monitor coordinates and 125%/200% were not exercised. GDI returning an image does not guarantee unsupported/protected surfaces are visually correct; fallback handles errors, not every possible black image.

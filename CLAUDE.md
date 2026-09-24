# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

MechMark is a Windows desktop annotation tool for mechanical engineers. Engineers take screenshots of CAD drawings and annotate them with engineering-grade dimension markings (linear, angular, radius/diameter) before pasting into reports or email. The core differentiation is producing ISO-correct dimension annotations in one gesture, not four steps.

The codebase is implemented in two layers:
1. **Phase 1 — web canvas engine** (`src/`, `index.html`): pure ES-module, no bundler, runs standalone in a browser for rapid iteration.
2. **Phase 2 — Electron shell** (`electron/`): wraps the unchanged canvas engine in a desktop window, adds global hotkey capture, system tray, and a custom `app://` protocol.

## Commands

```bash
# Run as a web app in the browser (Phase 1 dev — fastest iteration)
npm run dev        # serves on http://localhost:5174

# Run as the Electron desktop app (Phase 2)
npm run app        # electron .

# Build a distributable Windows installer / portable exe
npm run dist       # electron-builder --win

# If the nsis target dies with `spawn EPERM` in computeScriptAndSignUninstaller:
# endpoint protection (Cortex XDR / Trend Micro on the WNC build machine) is blocking
# execution of the freshly-compiled uninstaller stub under %LOCALAPPDATA%\Temp.
# Moving electron-builder's temp dir off that path is enough to get through:
APP_BUILDER_TMP_DIR="<repo>\.build-tmp" npx electron-builder --win
```

### Packaging on the WNC build machine (state as of 2026-08-21 13:54)

Plain `npm run dist` works again — full run (download → nsis → portable) verified at
13:53–13:54 on 2026-08-21, producing `MechMark Setup 0.1.9.exe` (67.6 MB) and
`MechMark Portable 0.1.9.exe` (67.4 MB). Use it as the default.

**Fallback command when the Electron download fails** (skips all downloads):
```powershell
npx electron-builder --win "-c.electronDist=node_modules/electron/dist"
```
The `-c.xxx=yyy` argument must be wrapped in double quotes in PowerShell, otherwise it is
split into `-c` + value and electron-builder treats the value as a config file path
(ENOENT). Append ` portable` before the `-c` flag to build the portable target only.

Two blockers dominated 2026-07-30 → 2026-08-21; both are currently clear, but they are
environmental, not code, so expect them to come back:

1. **Electron zip download** — `Client network socket disconnected before secure TLS
   connection was established` during packaging. The corporate firewall resets the TLS
   handshake to `release-assets.githubusercontent.com`; `registry.npmmirror.com` is also
   blocked, so `ELECTRON_BUILDER_BINARIES_MIRROR` does not help. **Intermittent** — on
   2026-08-21 it failed at 10:53 and 13:42 but succeeded at 10:52 and 13:53. Workaround
   is the `-c.electronDist` fallback above.
2. **nsis target** — `NsisTarget.computeScriptAndSignUninstaller` → `spawn EPERM`, i.e.
   endpoint protection (Trend Micro Apex One / Cortex XDR) refusing to *execute* the
   freshly compiled uninstaller stub. Creating and signing new exes was never blocked,
   only executing them, which is why the `portable` target kept working throughout.
   `APP_BUILDER_TMP_DIR=<repo>\.build-tmp` did **not** help.

   **Correlates with machine uptime, not with any policy change.** IT confirmed they
   changed nothing. Boot history vs build history on this machine:
   | boot | build attempt | uptime | result |
   |---|---|---|---|
   | 2026-07-31 09:58 | 2026-08-14 | ~14 d | EPERM |
   | 2026-08-17 09:32 | 2026-08-17 11:43 | ~2 h | OK (Setup + Portable) |
   | — | 2026-08-21 10:56 / 11:31 | ~4 d | EPERM |
   | 2026-08-21 11:45 | 2026-08-21 13:50 → 13:54 | ~2 h | OK (repeated 3×) |

   Direct reproducer that tracks the same state: copy the cached
   `%LOCALAPPDATA%\electron-builder\Cache\nsis-*\elevate.exe` to a freshly created path
   and try to execute it. Access denied while EPERM is active; ran fine at 13:56 after
   the reboot. **If nsis dies with EPERM, reboot and retry before doing anything else.**

**Cleanup after an nsis failure:** delete the truncated `dist\MechMark Setup <ver>.exe`
(~0.25 MB) and `dist\mechmark-<ver>-x64.nsis.7z`, so a broken installer is never shipped.

**Verifying a build — do not trust the log alone:** list `dist\*.exe` and check both
`LastWriteTime` (must be the current run) and size (a good build is ~67 MB; a failed nsis
leaves a ~0.25 MB stub). `dist/` keeps artifacts from every past release, and a stale
same-version file is easy to mistake for a fresh one. Version comes from `package.json`
`version` — bump it before building or the new build overwrites the artifacts of that
version.

`build.files` only ships `electron/`, `src/`, `vendor/`, `index.html` — anything added
outside those paths will not make it into the packaged app.

No test runner or linter is configured. There is no build step for the web layer — ES modules are served directly from `src/`.

## Architecture

### Source layout

```
src/
  main.js        — Entry point: registers tools, builds toolbar, wires all UI events
  app.js         — App class: render loop, view transform (zoom/pan), pointer/keyboard dispatch
  scene.js       — Document model: ordered object list + base image + undo/redo via snapshots
  registry.js    — Tool and type registry: every annotation module registers one descriptor here
  draw.js        — Shared rendering primitives: ISO arrows, extension lines, labels, degrade logic
  style.js       — Current-style singleton (lineWidth, color, textSize, etc.) + per-object snapshot
  geom.js        — Pure geometry utilities (sub, add, norm, perp, distToSegment, circleFrom3Points…)
  io.js          — Export: renderToCanvas → copyToClipboard / savePNG; loadImageInto scene
  trim.js        — 裁掉透明邊: one-shot auto-trim of transparent margins. Computes the
                   keep-rect (opaque pixels ∪ annotation bounds — pixels alone would be
                   undone by renderToCanvas growing back out to cover stray annotations)
                   and hands it to crop.js's exported doCrop(). Not a tool: no mode, no
                   parameters, undone by one Ctrl+Z. Driven from the 去背 panel button
                   or Shift+X; deliberately NOT surfaced on the 裁切 tool.

  tools/
    select.js    — Selection, drag, handle editing, box-select
    linear.js    — Linear dimension (reference implementation for all dimension tools).
                   Also owns continuous/chain mode: tool.mode = 'single' | 'chain', set from the
                   linear combo's flyout in main.js. There is no separate chain tool module.
    baseline.js  — Baseline/parallel dimension stack (ISO 129): click a baseline edge, then each
                   further click drops one kind:'linear' segment (foot->target) stacked outward;
                   edge + segments share a plain-string groupId (never an object reference) for
                   group-select in select.js
    angle.js     — Angle dimension (4-point two-line)
    radius.js    — Radius annotation (3-point circle fit → R label)
    diameter.js  — Diameter annotation (3-point circle fit → Ø label)
    leader.js    — Callout leader (arrow → elbow → horizontal shoulder → text)
    arrow.js     — Simple arrow mark
    rect.js      — Rectangle mark
    ellipse.js   — Ellipse/circle mark
    text.js      — Free text
    pen.js       — Freehand pen
    highlighter.js — Highlighter (separate color/width from main style)
    balloon.js   — Part number balloon (Phase 2 item). Auto-numbering continues from the
                   last placed number (+1), not the smallest unused one; plain Delete keeps
                   the gap (refilled later), Shift+Delete renumbers everything above it down.
                   Exposes an `api` (next/parseNumber/noteCommitted/noteDeleted/
                   renumberAfterDelete) that main.js (delete/paste) and select.js (manual
                   renumber) call into rather than reimplementing the numbering rules.

electron/
  main.js        — Electron main process: app:// protocol, BrowserWindow, system tray, global hotkey, settings
  preload.cjs    — Exposes mechmarkHost bridge (IPC, isElectron flag, capture callbacks)
  capture.js     — Screenshot capture overlay (Phase 3: separate overlay window + desktopCapturer)
  overlay.html/js/overlay-preload.cjs — Fullscreen dim + drag-select overlay for capture.
                     System cursor is hidden (`cursor: none`); full-screen crosshair guide
                     lines (#cx-h/#cx-v) follow the mouse instead, for lining up the selection
                     with drawing edges. Hidden during long-screenshot/scroll-capture mode,
                     where the real cursor is restored.
  scroll-stitch.js — Long-screenshot stitching engine: stable-frame gate (ingest()), row-signature
                     matching, pending-chain, whole-image relocalization, hole-healing for cursor
                     occlusion, cursor-halo match immunity. Non-module script, exposes window.ScrollStitcher.
  wheel-inject.js  — Main-process OS wheel-injection for auto-scroll capture: persistent PowerShell
                     helper (SendInput + PostMessage(WM_MOUSEWHEEL) + window-region hole punching).

tools/
  devserver.js   — Minimal Node http server for Phase 1 dev; not part of the Electron app

dev/
  scroll-stitch-harness/ — Standalone Node test harness for scroll-stitch.js (`node dev/scroll-stitch-harness/test-scroll-stitch.js`), plus E2E probe/debug scripts used to reproduce real-world stitching failures.
```

### Core contracts

**Tool descriptor** (registered via `registry.js`):
```js
{
  id, hotkey, icon, label,
  group,          // 0=select, 2=dimensions, 3=marks
  isDimension,    // true → uses dimLineWidth instead of lineWidth
  tool,           // creation state machine (onPointerDown/Move/Up, onKeyDown, drawPreview, reset)
  type,           // existing-object behaviour (draw, hitTest, handles, moveHandle, translate, editText, …)
  kinds?,         // extra object kinds this type handler serves
  api?,           // optional plain object of tool-specific logic other modules call into
                  // instead of reimplementing it (e.g. balloon.js's numbering rules, used by
                  // main.js and select.js); looked up via MODULES.find(m => m.id === '…')?.api
}
```

**env object** (passed to every tool/type method):
- `ctx` — Canvas 2D context (world-space transform already installed by App)
- `scene` — the Scene instance
- `style` — style module
- `zoom`, `view` — current view state
- `px(n)` — convert n screen px to world px (use for constant-size UI like handles)
- `orthoLock` — true when ortho is on (Shift temporarily inverts)
- `toScreen(worldPt)` / `toWorld(screenPt)` — coordinate conversion
- `addObject(obj)` — commit + add with undo
- `beginTextInput(opts)` / `endTextInput()` — open/close the inline editor overlay
- `selection` — { ids, list, has, set, add, clear }
- `hitTest(world, opts)` — top-most object under a world point
- `typeFor(kind)` — look up a type handler by kind string
- `toast(msg, bad, dur)` — off-canvas feedback (e.g. a manual balloon-number collision); routed through the ui hook so tools never touch the DOM directly

**Object shape**: `{ id, kind, style: {lineWidth, textSize, color, lineStyle, fillColor, fillAlpha}, ...geometry }`

### Rendering model

All drawing is in **world space**. `App._render()` installs `transform = dpr * zoom` on the canvas context before calling `type.draw()` / `tool.drawPreview()`. Sizes in `draw.js` are therefore world px that scale with zoom — correct CAD behaviour. For screen-constant UI (handles, hit tolerances) use `env.px(n) = n / zoom`.

### Undo/redo

`scene.commit()` must be called **before** any mutation. It pushes a JSON snapshot of the whole object list. `scene.undo()` pops the last snapshot and restores. The undo stack is capped at 200.

In-place edits that continue after their `scene.commit()` (drags, held arrow-key nudges) must call `scene.notifyChanged()` once the object reaches its final state; otherwise autosave only sees the pre-edit commit and can store a stale position. Uncommitted image previews go in `scene.previewImage` (drawn by App only; never saved, copied, exported or snapshotted), never by swapping `scene.baseImage`.

`App.deleteSelection(afterRemove?)` takes an optional callback invoked with the removed objects, after `scene.remove()` but under the same commit — use this to fold a related mutation (e.g. balloon renumbering on Shift+Delete) into the same undo step as the delete, rather than issuing a second `scene.commit()`.

### Two-stage small-dimension degrade (FR-DIM-SMALL)

`draw.js` `computeDimStage(S, textW, aLen)` decides: normal → degrade-1 (arrows flip outside) → degrade-2 (arrows outside + number pulled on leader). All dimension tools use `drawDimensionLine()` from `draw.js` so the degrade logic is centralised. Changing style (lineWidth, textSize) triggers an immediate re-render which re-evaluates the stage.

### Electron shell specifics

The app:// scheme serves the repo root over a privileged custom protocol so ES modules load correctly in Electron (file:// won't work with `type: "module"`). The main process registers `app://bundle/` → repo root. CSP is set on HTML responses. The preload (`preload.cjs`) uses `contextBridge` to expose `window.mechmarkHost` to the renderer. Closing the window hides to the system tray; only "Quit" from the tray menu actually exits.

Normal Windows screenshots use `electron/native-capture.js` + a persistent Windows PowerShell helper (`native-capture.ps1`) that calls GDI BitBlt on demand and returns opaque BGRA frames over binary stdio. It captures only on request; no background screenshot is stored. `screen.dipToScreenRect()` converts each Electron display's DIP bounds to native pixel rectangles. The existing capture-prewarm setting keeps this helper alive (one discarded-pixel warm-up); off means on-demand start and idle shutdown. Any helper error/timeout falls back to the original `desktopCapturer` path with a retry cooldown. Direct long capture stays on Electron; switching a native normal overlay to long mode resolves its Electron screen source lazily and guards against stale sessions.

`native-capture.ps1` must be listed in `build.asarUnpack`: external PowerShell cannot read `app.asar`. The JS wrapper maps its packaged path to `app.asar.unpacked`. Do not remove either half of that contract. `MECHMARK_CAPTURE_BACKEND=electron` is a process-local test override for comparing the old path; never set it globally.

Capture latency logs distinguish a main-process show request from renderer readiness. `overlay:painted` means the JPEG decoded and two animation frames elapsed; it is not proof of physical monitor presentation. On the two-display acceptance machine, controlled renderer acknowledgement was about 0.2–0.4s native versus 0.8–1.1s Electron. Full validation and known gaps are documented in `dev/capture-latency-harness/README.md`.

## Adding a new tool

1. Create `src/tools/<name>.js` exporting `{ id, hotkey, icon, label, group, tool, type }` as `default`.
2. Add `<symbol id="ic-<name>" …>` to the SVG sprite in `index.html`.
3. Add the `id` to `RAIL_ORDER` in `src/main.js`.
4. The module is auto-loaded by `loadOptional()` — no other registration needed.

The `linear.js` tool is the canonical reference; copy its structure for new dimension tools.

## UI 整合原則

每次新增功能時，必須審慎考慮如何把功能塞進既有 UI（工具列、side rail、選單等），優先保持版面簡潔，避免為了塞入新功能而讓介面變擁擠或破壞既有排版邏輯。動手實作前先想清楚放置位置與呈現方式，而不是先做完功能再回頭硬塞進 UI。

## 預設工作模式：單一模型

預設由目前主 session 直接規劃、執行、測試與審核，不啟用 Orchestrator，也不委派 worker 或 scout 子代理。

只有當我明確要求「使用 Orchestrator」、「使用子代理」、「委派」或「平行代理」時，才可啟用多代理分工。

涉及螢幕擷取／輸入注入的功能：單元測試通過不代表完成，仍必須經真人實測驗收才能收尾。

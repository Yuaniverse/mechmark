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
  style.js       — Current-style singleton (lineWidth, color, textSize, etc.) + per-object snapshot.
                   Also owns 智慧匹配 (autoScale): when on, `autoScale.base` holds the user's
                   sizes for an image that fits 1000×750, and every image-size change (a
                   main.js scene.onChange watcher: load, crop, break-line, trim, undo) sets
                   current = base × imageScaleFactor(w,h) for the SCALED_KEYS widths +
                   textSize. The factor models how much the image is shrunk when viewed:
                   near-square → fit a 4:3 box; long/wide (ratio ≥ 3) → only the short
                   side fits (scrolled); smoothstep geometric blend for ratio 1.5–3;
                   clamped 0.75–4. Manual set() while on rewrites base
                   proportionally. Existing objects are never rescaled. Toggle persisted in
                   localStorage `mechmark.autoScale`. The SCALED_KEYS sizes are persisted in
                   localStorage `mechmark.styleSizes` on every emit() (base ×1 when 智慧匹配 is
                   on, never the image-scaled value) and loaded at module init.
                   Test: `node dev/style-persist-test.mjs`.
  geom.js        — Pure geometry utilities (sub, add, norm, perp, distToSegment, circleFrom3Points…)
  io.js          — Export: renderToCanvas → copyToClipboard / savePNG; loadImageInto scene
  ppt-export.js  — 複製給 PPT (copy panel button, Electron only): scene → "Art::GVML ClipFormat"
                   package so a PowerPoint paste gives editable shapes (screenshot picture +
                   annotations, one group). line/arrow/rect/ellipse map to native shapes;
                   every other kind runs its type.draw() against ppt-record.js, a recording
                   2D context that turns strokes/fills/fillText into lines, freeforms and
                   text boxes (fillRect pad + fillText inside it → one text box). A new
                   annotation type is covered automatically as long as its draw() only uses
                   ordinary path/fill/stroke/text calls (clip/drawImage are ignored).
                   ppt-xml.js writes the DrawingML + OPC parts, zip.js the store-only zip.
                   Main-process write: IPC 'clipboard:write-office-shapes'.
                   Tests: `node dev/ppt-clip/test-node.mjs`; `python dev/ppt-clip/test-ppt-export.py`
                   (needs npm run dev + PowerPoint; overwrites the clipboard);
                   `electron.exe dev/ppt-clip/run-repo.mjs --user-data-dir=<temp>\mechmark-ppt-test`
                   (run-packaged.mjs = same test against dist/win-unpacked after a build).
  grabcut.js     — Photo refinement for 自動去背. isTexturedBorder() spots a textured photo
                   background (carpet/fabric) from the image border; CAD screenshots (flat or
                   gradient, part touching ≤2 sides) score low and keep matte.js's flood matte
                   unchanged. refineMatte() runs GrabCut (GMM colour models + Boykov–Kolmogorov
                   min-cut) seeded by the flood's reach map, with guards against eating dark
                   pockets/cables (depth band, reach prior, notch closing, hole fill). Images over
                   ~320k px run at reduced resolution. No model files — zero package size cost.
                   Tests: `node dev/matte-photo-test.mjs`, `python dev/matte-photo-harness/test-photo.py`.
  trim.js        — 裁掉透明邊: one-shot auto-trim of transparent margins. Computes the
                   keep-rect (opaque pixels ∪ annotation bounds — pixels alone would be
                   undone by renderToCanvas growing back out to cover stray annotations)
                   and hands it to crop.js's exported doCrop(). Not a tool: no mode, no
                   parameters, undone by one Ctrl+Z. Driven from the 去背 panel button
                   or Shift+X; deliberately NOT surfaced on the 裁切 tool.
  rotate.js      — 向左轉／向右轉 90°: one-shot quarter turn of the base image + every
                   annotation, one undo step. Buttons (text-labelled) live in the style bar's
                   #grp-rotate, shown only on the 裁切 tool, deliberately NOT beside
                   undo/redo (both are curved arrows). Types with direction-bound geometry implement
                   type.rotate90(o, R, dir) (R maps a point, dir +1 = clockwise); types
                   without it are moved by their bounds centre and stay upright. Every new
                   annotation type must either add rotate90 or be fine staying upright.
                   Custom angle (createFreeRotation, same #grp-rotate: slider + number field):
                   input only previews (app.docPreview, drawn INSTEAD of image + objects);
                   release / Enter / blur / any other action settles it. Angle is always
                   measured from the picture at the start of the run, so re-adjusting
                   resamples once, stays ONE undo step, and 0° restores the original.
                   Run ends when scene.baseImage or scene.undoTop is no longer ours.
                   A type whose rotate90 uses `dir` or swaps w/h must ALSO implement
                   type.rotateBy(o, R, theta); pure point-mapping rotate90s are reused.
                   Opaque images get white corners, transparent ones stay transparent.
                   Tests: `python dev/rotate-harness/test-rotate.py` and
                   `python dev/rotate-harness/test-free-rotate.py` (need npm run dev).
  turned-box.js  — Shared maths for boxes with an optional `angle` (rect, revcloud, ellipse):
                   corners, hit-test space, corner resize, cursors. Only rect has a rotate
                   handle. Test: `node dev/turned-box-test.mjs`.

  tools/
    select.js    — Selection, drag, handle editing, box-select. Hover feedback: sets the
                   canvas cursor (bodies keep the default cursor on purpose — user asked
                   for no move cursor; rotate-arrow SVG on 'rotate' handles;
                   type.handleCursor(o,id) if the type has one, else nw/ne/se/sw resize
                   arrows, else crosshair) and redraws the hovered/dragged handle filled.
                   E2E: `python dev/rect-hover-e2e.py` (needs npm run dev).
    linear.js    — Linear dimension (reference implementation for all dimension tools).
                   Also owns continuous/chain mode: tool.mode = 'single' | 'chain', set from the
                   linear combo's flyout in main.js. There is no separate chain tool module.
                   Picking a measured point (single + chain) snaps to nearby existing
                   dimensions via snap.js dimSnap() (Alt = off; marker in tool.drawCursor).
                   A type opts in as a target with snapGeometry(o) → {points, segs};
                   linear and baseline have it. Tests: `node dev/dim-snap-test.mjs`,
                   `python dev/dim-snap-e2e.py` (needs npm run dev).
    baseline.js  — Baseline/parallel dimension stack (ISO 129): click a baseline edge, then each
                   further click drops one kind:'linear' segment (foot->target) stacked outward;
                   edge + segments share a plain-string groupId (never an object reference) for
                   group-select in select.js
    angle.js     — Angle dimension (4-point two-line)
    radius.js    — Radius annotation (3-point circle fit → R label)
    diameter.js  — Diameter annotation (3-point circle fit → Ø label)
    leader.js    — Callout leader (arrow → elbow → horizontal shoulder → text)
    arrow.js     — Simple arrow mark
    rect.js      — Rectangle mark. Optional `o.angle` (radians) turns the box about its
                   centre; x/y/w/h stay the unrotated box, so old rects are unchanged.
                   Selected → round 'rotate' handle above the top edge (same gesture as
                   text.js), Shift = 15° steps. Corner resize works in the box's own axes;
                   edge snap is off for a turned box. Test: `node dev/rect-rotate-test.mjs`.
    ellipse.js   — Ellipse/circle mark
    text.js      — Free text
    pen.js       — Freehand pen
    highlighter.js — Highlighter (separate color/width from main style)
    balloon.js   — Part number balloon with independent numeric and uppercase-letter
                   sequences (A…Z, AA…). The top style bar sets tool.mode for new balloons;
                   each object stores numberingMode. Legacy numeric labels join the numeric
                   sequence; legacy letter/part codes stay free text. Delete frees gaps;
                   Shift+Delete closes gaps within each affected mode. Scene.balloonNumbering
                   stores lastPlaced/freed per mode, included in undo and editable PNGs.
                   api.next(scene, mode) returns a label string; sequenceFor/normalizeText/
                   hasDuplicate centralise classification, formatting and duplicate checks.
                   noteCommitted(scene, object), noteDeleted(scene, removedObjects) and
                   renumberAfterDelete(scene, removedObjects) run under the object's commit.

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
  usage-report.js — `node tools/usage-report.js [shareDir] [outDir]`: summarises the anonymous
                   usage log (usage-log.jsonl) into usage-by-user.csv / usage-by-day.csv (see "Usage counting")
  usage-dashboard.js/.html — `npm run usage`: live local dashboard on http://localhost:5175 (127.0.0.1 only);
                   re-reads the share on every /api/usage request, page auto-refreshes every 5 min.
                   No CDN — charts are hand-drawn SVG so it works behind the corporate firewall.
  usage-data.js  — shared log reader (dedupe per (id, day), skip malformed lines) used by both of the above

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

## Usage counting (electron/usage.js)

Anonymous, de-identified usage stats. Identity is a random UUID created on first launch (never the account or machine name — hashing the account is not anonymous because employee IDs are enumerable). Per local day it stores only `{ opened, captures }`: `opened` = main window `show` or `focus` event (a `--hidden` launch-at-login start does not count; a window left open for days counts each day it is focused), `captures` = screenshots delivered to the main window (`noteCapture()` next to both `mechmark:capture` sends in capture.js). No images, file names or screen content.

**Never write a per-user file to the share.** NTFS stores the creating account as the file owner (verified: a file written from this machine shows owner `WNEWEB\<employee id>`), readable by anyone with share access — a per-user file de-anonymises its user regardless of the UUID file name. Instead every install appends to ONE pre-created file, `\\wncfile3\ji0000\Public\Mechmark\usageShare\usage-log.jsonl` (owner: the maintainer). The client opens it with `O_WRONLY | O_APPEND` and **no `O_CREAT`**: a missing file means no upload, never a client-owned file. Appending does not change the owner (verified). 30 concurrent processes × 100 appended lines produced 3000 intact lines on this share (same client machine; cross-machine concurrency relies on SMB append semantics and was not separately tested). File-server audit logs can still correlate writers — this protects against colleagues, not IT.

Counting only writes `userData/usage.json`. Finished days (today excluded) not yet `sent` are appended as one JSON line each (`{id, day, opened, captures, v}`) in a single write, at most **once successfully per day** (launch / show / focus / capture / hourly tick). A failed attempt is retried no sooner than one hour later. A crash between append and local save can duplicate lines; `tools/usage-report.js` merges duplicates per (id, day) and skips malformed lines. Today's numbers appear in the report the next day the app runs. Write-access to the share is granted to group `WTQ_JI0000` only; users outside it are silently not counted.

Only packaged builds count (`initUsage({ packaged: app.isPackaged })`): a dev `npm run app` shares the installed app's userData and would otherwise pollute the stats.

`usage.json` `"share": ""` disables counting; any other string overrides the path. Test-only, process-local overrides: `MECHMARK_USAGE_SHARE=<dir>` (also enables counting in dev runs), `MECHMARK_USAGE_TODAY=YYYY-MM-DD`, `MECHMARK_USAGE_RETRY_MS=<n>`. Never set them globally.

## Adding a new tool

1. Create `src/tools/<name>.js` exporting `{ id, hotkey, icon, label, group, tool, type }` as `default`.
2. Add `<symbol id="ic-<name>" …>` to the SVG sprite in `index.html`.
3. Add the `id` to `RAIL_ORDER` in `src/main.js`.
4. The module is auto-loaded by `loadOptional()` — no other registration needed.

The `linear.js` tool is the canonical reference; copy its structure for new dimension tools.

## UI 整合原則

每次新增功能時，必須審慎考慮如何把功能塞進既有 UI（工具列、side rail、選單等），優先保持版面簡潔，避免為了塞入新功能而讓介面變擁擠或破壞既有排版邏輯。動手實作前先想清楚放置位置與呈現方式，而不是先做完功能再回頭硬塞進 UI。

## 更新紀錄

每次功能更新或修正完成後，都要在 `update-log.md` 最上面新增一筆（標題格式：`## YYYY-MM-DD — 版號或 unreleased (主題)`，內容用英文），寫清楚：改了什麼、怎麼驗證的、還有什麼沒驗證。沒有進版就寫 unreleased，不要自己改版號。純問答、沒有動到程式的不用記。

## 預設工作模式：單一模型

預設由目前主 session 直接規劃、執行、測試與審核，不啟用 Orchestrator，也不委派 worker 或 scout 子代理。

只有當我明確要求「使用 Orchestrator」、「使用子代理」、「委派」或「平行代理」時，才可啟用多代理分工。

涉及螢幕擷取／輸入注入的功能：單元測試通過不代表完成，仍必須經真人實測驗收才能收尾。

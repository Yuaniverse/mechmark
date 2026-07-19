// ===== MechMark overlay preload (Phase 3) =====
// CommonJS (.cjs): preload scripts run in a CJS context even when the project
// is "type":"module". Exposes ONLY the curated overlay channel surface — never
// ipcRenderer or node primitives directly.
//
// Overlay windows are POOLED and reused across captures (see capture.js), so the
// shot is PUSHED to the renderer via 'overlay:arm' each time rather than pulled
// once at load. The renderer calls ready() after wiring its listeners.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayHost', {
  // renderer -> main: overlay UI loaded and listening; safe to arm it.
  ready() {
    ipcRenderer.send('overlay:ready');
  },
  // main -> renderer: arm this overlay with its screenshot for a new capture.
  //   payload = { shotUrl, width, height, scaleFactor }
  onArm(cb) {
    ipcRenderer.on('overlay:arm', (_e, shot) => cb(shot));
  },
  // main -> renderer: capture ended; reset visual state for reuse.
  onDisarm(cb) {
    ipcRenderer.on('overlay:disarm', () => cb());
  },
  // Commit a selection. rect = { x, y, w, h } in CSS/DIP px, relative to this
  // overlay/display top-left.
  commit(rect) {
    ipcRenderer.send('overlay:commit', { rect });
  },
  // Cancel the whole capture session.
  cancel() {
    ipcRenderer.send('overlay:cancel');
  },
  // main -> renderer: candidate top-level window rects for hover auto-pick,
  // pushed once per capture (best-effort, may never arrive at all — see
  // capture.js's pushHoverWindows()). rects = Array<{x,y,w,h}>, already local
  // DIP (relative to this overlay's own top-left), z-order front-most first,
  // clamped to this display, and occlusion-culled.
  onWindows(cb) {
    ipcRenderer.on('overlay:windows', (_e, rects) => cb(rects));
  },
  // ---- Scroll capture (long screenshot) ----
  // Tell main which rect (DIP, relative to this overlay) the scroll capture is
  // framed to; main replies with 'overlay:scroll-ready' once it has wired up
  // click-through + content protection for this overlay, at which point the
  // renderer may start pulling frames via grabFrame().
  scrollStart(rect) {
    ipcRenderer.send('overlay:scroll-start', { rect });
  },
  // main -> renderer: main-side scroll-session setup (click-through, content
  // protection) is done; safe to start the grabFrame() pull loop. Payload is
  // currently empty — kept as an object for forward-compat.
  onScrollReady(cb) {
    ipcRenderer.on('overlay:scroll-ready', (_e, info) => cb(info));
  },
  // Toggle click-through on this overlay during the scroll session.
  setIgnoreMouse(ignore) {
    ipcRenderer.send('overlay:set-ignore-mouse', !!ignore);
  },
  // Poll main for the current OS cursor position (DIP, relative to this
  // overlay's own top-left) — used every grabTick while click-through is
  // active, since this renderer's own mousemove listener is not reliably
  // delivered mouse events once setIgnoreMouseEvents(true) is set. Resolves
  // to { x, y } or null (see capture.js's 'overlay:get-cursor' handler for
  // when it returns null).
  getCursor() {
    return ipcRenderer.invoke('overlay:get-cursor');
  },
  // Pull one frame of the scroll session's selection from main, captured via
  // desktopCapturer (never a MediaStream — see capture.js for why) and
  // cropped to the selection rect in device px. Resolves to
  // { data, width, height } (raw BGRA pixels) or null on failure.
  grabFrame() {
    return ipcRenderer.invoke('overlay:grab-frame');
  },
  // Deliver the final stitched screenshot. payload = { png, width, height }.
  scrollCommit(payload) {
    ipcRenderer.send('overlay:scroll-commit', payload);
  },
  // [scroll-debug] Hand main a downsampled JPEG dataURL of the current raw
  // frame for on-disk inspection during a MECHMARK_SCROLL_DEBUG session.
  // payload = { seq, dataUrl }. No-ops on main's side when debug isn't on
  // (see capture.js) — this bridge itself always exists (matches the rest of
  // this file's "curated channel surface" shape) but is never called by
  // overlay.js unless window.__SCROLL_DEBUG__ is set.
  debugFrame(payload) {
    ipcRenderer.send('overlay:debug-frame', payload);
  },
  // ---- Auto-scroll (long-screenshot) OS wheel-event injection ----
  // Base infrastructure only: performs ONE wheel tick per call — by default
  // via PostMessage(WM_MOUSEWHEEL) straight to the resolved target window,
  // with NO OS cursor movement (see electron/wheel-inject.js's module doc,
  // POSTMESSAGE ROUTE section). The auto-scroll LOOP itself (timing / when to
  // stop / driving grabFrame()+stitching in between ticks) belongs to the
  // renderer, NOT this bridge. `notches` may be positive or negative
  // (negative scrolls down/forward — see electron/wheel-inject.js's module
  // doc for the sign convention). `opts.legacy` (default false), when true,
  // forces main to use the OLD SendInput+moveCursor cursor-hijacking route
  // instead for this tick — the renderer's auto loop sets this once it has
  // observed PostMessage ticks reporting success but stitched height
  // stalling, to disambiguate "reached the bottom" from "this target ignores
  // PostMessage'd wheel events" (see overlay.js's autoStep()).
  // Resolves to { ok, anchorDIP } — anchorDIP is in the SAME frame as the
  // cursorPos/lastCursorDIP values from onScrollReady()/getCursor() (DIP,
  // relative to this overlay's own top-left); the real OS cursor no longer
  // moves as part of this call in the default (non-legacy) route, so
  // anchorDIP is now for logging/bookkeeping only, not cursor-exclusion.
  // Resolves to { ok: false } (never rejects) on any failure — see
  // capture.js's 'overlay:auto-scroll-tick' handler for the guard conditions
  // (only usable while a scroll session owned by this overlay is live; safe
  // no-op otherwise).
  autoScrollTick(notches, opts) {
    return ipcRenderer.invoke('overlay:auto-scroll-tick', { notches, legacy: !!(opts && opts.legacy) });
  },
});

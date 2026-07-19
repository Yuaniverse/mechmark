// ===== MechMark capture module (Phase 3) =====
// ESM — matches electron/main.js, which does `await import('./capture.js')`
// and calls `mod.startCapture(getMainWindow())`.
//
// Flow (PRD §4, FR-IO-1 / FR-IO-5):
//   1. Enumerate displays + grab a native-resolution screenshot of each via
//      desktopCapturer.
//   2. Reuse one frameless transparent fullscreen overlay BrowserWindow per
//      display from a persistent POOL (created once, hidden between captures),
//      positioned at that display's DIP bounds.
//   3. Each overlay is "armed" by a pushed 'overlay:arm' message carrying its
//      DIP-resolution screenshot + scaleFactor.
//   4. On 'overlay:commit', crop the DEVICE-pixel nativeImage by the DIP rect
//      scaled by that display's per-axis scale, send the PNG to the main window,
//      then HIDE every overlay (keep them for the next capture), refocus main.
//   5. On 'overlay:cancel', just hide overlays + refocus.
//
// Performance notes:
//   - The overlay BACKGROUND is a DIP-resolution JPEG, not native-res PNG: the
//     crop uses the retained full-resolution nativeImage (shot.image), so the
//     preview's fidelity is irrelevant to output quality, and JPEG-at-DIP is an
//     order of magnitude cheaper to encode than PNG-at-native (the dominant
//     per-capture cost after getSources).
//   - The preview reaches the overlay via app://shots/<id> (protocol handler in
//     main.js), NOT a base64 data URL over IPC — the arm message stays tiny and
//     the renderer skips the base64 decode.
//   - Overlay windows are POOLED: creating + loadURL'ing a BrowserWindow on every
//     hotkey press is slow; we create them once and reuse (hide/show).
//   - prewarmCapture() (called from main once the UI has loaded) warms the
//     desktopCapturer pipeline and pre-creates one overlay per display so the
//     FIRST capture isn't a cold start.
//
// Robust to multiple overlays open across monitors: a single in-flight session
// owns all active overlays; the first commit/cancel wins and hides the rest.
import {
  BrowserWindow,
  clipboard,
  desktopCapturer,
  ipcMain,
  screen,
  nativeImage,
  webContents,
  session as electronSession,
} from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
// [scroll-debug] main.js is the entry point and is fully evaluated (including
// SCROLL_DEBUG/scrollDebugLog's own top-level setup) before this module is
// ever dynamically imported (main.js's loadCaptureModule() only runs after
// app.whenReady()) — this static import of an already-loaded module is safe,
// not a real circular-load hazard.
import { SCROLL_DEBUG, scrollDebugLog, scrollDebugDir } from './main.js';
// Auto-scroll wheel-event injection (base infrastructure only — see
// wheel-inject.js's module doc for the full API/lifecycle contract). No
// circular-import hazard: wheel-inject.js depends on nothing in this repo.
import * as wheelInject from './wheel-inject.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// [scroll-debug] parsed once; reused by armAndShow() on every capture.
const TEST_RECT_ENV = process.env.MECHMARK_TEST_RECT;
const TEST_AUTOFINISH_MS_ENV = process.env.MECHMARK_TEST_AUTOFINISH_MS;
function parseTestRect(str) {
  if (!str) return null;
  const parts = str.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}
const TEST_RECT = parseTestRect(TEST_RECT_ENV);
const TEST_AUTOFINISH_MS = Number(TEST_AUTOFINISH_MS_ENV);
// [scroll-debug] E2E test hook: auto-triggers the overlay renderer's
// startAuto() (equivalent to pressing "自動捲動") once its scroll-capture
// grab loop is running, for a headless/background run with no real click
// source — see overlay.js's startGrabLoop() for the consuming side. Boolean
// only (unlike TEST_RECT/TEST_AUTOFINISH_MS, which carry a value).
const TEST_AUTOSCROLL = !!process.env.MECHMARK_TEST_AUTOSCROLL;

// [scroll-debug] frames saved via 'overlay:debug-frame' this session, capped
// at 60 (reset per startCapture() call — see there).
let debugFrameCount = 0;

// Only one capture session may be live at a time.
let session = null;

// True for the full duration of startCapture() (from just past the
// re-entrancy guard until the function returns, success or failure) — wider
// than `session` itself, which is only set partway through (after
// hideAndSettle()/captureDisplays() have already run). Used by the keep-warm
// timer below to skip its probe tick while a REAL capture is in flight.
let captureInProgress = false;

// Per-capture overlay preview JPEGs, served over app://shots/<id> by the
// protocol handler in main.js. Shipping the preview as a protocol response
// instead of a base64 data URL keeps the 'overlay:arm' IPC payload tiny and
// skips the base64 encode/decode round-trip entirely. Cleared on endSession.
const previews = new Map(); // shotId(number) -> JPEG Buffer
let nextShotId = 1;

/** Look up a preview JPEG by shot id (called from main.js's app:// handler). */
export function getShotPreview(id) {
  return previews.get(id) || null;
}

/**
 * Kill the auto-scroll wheel-injection helper process, if one is running.
 * Called from main.js's app 'will-quit' handler so the helper never
 * outlives the app (endSession() already covers the per-capture-session
 * case; this covers the app quitting while the helper happens to be idle
 * but still alive, e.g. between scroll sessions). Safe/no-op if the module
 * was never loaded or the helper was never started.
 */
export function shutdownAutoScroll() {
  try { wheelInject.shutdown(); } catch { /* best-effort */ }
}

// Persistent pool of reusable overlay windows. Each entry:
//   { win, ready, pendingArm, shot, active }
//     ready      — renderer has signaled 'overlay:ready' (safe to .send to it)
//     pendingArm — arm payload queued until `ready` (first capture before load)
//     shot       — the shot currently armed on this window (for crop lookup)
//     active     — part of the in-flight session
const pool = [];

/** Map app:// URL for an overlay file under electron/. */
function overlayUrl() {
  return 'app://bundle/electron/overlay.html';
}

/**
 * Build the per-display shot record from a matched source. The effective
 * device-pixel scale is derived from the ACTUAL returned image size, NOT from
 * display.scaleFactor: desktopCapturer scales each thumbnail to fit the shared
 * box while preserving aspect, and Windows fractional scaling means
 * image.width !== round(bounds.width * scaleFactor) in general. Per-axis sx/sy
 * naturally handle upscaling, letterboxing, and fractional DPI.
 *
 * The `dataUrl` (overlay background) is encoded at DIP resolution for speed —
 * the full-resolution `image` is kept for the actual crop.
 *
 * `sourceId` is the desktopCapturer source id this shot came from — retained
 * so the 'overlay:grab-frame' handler can prefer re-matching the SAME source
 * on every per-frame desktopCapturer.getSources() call during a scroll
 * capture. `displayId` (display.id, NOT the desktopCapturer source id) is
 * retained for the same handler's screen.getAllDisplays() lookup.
 */
function makeShot(d, image, sourceId) {
  const sz = image.getSize(); // device pixels (whatever the capturer returned)
  const sx = d.bounds.width > 0 ? sz.width / d.bounds.width : 1;
  const sy = d.bounds.height > 0 ? sz.height / d.bounds.height : 1;

  // Encode the overlay background at DIP size: the overlay's <img> fills the
  // window (1 CSS px == 1 DIP), so a DIP-resolution source is all it needs to
  // display, and encoding DIP is far cheaper than encoding native pixels.
  let preview = image;
  if (sz.width !== d.bounds.width || sz.height !== d.bounds.height) {
    preview = image.resize({ width: d.bounds.width, height: d.bounds.height, quality: 'good' });
  }

  // JPEG, not PNG: 3-5x faster to encode and ~1/5 the bytes. Lossy is fine
  // here — this buffer is ONLY the overlay's dimmed background; the actual
  // crop uses the retained full-resolution `image`.
  const shotId = nextShotId++;
  previews.set(shotId, preview.toJPEG(85));

  return {
    image, // DEVICE pixels — used for the real crop (full fidelity)
    shotId,
    shotUrl: `app://shots/${shotId}`, // DIP-resolution preview — overlay background only
    scaleFactor: d.scaleFactor || 1, // kept only for the overlay px readout
    sx, // device-pixels-per-DIP, X axis (true crop scale)
    sy, // device-pixels-per-DIP, Y axis (true crop scale)
    width: d.bounds.width, // DIP
    height: d.bounds.height, // DIP
    bounds: d.bounds,
    sourceId, // desktopCapturer source id — used only by scroll-capture sessions
    displayId: d.id, // display.id — used only by the 'overlay:grab-frame' handler
  };
}

/**
 * Async wrapper around makeShot() so multiple displays' resize+JPEG-encode
 * work can be scheduled via Promise.all() instead of a strictly serial for
 * loop (see captureDisplays()). NOTE: nativeImage.toJPEG()/resize() are
 * synchronous/CPU-bound native calls with no async variant in Electron's
 * public API, so this does not yield genuine OS-thread parallelism the way
 * e.g. worker_threads would — it removes an artificial JS-side sequencing
 * dependency between displays (each makeShot() call no longer has to
 * complete before the next one is even started), which is a net win only
 * when the underlying native call itself has any internal concurrency to
 * give (unconfirmed) or when other event-loop work can interleave.
 */
async function makeShotAsync(d, image, sourceId) {
  return makeShot(d, image, sourceId);
}

/**
 * Enumerate displays and capture each at native (device-pixel) resolution.
 * Returns { displays, byDisplayId: Map<display.id(number), shot> }.
 */
async function captureDisplays() {
  const t0 = Date.now();
  const displays = screen.getAllDisplays();

  // desktopCapturer thumbnailSize must be large enough to hold the largest
  // display at its native (device-pixel) resolution, else the screenshot is
  // downscaled and the crop math loses fidelity. NOTE: a shared box only
  // guarantees NATIVE size for the largest display; smaller/different-aspect
  // displays come back upscaled or letterboxed. We therefore never assume the
  // returned image equals bounds*scaleFactor — the crop scale (sx/sy) is
  // derived from the actual returned image size in makeShot().
  let maxW = 0;
  let maxH = 0;
  for (const d of displays) {
    const sf = d.scaleFactor || 1;
    maxW = Math.max(maxW, Math.round(d.bounds.width * sf));
    maxH = Math.max(maxH, Math.round(d.bounds.height * sf));
  }

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: maxW, height: maxH },
  });
  const tSources = Date.now();
  console.log(`[mechmark][diag] getSources thumb=${maxW}x${maxH} sources=${sources.length} took=${tSources - t0}ms`);

  // Matching pass only (cheap, pure bookkeeping) — collects { d, image,
  // sourceId } triples. The expensive per-display resize+encode work
  // (makeShotAsync) is deferred to the parallel pass below so it isn't
  // interleaved with the matching logic.
  const matched = []; // { d, image, sourceId }
  const usedSources = new Set();

  // Primary match: source.display_id === String(display.id).
  for (const d of displays) {
    const src = sources.find(
      (s) => s.display_id && s.display_id === String(d.id) && !usedSources.has(s),
    );
    if (!src) continue;
    const image = src.thumbnail;
    if (!image) continue;
    usedSources.add(src);
    matched.push({ d, image, sourceId: src.id });
  }

  // Fallback: display_id is frequently empty/unreliable on Windows GPU/driver
  // and remote-desktop configs. For any display still unmatched, pair it with a
  // remaining source. Special-case the common single-display setup (exactly one
  // display + one screen source) so it always pairs regardless of display_id.
  const matchedIds = new Set(matched.map((m) => m.d.id));
  const unmatchedDisplays = displays.filter((d) => !matchedIds.has(d.id));
  if (unmatchedDisplays.length > 0) {
    const remaining = sources.filter((s) => !usedSources.has(s) && s.thumbnail);

    if (unmatchedDisplays.length === 1 && remaining.length === 1) {
      const d = unmatchedDisplays[0];
      const src = remaining[0];
      usedSources.add(src);
      matched.push({ d, image: src.thumbnail, sourceId: src.id });
    } else if (remaining.length > 0) {
      // Match each unmatched display to the remaining source whose thumbnail
      // aspect ratio is closest, then (tie-break) closest in pixel area. This
      // tracks desktopCapturer's source order well enough on the empty-id path.
      for (const d of unmatchedDisplays) {
        const targetAspect = d.bounds.width / Math.max(1, d.bounds.height);
        let best = null;
        let bestScore = Infinity;
        for (const s of remaining) {
          if (usedSources.has(s)) continue;
          const sz = s.thumbnail.getSize();
          const aspect = sz.width / Math.max(1, sz.height);
          const score = Math.abs(aspect - targetAspect);
          if (score < bestScore) { bestScore = score; best = s; }
        }
        if (best) {
          usedSources.add(best);
          matched.push({ d, image: best.thumbnail, sourceId: best.id });
        }
      }
    }
  }

  // Per-display resize + JPEG encode (inside makeShot) is the dominant
  // per-capture CPU cost after getSources itself — run all displays through
  // Promise.all instead of a strictly serial for loop. See makeShotAsync()'s
  // doc comment for the caveat on what this actually buys on a single-thread
  // synchronous native call.
  const byDisplayId = new Map();
  const shots = await Promise.all(matched.map((m) => makeShotAsync(m.d, m.image, m.sourceId)));
  for (let i = 0; i < matched.length; i++) byDisplayId.set(matched[i].d.id, shots[i]);

  const timing = { sources: tSources - t0, encode: Date.now() - tSources };
  return { displays, byDisplayId, timing };
}

// ---- Overlay window pool ----

/** Create one hidden, reusable overlay window and add it to the pool. */
function createOverlayWindow() {
  const win = new BrowserWindow({
    width: 800,
    height: 600,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: join(__dirname, 'overlay-preload.cjs'),
    },
  });

  // Navigation hardening: deny window.open and block navigation away from the
  // trusted app://bundle/ origin (overlays run a preload with sandbox:false).
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://bundle/')) e.preventDefault();
  });

  // Keep it pinned above everything (including fullscreen apps) on Windows.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  const rec = { win, ready: false, pendingArm: null, shot: null, active: false };

  // If the OS/crash destroys an overlay, drop it from the pool; if it was part
  // of a live session, treat as cancel.
  win.on('closed', () => {
    const i = pool.indexOf(rec);
    if (i >= 0) pool.splice(i, 1);
    if (session && rec.active) endSession();
  });

  pool.push(rec);
  win.loadURL(overlayUrl());
  return rec;
}

/** Ensure the pool holds at least `n` live windows (prunes destroyed ones). */
function ensurePool(n) {
  for (let i = pool.length - 1; i >= 0; i--) {
    if (!pool[i].win || pool[i].win.isDestroyed()) pool.splice(i, 1);
  }
  while (pool.length < n) createOverlayWindow();
}

/** Position a pooled overlay over its display and show it. */
function positionAndShow(rec, bounds) {
  const w = rec.win;
  if (!w || w.isDestroyed()) return;
  w.setBounds(bounds);
  w.setAlwaysOnTop(true, 'screen-saver');
  w.show();
  w.focus();
}

/** Arm a pooled overlay with a shot, then show it (queues if not yet loaded). */
function armAndShow(rec, shot) {
  rec.shot = shot;
  rec.active = true;
  const payload = {
    shotUrl: shot.shotUrl,
    width: shot.width,
    height: shot.height,
    scaleFactor: shot.scaleFactor,
    // Tells the overlay renderer whether to offer the scroll-capture UI (L key /
    // scroll toolbar) — 'scroll' when this session was started via the "長截圖"
    // tray item, 'normal' for the regular single-frame capture.
    mode: session ? session.mode : 'normal',
  };
  // [scroll-debug] `test` is added ONLY when at least one debug/E2E env var is
  // set — absent entirely in a normal run, so the arm payload (and every
  // renderer-side branch keyed off `shot.test`) is byte-for-byte unchanged in
  // production. See main.js's env var contract comment for what each flag does.
  if (SCROLL_DEBUG || TEST_RECT || Number.isFinite(TEST_AUTOFINISH_MS) || TEST_AUTOSCROLL) {
    const test = {};
    if (SCROLL_DEBUG) test.debug = true;
    if (TEST_RECT) test.rect = TEST_RECT;
    if (Number.isFinite(TEST_AUTOFINISH_MS)) test.autofinishMs = TEST_AUTOFINISH_MS;
    if (TEST_AUTOSCROLL) test.autoscroll = true;
    payload.test = test;
    scrollDebugLog(`[main] arm payload: ${JSON.stringify(payload)}`);
  }
  if (rec.ready && rec.win && !rec.win.isDestroyed()) {
    rec.win.webContents.send('overlay:arm', payload);
    positionAndShow(rec, shot.bounds);
  } else {
    // Renderer not loaded yet (first capture): send on 'overlay:ready'.
    rec.pendingArm = { payload, bounds: shot.bounds };
  }
}

/**
 * Hide all overlays in the pool EXCEPT `keep`, WITHOUT clearing the preview
 * cache — used when a scroll-capture session narrows down to a single overlay
 * mid-session (the session is still live, so previews/session state must
 * survive). Contrast with hideAllOverlays(), which tears down the whole pool
 * at session end.
 */
function hideOverlaysExcept(keep) {
  for (const rec of pool) {
    if (rec === keep) continue;
    rec.active = false;
    rec.shot = null;
    rec.pendingArm = null;
    const w = rec.win;
    if (w && !w.isDestroyed()) {
      if (rec.ready) { try { w.webContents.send('overlay:disarm'); } catch { /* ignore */ } }
      if (w.isVisible()) w.hide();
      // These pooled windows are reused for the NEXT normal capture, so any
      // scroll-mode state (mouse passthrough, content protection) set on them
      // must not leak — see the matching restore in hideAllOverlays().
      try { w.setIgnoreMouseEvents(false); } catch { /* ignore */ }
      try { w.setContentProtection(false); } catch { /* ignore */ }
    }
  }
}

/** Hide all overlays in the pool and reset their renderer state for reuse. */
function hideAllOverlays() {
  for (const rec of pool) {
    rec.active = false;
    rec.shot = null;
    rec.pendingArm = null;
    const w = rec.win;
    if (w && !w.isDestroyed()) {
      if (rec.ready) { try { w.webContents.send('overlay:disarm'); } catch { /* ignore */ } }
      if (w.isVisible()) w.hide();
      // Undo any scroll-capture-only state (setIgnoreMouseEvents/
      // setContentProtection, set in the 'overlay:scroll-start' handler) so a
      // pooled window that was part of a scroll session is fully reset for the
      // next capture — a NORMAL capture reusing this window must still be able
      // to receive clicks. try/catch: harmless no-op on windows that were never
      // put into scroll mode.
      try { w.setIgnoreMouseEvents(false); } catch { /* ignore */ }
      try { w.setContentProtection(false); } catch { /* ignore */ }
    }
  }
}

/** Tear down the current session: hide overlays (kept for reuse), refocus main. */
function endSession() {
  if (!session) return;
  const s = session;
  session = null; // clear first so late IPC is ignored

  hideAllOverlays();
  // Overlays are disarmed; nothing references the preview JPEGs anymore.
  previews.clear();
  // session.scrollRec/scrollRect (if any) go away with `session` itself —
  // nothing else keys off them, so no explicit teardown is needed here.

  // Tear down the auto-scroll wheel-injection helper process (if this
  // session ever used it) — cheap to lazily restart on the NEXT scroll
  // session, and safe/near-instant no-op if it was never started (e.g. a
  // normal single-frame capture, or a scroll capture that never
  // auto-scrolled). Any 'overlay:auto-scroll-tick' IPC that arrives after
  // this point is already a no-op via the `session`/`scrollRec` guard at
  // the top of that handler.
  wheelInject.shutdown();

  const main = s.mainWindow;
  if (main && !main.isDestroyed()) {
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
  }
}

/**
 * Convert a DIP/CSS rect to a device-pixel crop rect for nativeImage.crop().
 * Rounds the edges, not offset+extent independently, so the right/bottom
 * edge stays put and the cropped size matches what the caller expects (the
 * overlay's px readout, or the scroll-capture selection width/height).
 * Clamps to the image bounds so crop() never throws on a 1px overshoot.
 * Shared by commitSelection() (single-frame capture) and the
 * 'overlay:grab-frame' handler (scroll-capture per-frame crop) — both crop a
 * DIP selection rect out of a device-pixel image using the same per-axis
 * sx/sy scale.
 */
function dipRectToDevice(rect, sx, sy, imgW, imgH) {
  let dx = Math.round(rect.x * sx);
  let dy = Math.round(rect.y * sy);
  let dw = Math.round((rect.x + rect.w) * sx) - dx;
  let dh = Math.round((rect.y + rect.h) * sy) - dy;

  if (dx < 0) { dw += dx; dx = 0; }
  if (dy < 0) { dh += dy; dy = 0; }
  if (dx + dw > imgW) dw = imgW - dx;
  if (dy + dh > imgH) dh = imgH - dy;

  return { x: dx, y: dy, width: Math.max(0, dw), height: Math.max(0, dh) };
}

/**
 * Commit a selection: DPI-correct crop, then deliver to the main window.
 * rect is in CSS/DIP px relative to the committing overlay's top-left.
 */
function commitSelection(rec, rect) {
  if (!session) return;
  const main = session.mainWindow;
  const shot = rec.shot;
  if (!shot) { endSession(); return; }

  const imgSize = shot.image.getSize(); // device pixels

  // DIP -> device pixels. (FR-IO-5: the nativeImage is in DEVICE pixels; the
  // overlay rect is in DIP/CSS pixels.) Use the ACTUAL image-to-DIP ratio
  // (sx/sy, derived from the returned image in makeShot) instead of the
  // OS-reported scaleFactor, so the crop is correct under fractional Windows
  // scaling and for thumbnails that were upscaled/letterboxed by the capturer.
  const sx = shot.sx || shot.scaleFactor || 1;
  const sy = shot.sy || shot.scaleFactor || 1;
  const deviceRect = dipRectToDevice(rect, sx, sy, imgSize.width, imgSize.height);
  // [diag] Final committed rect, both spaces — pairs with the per-candidate
  // '[diag] hover win' lines above to identify which window a click-to-frame
  // selection actually came from when a user reports a mis-sized capture.
  console.log(
    `[mechmark][diag] commit dip=${(+rect.x).toFixed(2)},${(+rect.y).toFixed(2)},${(+rect.w).toFixed(2)},${(+rect.h).toFixed(2)}`
    + ` device=${deviceRect.x},${deviceRect.y},${deviceRect.width},${deviceRect.height}`
    + ` img=${imgSize.width}x${imgSize.height}`,
  );

  if (deviceRect.width <= 0 || deviceRect.height <= 0) { endSession(); return; }

  const cropped = shot.image.crop(deviceRect);
  clipboard.writeImage(cropped);
  const dataUrl = cropped.toDataURL();

  // Deliver before teardown so the renderer is guaranteed the message.
  if (main && !main.isDestroyed()) {
    main.webContents.send('mechmark:capture', dataUrl);
  }
  endSession();
}

// ---- Hover window auto-pick ----
// After a capture's screenshot is taken, best-effort enumerate top-level
// windows and push each active overlay its own candidate rect list over
// 'overlay:windows' so the overlay can highlight whichever window the mouse
// is over and let a plain click frame it in one gesture. Entirely optional:
// wheelInject.enumTopWindows() may not exist yet (e.g. an in-progress
// wheel-inject.js build), may throw, or may resolve to nothing — every one
// of those just means no window ever gets highlighted; no other capture
// behaviour is affected. See the module doc at the top of this file for how
// this fits into startCapture()'s flow.

/**
 * Low 32 bits of a BrowserWindow's native handle, i.e. its real Win32 HWND
 * (HWNDs are always 32-bit values on Windows even under x64 — same
 * convention already used elsewhere in this file, e.g. the
 * 'overlay:auto-scroll-tick' handler's own getNativeWindowHandle() call).
 * Returns null if the window is gone or the handle can't be read.
 */
function getHwnd(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    return win.getNativeWindowHandle().readUInt32LE(0);
  } catch {
    return null;
  }
}

// DIP shaved off EACH side of a hover-picked window rect before it is pushed
// to the overlay (see the inset block in pushHoverWindows for the rationale).
// 2 DIP ≈ 2–3 physical px across common scale factors.
const HOVER_INSET_DIP = 2;

/**
 * Clamp a local-DIP rect { x, y, w, h } into [0, 0, W, H]. Returns null if it
 * doesn't intersect that box at all (fully off this display).
 */
function clampLocalRect(rect, W, H) {
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(W, rect.x + rect.w);
  const y1 = Math.min(H, rect.y + rect.h);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** True if `outer` fully contains `inner` (both local-DIP rects). */
function rectFullyContains(outer, inner) {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

/**
 * Drop any rect that is fully contained by an earlier (higher z-order, i.e.
 * more front-most) rect already kept — simple ShareX-style occlusion
 * culling. `rects` must already be in z-order (front-most first), which
 * enumTopWindows()'s contract plus the per-overlay filter below preserve.
 */
function cullFullyOccluded(rects) {
  const kept = [];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    let occluded = false;
    for (let j = 0; j < kept.length; j++) {
      if (rectFullyContains(kept[j], r)) { occluded = true; break; }
    }
    if (!occluded) kept.push(r);
  }
  return kept;
}

/**
 * Enumerate top-level windows (excluding this app's own pooled overlays and
 * the main window) and push each active overlay its own local-DIP, clamped,
 * occlusion-culled candidate rect list over 'overlay:windows'. Called
 * fire-and-forget from startCapture() right after every overlay is armed and
 * shown — never awaited by the caller, and never throws itself: every
 * failure mode (enumTopWindows missing/throwing, a dead overlay, a stale/
 * replaced session by the time enumeration finishes) is swallowed with, at
 * most, one console.warn.
 */
async function pushHoverWindows(sess) {
  if (!sess || typeof wheelInject.enumTopWindows !== 'function') return;
  try {
    const ignoreHwnds = [];
    for (const rec of pool) {
      const h = getHwnd(rec.win);
      if (h) ignoreHwnds.push(h);
    }
    const mainHwnd = getHwnd(sess.mainWindow);
    if (mainHwnd) ignoreHwnds.push(mainHwnd);

    let wins;
    try {
      wins = await wheelInject.enumTopWindows(ignoreHwnds);
    } catch (err) {
      console.warn('[mechmark] enumTopWindows failed (hover-highlight disabled this capture):', err && err.message);
      return;
    }
    if (session !== sess) return; // session ended/replaced while we were enumerating
    if (!Array.isArray(wins) || wins.length === 0) return;

    for (const rec of sess.active) {
      if (!rec || !rec.win || rec.win.isDestroyed() || !rec.shot) continue;
      const bounds = rec.shot.bounds; // this display's DIP bounds, global space

      // Physical origin + scale of THIS display, so each window rect can be
      // converted physical→local-DIP with FRACTIONAL precision. Going through
      // screen.screenToDipRect() here loses the fraction (it returns integer
      // DIPs): e.g. a window at physical x=416 on a 1.25× display is DIP
      // 332.8, which round-trips as 332 → device 415 — the committed crop
      // then starts 1 physical px OUTSIDE the window (the "thin black edge"
      // bug). Keeping the fraction end-to-end (clamp/cull/overlay/commit all
      // tolerate floats) makes dipRectToDevice() recover the exact physical
      // px. Per-display scaleFactor is safe here BECAUSE this is a
      // single-display-local conversion (each rect is clamped to this display
      // right below); cross-display/global conversions must still use the
      // screen.*() APIs.
      let physOrigin = null;
      let sf = 1;
      try {
        physOrigin = screen.dipToScreenPoint({ x: bounds.x, y: bounds.y });
        const disp = screen.getAllDisplays().find((d) => d.id === rec.shot.displayId);
        sf = (disp && disp.scaleFactor) || 1;
      } catch {
        physOrigin = null;
      }

      const local = [];
      for (const w of wins) {
        if (!w || !w.rect) continue;
        let rel;
        if (physOrigin) {
          rel = {
            x: (w.rect.x - physOrigin.x) / sf,
            y: (w.rect.y - physOrigin.y) / sf,
            w: w.rect.w / sf,
            h: w.rect.h / sf,
          };
        } else {
          // Fallback: integer-DIP conversion via the OS API (≤1px edge error).
          let dip;
          try {
            dip = screen.screenToDipRect(null, {
              x: Math.round(w.rect.x),
              y: Math.round(w.rect.y),
              width: Math.round(w.rect.w),
              height: Math.round(w.rect.h),
            });
          } catch {
            continue;
          }
          rel = {
            x: dip.x - bounds.x,
            y: dip.y - bounds.y,
            w: dip.width,
            h: dip.height,
          };
        }
        // Shave a hair off every side of a hover-picked window rect. Even a
        // mathematically exact crop still includes the window's own outermost
        // border pixels (DWM/app-drawn 1px dark edge), which users read as a
        // "black edge" artifact — per user decision (2026-07-19), losing a
        // couple of edge pixels beats keeping the border. Applies to the
        // highlight AND the committed crop (they must agree); drag-selection
        // rects are untouched.
        rel.x += HOVER_INSET_DIP;
        rel.y += HOVER_INSET_DIP;
        rel.w -= HOVER_INSET_DIP * 2;
        rel.h -= HOVER_INSET_DIP * 2;
        if (rel.w <= 0 || rel.h <= 0) continue;
        const clamped = clampLocalRect(rel, bounds.width, bounds.height);
        // [diag] One line per candidate per display: correlates the picked
        // highlight/commit rect back to a concrete hwnd when a user reports a
        // mis-sized selection (e.g. an oversized invisible layer got picked).
        const fmt = (r) => `${r.x.toFixed(2)},${r.y.toFixed(2)},${r.w.toFixed(2)},${r.h.toFixed(2)}`;
        console.log(
          `[mechmark][diag] hover win hwnd=${w.hwnd}`
          + ` phys=${w.rect.x},${w.rect.y},${w.rect.w},${w.rect.h}`
          + ` local=${clamped ? fmt(clamped) : 'offscreen'}`,
        );
        if (clamped) local.push(clamped);
      }
      const rects = cullFullyOccluded(local);
      console.log(`[mechmark][diag] hover push display=${rec.shot.displayId} candidates=${local.length} afterOcclusionCull=${rects.length}`);
      try {
        rec.win.webContents.send('overlay:windows', rects);
      } catch (err) {
        console.warn('[mechmark] overlay:windows send failed:', err && err.message);
      }
    }
  } catch (err) {
    console.warn('[mechmark] pushHoverWindows failed:', err && err.message);
  }
}

// ---- IPC handlers (installed once, guarded by `session`) ----
let ipcInstalled = false;
function installIpc() {
  if (ipcInstalled) return;
  ipcInstalled = true;

  // Pairs a scroll-capture overlay's getDisplayMedia() request with the SAME
  // desktopCapturer source its session already resolved via captureDisplays()
  // — this is what lets the renderer stream (GPU-composited, near-zero main-
  // process cost) instead of polling desktopCapturer.getSources() per frame.
  // Only the overlay that owns the live session's scrollRec may be paired;
  // every other request (there should be none from this app, but be defensive
  // against any stray getDisplayMedia() call) is rejected with callback(null),
  // which makes the renderer's getDisplayMedia() promise reject so it falls
  // back to the IPC grab-frame loop.
  electronSession.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const wc = webContents.fromFrame(request.frame);
    if (session && session.scrollRec && wc && wc.id === session.scrollRec.win.webContents.id) {
      callback({ video: { id: session.scrollRec.shot.sourceId, name: 'MechMark' } });
    } else {
      callback(null);
    }
  });

  // Renderer signals its overlay UI has loaded and is listening for 'overlay:arm'.
  ipcMain.on('overlay:ready', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const rec = pool.find((r) => r.win === win);
    if (!rec) return;
    rec.ready = true;
    if (rec.pendingArm) {
      const { payload, bounds } = rec.pendingArm;
      rec.pendingArm = null;
      if (!rec.win.isDestroyed()) {
        rec.win.webContents.send('overlay:arm', payload);
        positionAndShow(rec, bounds);
      }
    }
  });

  ipcMain.on('overlay:commit', (event, payload) => {
    if (!session) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    const rec = session.active.find((r) => r.win === win);
    if (!rec || !payload || !payload.rect) { endSession(); return; }
    commitSelection(rec, payload.rect);
  });

  ipcMain.on('overlay:cancel', () => {
    if (!session) return;
    endSession();
  });

  // ---- Scroll capture (long screenshot) ----
  // The RENDERER self-paces a ~300ms pull loop calling 'overlay:grab-frame';
  // main's job is (1) narrow the session down to a single display's overlay,
  // (2) make that overlay click-through + captured-media-safe, (3) answer
  // each grab-frame pull with a fresh desktopCapturer thumbnail cropped to
  // the selection (see the 'overlay:grab-frame' handler below), and
  // (4) receive the final stitched PNG and route it through the normal
  // mechmark:capture path.
  //
  // The renderer's PRIMARY frame source is a getDisplayMedia() stream paired,
  // via setDisplayMediaRequestHandler() below, to the exact desktopCapturer
  // source this session already resolved — GPU-composited and essentially
  // free for the main process, unlike polling desktopCapturer.getSources()
  // every frame. Electron 31 + Windows 11 bakes the mouse cursor into every
  // MediaStream frame with no way to suppress it, so the renderer tracks the
  // OS cursor position itself (seeded below, updated via mousemove while
  // click-through) and reports a cursorRect per frame for the stitcher to
  // exclude/patch. If getDisplayMedia() is unavailable/rejected, the renderer
  // falls back to the desktopCapturer per-frame pull below ('overlay:grab-frame'),
  // which never includes the cursor and so reports cursorRect: null.

  // Renderer has framed its scroll-capture rect and is about to start its
  // grab-frame pull loop; rect is DIP, relative to the sender's own overlay.
  ipcMain.on('overlay:scroll-start', (e, payload) => {
    if (!session) return;
    const win = BrowserWindow.fromWebContents(e.sender);
    const rec = session.active.find((r) => r.win === win);
    if (!rec || !payload) return;

    session.scrollRec = rec;
    session.scrollRect = payload.rect;
    scrollDebugLog(`[main] overlay:scroll-start rect=${JSON.stringify(payload.rect)}`); // [scroll-debug]

    // Other displays' overlays (if any) are no longer needed for a
    // single-display scroll capture — hide them but keep `rec` and the
    // in-flight session (previews) alive.
    hideOverlaysExcept(rec);

    // setContentProtection excludes the overlay window from ANY screen
    // capture of it (via SetWindowDisplayAffinity under the hood — applies
    // equally to the 'overlay:grab-frame' desktopCapturer thumbnails), so the
    // overlay's own chrome/selection UI never ends up baked into the
    // scrolled screenshot. Only supported from Windows 10 2004 (build 19041)
    // onward — process.getSystemVersion() is unreliable below that, so just
    // skip it on older builds rather than risk throwing.
    const buildStr = process.getSystemVersion().split('.')[2];
    const build = Number(buildStr);
    if (Number.isFinite(build) && build >= 19041) {
      try { rec.win.setContentProtection(true); } catch { /* best-effort */ }
    }

    // Click-through: the overlay stays visible/on-top for its selection
    // rectangle chrome, but must not block clicks reaching the app/page being
    // scrolled underneath it. { forward: true } still delivers mouse events to
    // the renderer so it can track pointer state if needed.
    try { rec.win.setIgnoreMouseEvents(true, { forward: true }); } catch { /* best-effort */ }

    // Hand the renderer the CURRENT cursor position (relative to this
    // overlay's own DIP top-left) so it can seed cursorRect exclusion before
    // the first frame is pushed to the stitcher. screen.getCursorScreenPoint()
    // is DIP screen coordinates; rec.shot.bounds is this display's DIP bounds.
    let cursorPos = null;
    try {
      const p = screen.getCursorScreenPoint();
      cursorPos = { x: p.x - rec.shot.bounds.x, y: p.y - rec.shot.bounds.y };
    } catch {
      cursorPos = null;
    }

    // Tells the renderer click-through/content-protection are set up and
    // hands it the seed cursor position before it starts pulling frames
    // (stream first, falling back to 'overlay:grab-frame').
    scrollDebugLog(`[main] overlay:scroll-ready cursorPos=${JSON.stringify(cursorPos)}`); // [scroll-debug]
    e.sender.send('overlay:scroll-ready', { cursorPos });
  });

  // Renderer toggles click-through on/off during the scroll session (e.g. to
  // let the user interact with its own floating controls vs. the page below).
  ipcMain.on('overlay:set-ignore-mouse', (e, ignore) => {
    if (!session) return;
    const win = BrowserWindow.fromWebContents(e.sender);
    const rec = session.active.find((r) => r.win === win);
    if (!rec) return;
    try { rec.win.setIgnoreMouseEvents(!!ignore, { forward: true }); } catch { /* best-effort */ }
  });

  // Polled once per grabTick by the scroll-capture overlay while it is
  // click-through ({ forward: true }): renderer-side mousemove events are NOT
  // reliably delivered under click-through on Windows, so lastCursorDIP would
  // otherwise stay frozen at the scroll-ready seed value for the whole
  // capture (breaking both cursorRect exclusion in the stitcher and the
  // toolbar hover click-through toggle). Returns { x, y } in DIP, relative to
  // the scroll session's own overlay top-left — same frame as the seed handed
  // over in 'overlay:scroll-ready'. Guarded exactly like 'overlay:grab-frame':
  // only the overlay that owns the live scroll session may poll, and any
  // failure (no session yet, no scrollRec, wrong sender, screen API throwing)
  // resolves to null so the renderer just keeps its last-known position.
  ipcMain.handle('overlay:get-cursor', (event) => {
    if (!session || !session.scrollRec) return null;
    const rec = session.scrollRec;
    if (event.sender !== rec.win.webContents) return null;
    try {
      const p = screen.getCursorScreenPoint();
      return { x: p.x - rec.shot.bounds.x, y: p.y - rec.shot.bounds.y };
    } catch {
      return null;
    }
  });

  // DIP px, inset from the capture selection's right edge, that the
  // auto-scroll anchor point sits at (see the handler below). This is no
  // longer where a real OS cursor gets parked (see POSTMESSAGE ROUTE below) —
  // it is now purely the coordinate baked into the WM_MOUSEWHEEL's lParam and
  // handed back as `anchorDIP` for the renderer's own logging/bookkeeping.
  // Kept away from the selection's edges for the same reason as before: some
  // pages treat "wheel event coordinates in the scrollbar gutter" specially.
  const AUTO_SCROLL_ANCHOR_INSET_DIP = 12;

  // PHYSICAL/device-px half-size of the temporary window-region hole punched
  // out of the overlay around the anchor point — see wheel-inject.js's
  // module doc (the "WHY punchHole()/clearHole() EXIST" section) for the
  // full E2E-diagnosed root cause this works around. Still used by: (a) the
  // LEGACY SendInput+moveCursor route (runLegacyAutoScrollTick, below) on
  // every tick, exactly as before, and (b) the PostMessage route's hwnd
  // resolution (resolvePostWheelTarget, below) ONLY as a defensive retry, not
  // on every tick — see the POSTMESSAGE ROUTE section of wheel-inject.js's
  // module doc for why WindowFromPoint should not normally need it at all.
  const AUTO_SCROLL_HOLE_HALF_PX = 24;

  /** Diagnostics-only: keep an untrusted window title short and single-line in logs. */
  function truncateTitleForLog(title) {
    if (!title) return '';
    const s = String(title).replace(/[\r\n]+/g, ' ');
    return s.length > 40 ? s.slice(0, 40) + '…' : s;
  }

  /**
   * Resolve the real target HWND under a PHYSICAL screen point for the
   * PostMessage route. WindowFromPoint (see wheel-inject.js's
   * resolveWindowAt()) is expected to already skip `overlayHwnd` (this
   * capture's own click-through overlay), but as a belt-and-braces check —
   * in case that assumption doesn't hold on some Windows build/config — if
   * the first resolution comes back as 0 or exactly `overlayHwnd`, punch a
   * temporary hole in the overlay (the same mechanism the legacy route uses
   * every tick) and resolve again with the overlay genuinely absent, then
   * always restore the overlay's region afterward. Returns a plain number
   * hwnd, or null if no usable (non-overlay) window could be resolved.
   */
  async function resolvePostWheelTarget(overlayHwnd, physical) {
    let hwnd = 0;
    try {
      hwnd = Number(await wheelInject.resolveWindowAt(physical.x, physical.y)) || 0;
    } catch (err) {
      scrollDebugLog(`[main] resolvePostWheelTarget: resolveWindowAt failed: ${err && err.message}`);
      hwnd = 0;
    }
    if (!hwnd || (overlayHwnd && hwnd === overlayHwnd)) {
      scrollDebugLog(`[main] resolvePostWheelTarget: initial resolve=${hwnd} looks like the overlay itself (or none) — punching hole and retrying`);
      if (overlayHwnd) {
        const hole = {
          left: physical.x - AUTO_SCROLL_HOLE_HALF_PX,
          top: physical.y - AUTO_SCROLL_HOLE_HALF_PX,
          right: physical.x + AUTO_SCROLL_HOLE_HALF_PX,
          bottom: physical.y + AUTO_SCROLL_HOLE_HALF_PX,
        };
        try {
          await wheelInject.punchHole(overlayHwnd, hole);
          try {
            hwnd = Number(await wheelInject.resolveWindowAt(physical.x, physical.y)) || 0;
          } catch (err) {
            scrollDebugLog(`[main] resolvePostWheelTarget: retry resolveWindowAt failed: ${err && err.message}`);
            hwnd = 0;
          }
        } finally {
          try { await wheelInject.clearHole(overlayHwnd); } catch { /* best-effort */ }
        }
      }
    }
    if (!hwnd || (overlayHwnd && hwnd === overlayHwnd)) {
      scrollDebugLog('[main] resolvePostWheelTarget: could not resolve a usable non-overlay target hwnd');
      return null;
    }
    let title = '';
    try { title = truncateTitleForLog(await wheelInject.getWindowTitle(hwnd)); } catch { /* diagnostics only */ }
    scrollDebugLog(`[main] resolvePostWheelTarget: resolved hwnd=${hwnd} title="${title}"`);
    return hwnd;
  }

  /**
   * Legacy SendInput auto-scroll tick (the pre-fix cursor-hijack route, kept
   * as an automatic fallback only): (a) forced for the rest of a run by the
   * renderer's auto loop once PostMessage ticks report success but the
   * stitched height stops growing for a couple of steps in a row — see
   * overlay.js's autoStep(), which flips `legacy: true` in its
   * autoScrollTick() call in that case — and (b) used as a same-tick safety
   * net here in main whenever the PostMessage route itself technically fails
   * (hwnd resolution or PostMessage() call failure, even after one retry).
   *
   * Uses wheelInject.wheelTickPreservingCursor() (move -> wheel -> restore,
   * all inside one native call) rather than the old moveCursor()+wheelTick()
   * pair: a scratchpad experiment (isolated Edge instance, CDP-verified
   * window.scrollY) confirmed no PostMessage/SendMessage/UIA route reaches
   * Edge without moving the real cursor at all (see wheelTickPreservingCursor's
   * own doc comment in wheel-inject.js for the full experiment summary), so
   * this route still visibly flickers the OS cursor to the anchor and back on
   * every tick — but it no longer leaves the cursor stranded at the anchor
   * for the rest of the capture session the way the plain sequence did.
   */
  async function runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP) {
    if (overlayHwnd) {
      const hole = {
        left: physical.x - AUTO_SCROLL_HOLE_HALF_PX,
        top: physical.y - AUTO_SCROLL_HOLE_HALF_PX,
        right: physical.x + AUTO_SCROLL_HOLE_HALF_PX,
        bottom: physical.y + AUTO_SCROLL_HOLE_HALF_PX,
      };
      try {
        await wheelInject.punchHole(overlayHwnd, hole);
        scrollDebugLog(`[main] auto-scroll-tick[legacy] punchHole ok hole=${JSON.stringify(hole)}`);
      } catch (err) {
        // Best-effort: proceed with the tick anyway (this is exactly the
        // pre-fix behaviour) rather than aborting the whole step over a
        // hole-punch failure alone.
        scrollDebugLog(`[main] auto-scroll-tick[legacy] punchHole failed: ${err && err.message}`);
      }
    }
    try {
      await wheelInject.wheelTickPreservingCursor(notches, physical.x, physical.y);
      scrollDebugLog('[main] auto-scroll-tick[legacy] wheelTickPreservingCursor ok');
      return { ok: true, anchorDIP };
    } catch (err) {
      scrollDebugLog(`[main] auto-scroll-tick[legacy] failed: ${err && err.message}`);
      return { ok: false };
    } finally {
      if (overlayHwnd) {
        try {
          await wheelInject.clearHole(overlayHwnd);
          scrollDebugLog('[main] auto-scroll-tick[legacy] clearHole ok');
        } catch (err) {
          scrollDebugLog(`[main] auto-scroll-tick[legacy] clearHole failed: ${err && err.message}`);
        }
      }
    }
  }

  // Auto-scroll (long-screenshot) tick: inject one native wheel event aimed
  // at a fixed anchor inside the scroll-capture selection. This handler only
  // performs ONE tick per call — the auto-scroll LOOP (timing, frame
  // grabbing, stitching, deciding when to stop) lives entirely in the
  // overlay renderer and is out of scope here. Guarded exactly like
  // 'overlay:get-cursor'/'overlay:grab-frame': only the overlay that owns the
  // live scroll session may call this, and any failure (no session, wrong
  // sender, injection error) resolves to { ok: false } rather than throwing,
  // so a renderer polling loop can just treat a false response as "try again
  // next tick" / "give up".
  //
  // DEFAULT ROUTE: PostMessage(WM_MOUSEWHEEL) straight to a resolved target
  // HWND — no cursor movement at all (see wheel-inject.js's module doc,
  // POSTMESSAGE ROUTE section, for the full rationale: the previous
  // SendInput+moveCursor route visibly hijacked the real OS cursor on every
  // tick and, by parking a real cursor over the page, triggered hover UI that
  // polluted the stitched screenshot). The target hwnd is resolved ONCE per
  // scroll session (cached on session.postWheelHwnd, which lives exactly as
  // long as `session` itself — see endSession()) and reused for every
  // subsequent tick; no punchHole/moveCursor is needed once cached.
  //
  // `payload.legacy === true` (set by overlay.js's auto loop once it has
  // observed PostMessage ticks succeeding but the stitched height stalling —
  // see overlay.js's autoStep()) forces the OLD SendInput+moveCursor route
  // unconditionally for this (and, per overlay.js's own bookkeeping, every
  // subsequent) tick, to distinguish "genuinely reached the bottom" from
  // "this target silently ignores PostMessage'd wheel events".
  ipcMain.handle('overlay:auto-scroll-tick', async (event, payload) => {
    // [scroll-debug] logged unconditionally (scrollDebugLog is itself a
    // cheap no-op unless MECHMARK_SCROLL_DEBUG is set) so the FULL guard
    // chain below is visible in the session log even when a guard rejects
    // before any anchor/inject work happens — this is the handler the
    // diagnostic task singled out as previously fully un-instrumented.
    scrollDebugLog(`[main] overlay:auto-scroll-tick enter payload=${JSON.stringify(payload)} hasSession=${!!session} hasScrollRec=${!!(session && session.scrollRec)}`);
    if (!session || !session.scrollRec) {
      scrollDebugLog('[main] overlay:auto-scroll-tick reject: no session/scrollRec');
      return { ok: false };
    }
    const rec = session.scrollRec;
    if (event.sender !== rec.win.webContents) {
      scrollDebugLog('[main] overlay:auto-scroll-tick reject: sender mismatch');
      return { ok: false };
    }
    const rect = session.scrollRect;
    if (!rect) {
      scrollDebugLog('[main] overlay:auto-scroll-tick reject: no scrollRect');
      return { ok: false };
    }

    const notches = payload && Number.isFinite(payload.notches) ? Math.trunc(payload.notches) : 0;
    if (notches === 0) {
      scrollDebugLog(`[main] overlay:auto-scroll-tick reject: notches=0 (raw=${payload && payload.notches})`);
      return { ok: false };
    }
    const legacyRequested = !!(payload && payload.legacy);

    // Anchor in the frame the renderer already tracks cursor exclusion in
    // (DIP, relative to THIS overlay's own top-left — same frame as
    // session.scrollRect itself and as the cursorPos/lastCursorDIP values
    // handed over by 'overlay:scroll-ready'/'overlay:get-cursor'), so the
    // renderer can feed this straight into its existing cursorRect
    // exclusion logic without any extra coordinate conversion.
    const anchorDIP = {
      x: rect.x + rect.w - AUTO_SCROLL_ANCHOR_INSET_DIP,
      y: rect.y + rect.h / 2,
    };
    // Global DIP screen point (session.scrollRec.shot.bounds is this
    // display's DIP bounds in Electron's global screen space) — the space
    // screen.dipToScreenPoint() expects.
    const globalDip = {
      x: Math.round(rec.shot.bounds.x + anchorDIP.x),
      y: Math.round(rec.shot.bounds.y + anchorDIP.y),
    };

    let overlayHwnd = null;
    try {
      const hwndBuf = rec.win.getNativeWindowHandle();
      // HWNDs are always 32-bit values on Windows even under x64 — the low
      // 32 bits of the native handle buffer (always little-endian on the
      // platforms Electron/win32 targets) is the actual handle value.
      overlayHwnd = hwndBuf.readUInt32LE(0);
    } catch (err) {
      scrollDebugLog(`[main] overlay:auto-scroll-tick getNativeWindowHandle failed: ${err && err.message}`);
    }

    let physical;
    try {
      // dipToScreenPoint (Windows-only) converts through the real Win32
      // per-monitor-DPI APIs, correctly handling arbitrary monitor layouts
      // and mixed scale factors — deliberately NOT reimplemented with
      // manual scaleFactor math here (see wheel-inject.js's module doc for
      // why that's fragile for anything but a single display).
      physical = screen.dipToScreenPoint(globalDip);
    } catch (err) {
      scrollDebugLog(`[main] overlay:auto-scroll-tick dipToScreenPoint failed: ${err && err.message}`);
      return { ok: false };
    }
    scrollDebugLog(`[main] overlay:auto-scroll-tick anchorDIP=${JSON.stringify(anchorDIP)} globalDip=${JSON.stringify(globalDip)} physical=${JSON.stringify(physical)} notches=${notches} overlayHwnd=${overlayHwnd} legacyRequested=${legacyRequested}`);

    if (legacyRequested) {
      return runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP);
    }

    try {
      if (!session.postWheelHwnd) {
        const resolved = await resolvePostWheelTarget(overlayHwnd, physical);
        if (!resolved) {
          scrollDebugLog('[main] overlay:auto-scroll-tick postWheel: hwnd resolution failed, using legacy route for this tick');
          return runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP);
        }
        session.postWheelHwnd = resolved;
      } else {
        // Cheap staleness check: the cached hwnd could have been destroyed
        // (target window closed/navigated mid-session) since the last tick —
        // re-resolve rather than PostMessage into a dead handle.
        let stillValid = false;
        try { stillValid = await wheelInject.isWindowValid(session.postWheelHwnd); } catch { stillValid = false; }
        if (!stillValid) {
          scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel: cached hwnd=${session.postWheelHwnd} no longer valid, re-resolving`);
          const resolved = await resolvePostWheelTarget(overlayHwnd, physical);
          if (!resolved) return runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP);
          session.postWheelHwnd = resolved;
        }
      }

      try {
        await wheelInject.postWheel(session.postWheelHwnd, notches, physical.x, physical.y);
        scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel ok hwnd=${session.postWheelHwnd}`);
        return { ok: true, anchorDIP };
      } catch (err) {
        scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel failed once (hwnd=${session.postWheelHwnd}): ${err && err.message} — re-resolving hwnd and retrying once`);
        const resolved = await resolvePostWheelTarget(overlayHwnd, physical);
        if (!resolved) return runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP);
        session.postWheelHwnd = resolved;
        try {
          await wheelInject.postWheel(session.postWheelHwnd, notches, physical.x, physical.y);
          scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel ok on retry hwnd=${session.postWheelHwnd}`);
          return { ok: true, anchorDIP };
        } catch (err2) {
          scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel failed twice (hwnd=${session.postWheelHwnd}): ${err2 && err2.message} — using legacy route for this tick`);
          return runLegacyAutoScrollTick(overlayHwnd, physical, notches, anchorDIP);
        }
      }
    } catch (err) {
      scrollDebugLog(`[main] overlay:auto-scroll-tick postWheel path failed unexpectedly: ${err && err.message}`);
      return { ok: false };
    }
  });

  // Final stitched screenshot from the scroll-capture renderer.
  ipcMain.on('overlay:scroll-commit', (e, payload) => {
    if (!session || !session.scrollRec) return;
    if (e.sender !== session.scrollRec.win.webContents) return; // ignore stray senders
    if (!payload || !payload.png) { endSession(); return; }

    const raw = payload.png;
    const buf = Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);
    const img = nativeImage.createFromBuffer(buf);
    clipboard.writeImage(img);
    // Build the data URL directly from the PNG bytes we already have instead
    // of img.toDataURL() (which would re-encode the bitmap through nativeImage
    // and lose nothing but waste time/CPU on a multi-megapixel stitched image).
    const dataUrl = 'data:image/png;base64,' + buf.toString('base64');

    // [scroll-debug] save the final stitched image to disk for offline
    // inspection — only when MECHMARK_SCROLL_DEBUG is set.
    if (SCROLL_DEBUG) {
      try {
        const dir = scrollDebugDir();
        mkdirSync(dir, { recursive: true });
        const p = join(dir, `stitched-${Date.now()}.png`);
        writeFileSync(p, buf);
        scrollDebugLog(`[main] stitched PNG saved: ${p} (${payload.width}x${payload.height})`);
      } catch (err) {
        scrollDebugLog(`[main] stitched PNG save failed: ${err && err.message}`);
      }
    }

    const main = session.mainWindow;
    if (main && !main.isDestroyed()) {
      main.webContents.send('mechmark:capture', dataUrl);
    }
    endSession();
  });

  // [scroll-debug] Every 5th frame the overlay renderer hands over as a
  // downsampled JPEG dataURL (see overlay.js's sendDebugFrame) while
  // MECHMARK_SCROLL_DEBUG is set — saved to disk, capped at 60 total per
  // capture session (debugFrameCount, reset in startCapture()). No-op
  // (payload never even gets sent by the renderer) when the flag is unset.
  ipcMain.on('overlay:debug-frame', (_e, payload) => {
    if (!SCROLL_DEBUG || !payload || !payload.dataUrl) return;
    if (debugFrameCount >= 60) return;
    try {
      const dir = scrollDebugDir();
      mkdirSync(dir, { recursive: true });
      const base64 = String(payload.dataUrl).split(',')[1] || '';
      const buf = Buffer.from(base64, 'base64');
      const p = join(dir, `frame-${payload.seq || (debugFrameCount + 1)}.jpg`);
      writeFileSync(p, buf);
      debugFrameCount++;
      scrollDebugLog(`[main] debug frame saved: ${p}`);
    } catch (err) {
      scrollDebugLog(`[main] debug frame save failed: ${err && err.message}`);
    }
  });

  // Pulled by the scroll-capture overlay's self-paced ~300ms loop. Grabs a
  // fresh desktopCapturer thumbnail of the scroll session's display, crops it
  // to the selection rect (device px), and returns raw BGRA pixels — no
  // MediaStream involved, so no baked-in cursor (see the comment block above
  // 'overlay:scroll-start' for why). Returns null on any failure; the
  // renderer treats that as "try again next tick" up to a small retry cap.
  ipcMain.handle('overlay:grab-frame', async (event) => {
    if (!session || !session.scrollRec) return null;
    const rec = session.scrollRec;
    // Only the overlay that actually owns this scroll session may pull
    // frames — mirrors the sender check on 'overlay:scroll-commit'.
    if (event.sender !== rec.win.webContents) return null;

    try {
      const d = screen.getAllDisplays().find((disp) => disp.id === rec.shot.displayId);
      if (!d) return null;

      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.round(d.bounds.width * d.scaleFactor),
          height: Math.round(d.bounds.height * d.scaleFactor),
        },
      });
      if (sources.length === 0) return null;

      // Same match priority as captureDisplays(): prefer re-matching the
      // exact source this session started on, fall back to display_id, then
      // to whatever's left rather than fail the whole capture outright.
      let src = sources.find((s) => s.id === rec.shot.sourceId);
      if (!src) src = sources.find((s) => s.display_id && s.display_id === String(d.id));
      if (!src) src = sources[0];
      if (!src || !src.thumbnail) return null;

      const img = src.thumbnail;
      const sz = img.getSize(); // device pixels actually returned (see makeShot's sx/sy note)
      const sx = d.bounds.width > 0 ? sz.width / d.bounds.width : 1;
      const sy = d.bounds.height > 0 ? sz.height / d.bounds.height : 1;

      const deviceRect = dipRectToDevice(session.scrollRect, sx, sy, sz.width, sz.height);
      if (deviceRect.width <= 0 || deviceRect.height <= 0) return null;

      const cropped = img.crop(deviceRect);
      const size = cropped.getSize();
      // toBitmap() returns raw BGRA pixels (no PNG/JPEG encode) — cheapest
      // possible payload for a ~3fps IPC pull loop. Electron marshals the
      // Buffer to a Uint8Array on the renderer side automatically.
      return { data: cropped.toBitmap(), width: size.width, height: size.height };
    } catch {
      return null;
    }
  });
}

/**
 * Prewarm the capture pipeline so the FIRST hotkey press isn't a cold start.
 * Safe to call multiple times; cheap and best-effort.
 */
export function prewarmCapture() {
  installIpc();
  // Pre-create an overlay window PER DISPLAY so the first capture never has to
  // cold-create/loadURL one — on multi-monitor setups only the first overlay
  // used to be warm and the rest paid the cold-start cost at first hotkey.
  ensurePool(Math.max(1, screen.getAllDisplays().length));
  // Warm desktopCapturer's internal pipeline with a 1px probe (result ignored).
  const t1 = Date.now();
  desktopCapturer
    .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
    .then(() => {
      console.log(`[mechmark][diag] prewarm 1x1 probe took=${Date.now() - t1}ms`);
      // [diag] Also time a FULL-RES probe to learn whether the multi-second cost
      // is one-time pipeline init (this makes the next real capture fast) or a
      // genuine per-call cost (this stays slow every time).
      let maxW = 0, maxH = 0;
      for (const d of screen.getAllDisplays()) {
        const sf = d.scaleFactor || 1;
        maxW = Math.max(maxW, Math.round(d.bounds.width * sf));
        maxH = Math.max(maxH, Math.round(d.bounds.height * sf));
      }
      const t2 = Date.now();
      return desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: maxW, height: maxH } })
        .then(() => console.log(`[mechmark][diag] prewarm full-res ${maxW}x${maxH} probe took=${Date.now() - t2}ms`));
    })
    .catch(() => { /* best-effort */ })
    .finally(() => {
      // Start the keep-warm ticker only after the initial prewarm probes have
      // resolved (whether they succeeded or not) — no point overlapping a
      // keep-warm tick with the prewarm sequence itself.
      startKeepWarm();
    });
}

// ---- Capture-pipeline keep-warm ----
// desktopCapturer.getSources() is cheap (~675ms) while Chromium's screen-
// capture pipeline is "hot" but pays a multi-second cold-start cost
// (2300-3300ms observed) after it's been idle a while. prewarmCapture()
// only warms it once, right after the main window loads; a keep-warm ticker
// re-probes periodically for the lifetime of the app so a hotkey press
// hours into a session is still hitting a warm pipeline.
const KEEP_WARM_INTERVAL_MS = 20000;
let keepWarmTimer = null;
let keepWarmProbeInFlight = false;
let keepWarmTickCount = 0;
let keepWarmErrorLogged = false;

function keepWarmTick() {
  // Skip if a probe from the previous tick hasn't resolved yet, or a REAL
  // capture (startCapture) is currently in flight, or an overlay session is
  // still alive (module-level `session` — e.g. the user is mid drag-select,
  // or a long-screenshot auto-scroll + stitching run is in progress after
  // startCapture() has already returned and reset captureInProgress). Never
  // contend with an actual user-facing capture, in flight OR still open, for
  // the same desktopCapturer pipeline — a stray getSources() during scroll-
  // capture stitching can visibly drop frames/stutter.
  if (keepWarmProbeInFlight || captureInProgress || session) return;
  keepWarmProbeInFlight = true;
  const t0 = Date.now();
  desktopCapturer
    .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
    .then(() => {
      keepWarmTickCount++;
      // Log every 10th tick only — a 20s interval means this is still once
      // every ~3-4 minutes, enough to spot a pipeline that's gone cold again
      // without flooding the log.
      if (keepWarmTickCount % 10 === 0) {
        console.log(`[mechmark][diag] keep-warm probe #${keepWarmTickCount} took=${Date.now() - t0}ms`);
      }
    })
    .catch((err) => {
      if (!keepWarmErrorLogged) {
        keepWarmErrorLogged = true;
        console.warn('[mechmark][diag] keep-warm probe failed (will keep retrying silently):', err && err.message);
      }
    })
    .finally(() => { keepWarmProbeInFlight = false; });
}

/** Start the keep-warm ticker. Idempotent — safe to call multiple times. */
export function startKeepWarm() {
  if (keepWarmTimer) return;
  console.log(`[mechmark][diag] keep-warm ticker started (every ${KEEP_WARM_INTERVAL_MS}ms)`);
  keepWarmTimer = setInterval(keepWarmTick, KEEP_WARM_INTERVAL_MS);
  // Node's Timeout#unref() lets the interval NOT hold the process open by
  // itself — Electron's main process already has other things (windows,
  // tray) keeping it alive, so this just avoids the timer being one more
  // reason a clean shutdown could stall. No-op if unref isn't available.
  if (typeof keepWarmTimer.unref === 'function') keepWarmTimer.unref();
}

/**
 * Stop the keep-warm ticker. Called from main.js's app 'will-quit' handler
 * so the interval doesn't (in principle) outlive the app; safe/no-op if
 * never started.
 */
export function stopKeepWarm() {
  if (keepWarmTimer) {
    clearInterval(keepWarmTimer);
    keepWarmTimer = null;
  }
}

// Hide a window and wait until it has actually left the screen. hide() only
// flips the visibility flag synchronously; on Windows the DWM compositor can
// take another frame or two to paint the window away, so a screenshot grabbed
// too soon still contains it. There is no Electron event for "compositor has
// repainted", so we combine the two signals we do have — the window's own
// 'hide' event (Electron has processed the request) plus a short settle delay
// for the compositor — and cap the whole wait so a dropped event can never
// stall a capture.
function hideAndSettle(win, { settleMs = 180, capMs = 500 } = {}) {
  // Nothing to settle if there's no window, it's gone, or it's not actually
  // on screen — covers both "hidden to tray" (isVisible() false) and
  // minimized (some Windows configs still report isVisible() true while
  // minimized, so check both explicitly rather than relying on isVisible()
  // alone).
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let settleTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (settleTimer) clearTimeout(settleTimer);
      win.removeListener('hide', onHide);
      resolve();
    };
    const onHide = () => { settleTimer = setTimeout(finish, settleMs); };
    win.once('hide', onHide);
    setTimeout(finish, capMs); // hard cap: a dropped 'hide' can never stall capture
    win.hide();
  });
}

/**
 * Entry point invoked by electron/main.js.
 * @param {import('electron').BrowserWindow|null} mainWindow
 * @param {{ mode?: 'normal'|'scroll', hotkeyAt?: number }} [opts] -
 *   mode:'scroll' arms overlays for the scroll-capture (long screenshot) flow
 *   instead of a single frame. hotkeyAt: Date.now() timestamp taken by
 *   main.js's global-shortcut handler at the moment the hotkey fired — used
 *   ONLY for the end-to-end 'hotkey→shown' diagnostic below; omitted (and the
 *   log segment skipped) when startCapture was triggered some other way
 *   (tray menu, renderer IPC), since those have no comparable "press" moment.
 */
export async function startCapture(mainWindow, opts = {}) {
  // Re-entrancy guard: if a capture is already in progress, ignore.
  if (session) return;
  captureInProgress = true;
  try {
    installIpc();
    debugFrameCount = 0; // [scroll-debug] fresh 60-frame budget per capture session

    // Hide the main window BEFORE grabbing the screenshot. captureDisplays()
    // snapshots the desktop to build the overlay's frozen background; if MechMark
    // is still on screen it gets baked into that surface and the user ends up
    // framing (and screenshotting) their own window. See hideAndSettle() for why
    // this waits rather than just calling hide().
    await hideAndSettle(mainWindow);

    const t0 = Date.now(); // after the hide/settle wait, so the timing log reflects capture only
    const { displays, byDisplayId, timing } = await captureDisplays();
    if (byDisplayId.size === 0) {
      console.warn('[mechmark] capture: no display screenshots available.');
      // Surface a user-visible error instead of failing silently (e.g. when
      // every source.display_id was empty AND the aspect fallback found nothing).
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send(
          'mechmark:capture-error',
          'Screen capture failed: no display could be matched to a capture source. ' +
            'This can happen on some GPU/driver or remote-desktop configurations.',
        );
      }
      return;
    }

    // Only the displays we actually have a shot for get an overlay. (The main
    // window was already hidden above, before the capture snapshot was taken.)
    const targets = displays.filter((d) => byDisplayId.has(d.id));

    ensurePool(targets.length);
    session = { mainWindow, active: [], mode: opts && opts.mode === 'scroll' ? 'scroll' : 'normal' };

    for (let i = 0; i < targets.length; i++) {
      const d = targets[i];
      const shot = byDisplayId.get(d.id);
      const rec = pool[i];
      if (!rec || !rec.win || rec.win.isDestroyed()) continue;
      session.active.push(rec);
      armAndShow(rec, shot);
    }

    // Edge case: no overlay could be armed.
    if (session.active.length === 0) {
      endSession();
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
      return;
    }

    // Hover window auto-pick: best-effort, fire-and-forget — must never block
    // the overlay from showing, so it is NOT awaited here. Runs after every
    // overlay is already armed/shown, keeping the screenshot<->enumeration
    // gap as short as possible. See pushHoverWindows()'s own doc comment for
    // the full degrade path (missing/throwing enumTopWindows, stale session,
    // dead overlay, etc. all silently no-op).
    pushHoverWindows(session);

    // Hotkey-to-overlay latency breakdown (arm = hide main + pool + arm/show).
    const total = Date.now() - t0;
    const hotkeyAt = opts && Number.isFinite(opts.hotkeyAt) ? opts.hotkeyAt : null;
    const hotkeySegment = hotkeyAt != null ? `, hotkey→shown ${Date.now() - hotkeyAt}ms` : '';
    console.log(
      `[mechmark] capture timing: sources ${timing.sources}ms, encode ${timing.encode}ms, ` +
        `arm ${total - timing.sources - timing.encode}ms (total ${total}ms, ${session.active.length} display(s)${hotkeySegment})`,
    );
  } finally {
    captureInProgress = false;
  }
}

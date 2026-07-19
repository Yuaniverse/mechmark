// ===== MechMark overlay UI (Phase 3) =====
// Talks ONLY through window.overlayHost (injected by overlay-preload.cjs).
// Renders the display's frozen screenshot dimmed, lets the user rubber-band a
// rectangle (bright inside the selection), shows a live px readout, commits on
// mouseup, cancels on Esc / right-click.
//
// All geometry here is in CSS/DIP px relative to this overlay's top-left, which
// is exactly what the main process expects in 'overlay:commit'. The DIP ->
// device-pixel scaling for the actual crop happens in the main process using
// the scaleFactor we were handed.
//
// --- Scroll (long-screenshot) capture ---
// When armed in 'scroll' mode (or toggled with L), a normal drag-select still
// picks the region, but mouseup does NOT commit a crop — it hands the DIP rect
// to main via scrollStart(rect). Main then hides the scrim/other overlays,
// makes this window click-through, and once it signals readiness
// (onScrollReady, carrying a seed cursor position) we start pulling frames.
//
// PRIMARY frame source: a getDisplayMedia() stream, paired by main's
// setDisplayMediaRequestHandler to the exact desktopCapturer source this
// session already resolved — GPU-composited, essentially free for the main
// process (unlike polling desktopCapturer.getSources() every frame, which
// visibly stutters the target window while it's being dragged/scrolled). The
// stream bakes the OS cursor into every frame with no way to suppress it, so
// this module tracks the cursor's DIP position itself (seeded from main, kept
// live via the click-through mousemove listener) and reports a per-frame
// cursorRect (frame/device px) to the stitcher, which excludes that region
// and patches it from later frames.
//
// FALLBACK: if getDisplayMedia() is unavailable or rejected, we fall back to
// the original self-paced, adaptively-timed pull loop calling
// host.grabFrame(), which asks main to crop a fresh desktopCapturer thumbnail
// (device px) of the selection and hand back raw BGRA pixels. This path never
// includes the cursor, so it always reports cursorRect: null.
//
// Either way, each frame (converted to RGBA if needed) is fed to
// window.ScrollStitcher — through its ingest() stable-frame gate (see
// handleFrame() and scroll-stitch.js's own "FR-STABLE-GATE" comment), NOT
// push() directly: only a frame confirmed stationary across two consecutive
// grabs is ever offered to the actual stitching matcher, so a frame captured
// mid-scroll/mid-transition never reaches it at all. "Done" assembles the
// stitched canvas and ships it back to main as PNG bytes via scrollCommit().
// The whole scroll sub-state machine (both the stream and the IPC-pull
// fallback) is torn down defensively in resetState() because this overlay
// window is pooled and reused for the next capture.
(() => {
  'use strict';

  const $shot = document.getElementById('shot');
  const $sel = document.getElementById('sel');
  const $readout = document.getElementById('readout');
  const $top = document.getElementById('scrim-top');
  const $bottom = document.getElementById('scrim-bottom');
  const $left = document.getElementById('scrim-left');
  const $right = document.getElementById('scrim-right');
  const $modeBadge = document.getElementById('mode-badge');
  const $toolbar = document.getElementById('scroll-toolbar');
  const $stHeight = document.getElementById('st-height');
  const $stWarn = document.getElementById('st-warn');
  const $stAuto = document.getElementById('st-auto');
  const $stDone = document.getElementById('st-done');
  const $stCancel = document.getElementById('st-cancel');
  const $video = document.getElementById('cap-video');
  const $winHover = document.getElementById('win-hover');
  const $guideH = document.getElementById('guide-h');
  const $guideV = document.getElementById('guide-v');

  const host = window.overlayHost;

  let scaleFactor = 1;
  let dragging = false;
  let committed = false; // guard against double-commit / commit-after-cancel
  let startX = 0;
  let startY = 0;
  let curRect = { x: 0, y: 0, w: 0, h: 0 };

  // ---- Hover window auto-pick ----
  // Candidate top-level window rects pushed by main (host.onWindows), once
  // per capture, asynchronously after the screenshot itself (see capture.js's
  // pushHoverWindows()). Already local DIP (relative to this overlay's own
  // top-left), z-order front-most first, clamped to this display, and
  // occlusion-culled — no further processing needed here. Empty array (never
  // pushed at all, or main's enumTopWindows degraded) simply means the hover
  // highlight never lights up; every other overlay behaviour is unaffected.
  let hoverWindows = [];

  // ---- Scroll-capture state (module-level; cleared entirely in resetState) ----
  let mode = 'normal'; // 'normal' | 'scroll' — which behaviour mouseup triggers
  let scrollState = null; // null | 'starting' (waiting for main) | 'capturing'
  let armPayload = null; // last onArm payload, kept for reference (width/height/scaleFactor)
  let scrollRect = null; // DIP rect the user selected to scroll-capture
  let stitcher = null; // window.ScrollStitcher instance
  let frameWidth = 0; // width the stitcher was created with; later frames must match
  let grabTimer = null; // setTimeout handle driving the self-paced adaptive pull loop
  let grabGen = 0; // bumped on every resetState — lets an in-flight grabFrame()
                    // response from a torn-down/superseded session detect it's
                    // stale and discard itself instead of feeding a new session's
                    // stitcher (or a disposed one) with foreign pixels
  let grabFailCount = 0; // consecutive host.grabFrame() null results
  let idleStreak = 0; // consecutive 'idle' push()es — drives the idle backoff below

  // ---- Auto-scroll (long-screenshot) state ----
  // The auto loop below is a THIN driver on top of the existing grab loop: it
  // never grabs frames itself. It injects one wheel tick via
  // host.autoScrollTick(), then watches lastStitchSeq/lastStitchResult (set by
  // handleFrame() below, on every real stitcher.ingest() call the ALREADY-
  // running grabTick loop makes) until a settled ('stitched' or 'gap') result
  // shows up, before stepping again. Manual mode is completely unaffected —
  // none of this runs unless autoRunning is true.
  let autoRunning = false; // true while the auto-scroll step loop is driving ticks
  let autoGen = 0; // bumped every startAuto()/stopAuto() — see autoValid()
  let autoStepTimer = null; // pending setTimeout for the next autoStep() call
  let autoWaitTimer = null; // pending setTimeout inside waitForSettledIngest()'s poll
  let autoTimeoutStreak = 0; // consecutive step-level stability-wait timeouts/tick failures
  let bottomStreak = 0; // consecutive 'stitched' steps with zero height growth (bottom-of-page candidate)
  // A run of zero-growth 'stitched' steps is ambiguous while ticks are using
  // the default PostMessage(WM_MOUSEWHEEL) route (see capture.js's
  // 'overlay:auto-scroll-tick' handler / wheel-inject.js's postWheel()): it
  // can mean "genuinely reached the bottom of the page" OR "this target
  // window silently ignores PostMessage'd wheel events" (a known limitation
  // of that route — some non-standard controls only react to real
  // SendInput-level hardware wheel events). BUT that ambiguity only exists
  // the FIRST time it happens in a run: if postWheel has already produced
  // real height growth at least once this run (postWheelEverGrew below), a
  // later zero-growth streak is unambiguous — postWheel demonstrably works
  // against this window, so it genuinely reached the bottom, and there is no
  // reason to hijack the user's cursor via the legacy route just to confirm
  // that again (E2E-observed UX defect: every normal run used to end by
  // yanking the cursor to the anchor point even on a totally healthy
  // capture). autoUseLegacyRoute, once flipped true, tells main (via the
  // `legacy` option on every subsequent autoScrollTick() call below) to fall
  // back to the OLD SendInput+moveCursor cursor-hijacking route for the rest
  // of THIS run — but the code below now only ever flips it when
  // postWheelEverGrew is STILL false (i.e. postWheel has produced no growth
  // at all since startAuto(), so hijacking the cursor is the only way left to
  // tell "broken injection" apart from "one-notch page"). autoFallbackTested
  // records that the switch has already been tried once, so a SECOND
  // zero-growth streak in that (rare, from-the-start-stuck) case is trusted
  // as genuine bottom-of-page rather than looping the switch forever. All
  // three reset in startAuto() so every fresh run starts back on the default
  // (non-cursor-hijacking) route with no growth history.
  let autoUseLegacyRoute = false;
  let autoFallbackTested = false;
  // True once a postWheel-route tick (ordinary forward step OR a successful
  // gap-recovery reconnect — both send the tick via the same
  // host.autoScrollTick(..., { legacy: false }) call, so both count equally
  // simple and consistent, no special-casing needed) has produced real
  // stitched-height growth THIS run. See the autoUseLegacyRoute comment above
  // for how this gates the legacy-route switch. Reset to false in
  // startAuto(); never set while autoUseLegacyRoute is already true (growth
  // via the legacy/cursor-hijack route says nothing about whether postWheel
  // itself works, so it must not count here).
  let postWheelEverGrew = false;
  let lastStitchSeq = 0; // bumped once per real handleFrame() ingest() result (any state)
  let lastStitchResult = null; // { state, pushStatus, totalHeight } from the most recent handleFrame() call

  // ---- Adaptive step-size + gap-recovery state (auto-scroll) ----
  // FR-AUTOSCROLL-ADAPT: a fixed notch count per tick can't be assumed safe —
  // how many CSS px one wheel notch actually moves varies by browser/OS
  // setting/page (empirically anywhere from ~110px to ~250px+), so a step
  // sized for one target can massively overshoot another and blow past the
  // stitcher's searchable overlap window in a single tick (zero overlap ->
  // 'gap' on the very first step). Instead: start at the smallest possible
  // step, measure the ACTUAL px-per-notch from real observed growth, and
  // adapt the step size toward a target overlap on every subsequent step.
  let pxPerNotch = null; // moving-average estimate of stitched px gained per notch; null until measured at least once
  let curStepNotches = 1; // notches to send on the NEXT forward tick — starts conservative (see startAuto()), adapted after every measured step
  let lastFrameHeight = 0; // most recent grabbed frame's height (device/frame px — same units as stitcher.totalHeight), refreshed in handleFrame()
  let autoLastStepWasRecovery = false; // true for exactly the one forward-growth measurement immediately following a successful gap-recovery reconnect — see the 'appended' growth branch in autoStep(), which skips feeding pxPerNotch from it (a post-recovery append can flush an entire pending chain in one shot, not this single tick's own scroll distance)
  let autoRecoveryStreak = 0; // consecutive FAILED gap-recovery attempts (tick failure, or the recovery back-scroll itself still settling on 'gap') — reset to 0 on any successful recovery reconnect or a fresh startAuto(); >= AUTO_RECOVERY_GIVE_UP gives up and stops auto entirely
  // Moving-average smoothing factor for pxPerNotch: weight new samples at
  // 30% so a single noisy/atypical step (e.g. one that happened to catch a
  // 'seam' partial overlap despite the appended-only filter) can't swing the
  // estimate wildly, while still tracking a genuine change in scroll rate
  // (e.g. the user's OS wheel setting) within a few steps.
  const PX_PER_NOTCH_EMA_ALPHA = 0.3;
  // Target step size, as a fraction of the current frame (selection) height,
  // that pxPerNotch-based adaptation aims for — leaves ample overlap for the
  // stitcher's matcher (which needs real pixel overlap between consecutive
  // stable frames to align them) while still making real forward progress
  // each step. See the task spec for this exact fraction.
  const TARGET_STEP_FRACTION = 0.55;
  const MIN_STEP_NOTCHES = 1;
  const MAX_STEP_NOTCHES = 8;
  // After this many CONSECUTIVE failed gap-recovery attempts, stop trying and
  // pause auto-scroll (matches the task's "連續 2 次恢復失敗才 stopAuto").
  const AUTO_RECOVERY_GIVE_UP = 2;
  // [scroll-debug] E2E test hook: true once MECHMARK_TEST_AUTOSCROLL's
  // startAuto() autopilot (see startGrabLoop()) has fired for the CURRENT
  // armed session — reset in resetState() so a later re-arm can trigger it
  // again. Fires at most once per session; purely a no-op flag unless
  // armPayload.test.autoscroll is set (see capture.js's armAndShow()).
  let autoTestTriggered = false;

  // One wheel "notch" is WHEEL_DELTA (120) in Windows' native units. How many
  // CSS px of content that actually moves varies widely by browser/OS wheel
  // setting/page — E2E measurement found Edge moving ~250px/notch against an
  // assumed ~110px/notch, enough to overshoot a real selection's height in a
  // single fixed-size step and produce a 'gap' on the very first tick. A
  // fixed notch count is therefore unsafe to assume; see the "Adaptive
  // step-size + gap-recovery state" block above (pxPerNotch/curStepNotches)
  // for the self-calibrating replacement. curStepNotches starts at
  // MIN_STEP_NOTCHES (1) for the same reason: the first step of a run has no
  // measurement yet, so it must be the smallest possible in case one notch
  // alone turns out to be large relative to the selection.
  // How long to wait, after one tick, for the ALREADY-RUNNING grab loop to
  // report a settled ('stitched'/'gap') ingest() result before treating the
  // step as failed. Sized generously against the grab loop's own idle/slow
  // cadence (STREAM_IDLE_MS/STREAM_SLOW_MS/SLOW_MS above, all well under
  // 500ms) plus the FR-STABLE-GATE's own two-consecutive-identical-grab
  // stability check — 3s comfortably covers several grab/settle cycles
  // without making a genuine stall (broken injection, unresponsive target
  // window) feel unbounded.
  const AUTO_WAIT_TIMEOUT_MS = 3000;
  const AUTO_POLL_MS = 80; // waitForSettledIngest()'s own poll interval
  const AUTO_STEP_GAP_MS = 150; // brief pause between confirmed steps so this step's settle activity fully quiesces before the next tick's cursor-park/wheel-inject
  // Consecutive no-growth 'stitched' steps required before declaring "reached
  // the bottom" and auto-pausing. >1 so a single coincidental idle grab
  // (e.g. a step that landed exactly on an already-seen frame) can't trip a
  // false positive; kept small (task suggests 2-3) so the pause still feels
  // responsive once the page genuinely stops scrolling.
  const BOTTOM_STREAK_TARGET = 2;

  // Adaptive pacing: while a scroll is actively producing new content ('first'
  // / 'appended' / 'seam' / 'too-fast') we pull as fast as capture overhead
  // allows to keep the overlap window wide enough to survive fast scrolling.
  // Once the user stops (repeated 'idle') we back off to save CPU: the first
  // couple of idle ticks stay relatively quick in case they're about to
  // resume scrolling, then settle into the slow steady-state rate.
  // These pace the IPC/desktopCapturer FALLBACK loop.
  const FAST_MS = 120;
  const SLOW_MS = 400;
  const IDLE_MS = 200; // first couple of idle ticks after activity, before SLOW_MS
  const FAIL_MS = 200; // retry delay after a failed grabFrame() or a skipped frame
  // The stream path draws locally (drawImage + getImageData, no IPC round
  // trip) so it can afford to poll noticeably faster/lighter than the
  // fallback for the same perceived responsiveness.
  const STREAM_FAST_MS = 100;
  const STREAM_IDLE_MS = 150;
  const STREAM_SLOW_MS = 300;
  // A3 fix: minimum DIP movement between grabTick's pre-grab and post-grab
  // cursor polls before we bother widening the excluded rect to a union of
  // both candidate positions — see the second host.getCursor() poll in
  // grabTick. Small enough that any movement bigger than ordinary poll-to-
  // poll jitter triggers the (cheap) union, but not so small that a
  // sub-pixel/rounding wobble constantly forces two rect computations.
  const CURSOR_POLL_DRIFT_PX = 4;
  let mouseIgnored = true; // last click-through state we told main about (deduped)
  let warnClearTimer = null; // auto-clears transient #st-warn messages
  // FR-STABLE-GATE: which persistent (autoClearMs: 0) gate-related warning is
  // currently showing, if any -- null | 'stalled' | 'gap'. Mirrors the old
  // `stTooFast` boolean's "remember to clear this once resolved" role, now
  // covering the gate's own 'waiting'-stalled and 'gap' hints (see
  // handleFrame()) instead of push()'s old 'too-fast' status, which the gate
  // architecture makes far rarer (push() is now only ever called with
  // already-settled frames).
  let stGateWarnKind = null;

  // ---- Cursor tracking (fed to the stitcher so it can exclude/patch the
  // baked-in cursor from stream frames) ----
  let lastCursorDIP = null; // {x,y} in this overlay's own DIP space, or null if unknown

  // ---- Stream-capture state (primary path; null when using the IPC fallback) ----
  let captureMode = null; // null | 'ipc' | 'stream' — which frame source grabTick() uses
  let mediaStream = null; // MediaStream from getDisplayMedia()
  let videoTrack = null; // mediaStream's video track (for the 'ended' listener)
  let streamEndedFn = null; // bound 'ended' listener, kept so it can be removed
  let offCanvas = null; // offscreen canvas the video frame is drawn into
  let offCtx = null; // its 2D context ({ willReadFrequently: true })
  let streamSx = 1; // device-px-per-DIP, X axis (video.videoWidth / window.innerWidth)
  let streamSy = 1; // device-px-per-DIP, Y axis
  let streamCropDev = null; // { x, y, w, h } device-px crop rect within the video frame

  // ---- [scroll-debug] E2E/diagnostics rig state (all no-ops unless
  // window.__SCROLL_DEBUG__ is set — see onArm below, which sets it from the
  // 'test.debug' field main only adds when MECHMARK_SCROLL_DEBUG is set).
  // Kept together here, all prefixed with `dbg`/`scrollDebug`, so the
  // instrumentation is easy to spot and strip in review.
  let scrollDebugSeq = 0; // increments once per real stitcher.ingest() call while debugging — the "seq" in [push] logs
  let dbgFrameSent = 0; // count of frames handed to main via 'overlay:debug-frame' this session (capped at 60)
  let dbgLastMouseLogTs = 0; // performance.now() of the last throttled mousemove debug log (>=500ms apart)
  let dbgSrcCanvas = null; // scratch canvas holding one full-res frame, reused across debug-frame downsamples
  let dbgSrcCtx = null;
  let dbgOutCanvas = null; // scratch canvas the downsampled (400px-wide) JPEG is rendered into
  let dbgOutCtx = null;
  let dbgCursorPollLogged = false; // true once the first successful host.getCursor() poll has been logged

  // Full scrim covers everything until a selection exists.
  function resetScrim() {
    const W = window.innerWidth;
    const H = window.innerHeight;
    $top.style.left = '0'; $top.style.top = '0';
    $top.style.width = W + 'px'; $top.style.height = H + 'px';
    $bottom.style.display = 'none';
    $left.style.display = 'none';
    $right.style.display = 'none';
  }

  // Carve the four scrim panels around the selection rect so the inside is
  // bright (undimmed) and the outside stays dimmed.
  function layoutScrim(r) {
    const W = window.innerWidth;
    const H = window.innerHeight;

    $top.style.display = 'block';
    $bottom.style.display = 'block';
    $left.style.display = 'block';
    $right.style.display = 'block';

    // Top band: full width, from 0 to r.y
    $top.style.left = '0px'; $top.style.top = '0px';
    $top.style.width = W + 'px'; $top.style.height = r.y + 'px';

    // Bottom band: full width, from r.y+r.h to bottom
    $bottom.style.left = '0px'; $bottom.style.top = (r.y + r.h) + 'px';
    $bottom.style.width = W + 'px'; $bottom.style.height = Math.max(0, H - (r.y + r.h)) + 'px';

    // Left band: only across the selection's vertical span
    $left.style.left = '0px'; $left.style.top = r.y + 'px';
    $left.style.width = r.x + 'px'; $left.style.height = r.h + 'px';

    // Right band: only across the selection's vertical span
    $right.style.left = (r.x + r.w) + 'px'; $right.style.top = r.y + 'px';
    $right.style.width = Math.max(0, W - (r.x + r.w)) + 'px'; $right.style.height = r.h + 'px';
  }

  function drawSelection(r) {
    $sel.style.display = 'block';
    $sel.style.left = r.x + 'px';
    $sel.style.top = r.y + 'px';
    $sel.style.width = r.w + 'px';
    $sel.style.height = r.h + 'px';
    layoutScrim(r);

    // Readout shows device-pixel size (what actually gets cropped), which is
    // what an engineer cares about. CSS size = r.w x r.h; device = * scaleFactor.
    const dw2 = Math.round(r.w * scaleFactor);
    const dh2 = Math.round(r.h * scaleFactor);
    $readout.style.display = 'block';
    $readout.textContent = `${dw2} x ${dh2} px`;

    // Position the readout just below the selection, clamped on-screen.
    let rx = r.x;
    let ry = r.y + r.h + 6;
    if (ry + 24 > window.innerHeight) ry = Math.max(0, r.y - 24); // flip above
    const maxX = window.innerWidth - $readout.offsetWidth - 4;
    if (rx > maxX) rx = Math.max(0, maxX);
    $readout.style.left = rx + 'px';
    $readout.style.top = ry + 'px';
  }

  function normRect(x0, y0, x1, y1) {
    const x = Math.min(x0, x1);
    const y = Math.min(y0, y1);
    const w = Math.abs(x1 - x0);
    const h = Math.abs(y1 - y0);
    return { x, y, w, h };
  }

  // First (front-most) hoverWindows rect containing (x, y), or null. Linear
  // scan is fine — this is a handful of top-level windows per display, and it
  // only ever runs on mousemove while idle (not dragging/scroll-capturing).
  function findHoverRect(x, y) {
    for (let i = 0; i < hoverWindows.length; i++) {
      const r = hoverWindows[i];
      if (!r) continue;
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
    }
    return null;
  }

  function hideWinHover() {
    if ($winHover) $winHover.style.display = 'none';
  }

  function updateWinHover(x, y) {
    const r = findHoverRect(x, y);
    if (!r || !$winHover) { hideWinHover(); return; }
    $winHover.style.display = 'block';
    $winHover.style.left = r.x + 'px';
    $winHover.style.top = r.y + 'px';
    $winHover.style.width = r.w + 'px';
    $winHover.style.height = r.h + 'px';
  }

  // ---- Full-screen crosshair guides (Snipaste/ShareX-style cursor aid) ----
  // Two full-width/full-height 1px lines that track the cursor, helping
  // confirm exact capture position. Shown whenever an overlay is armed and
  // NOT mid scroll-capture (scrollState === null) — including while dragging
  // a selection, where they conveniently mark the corner being dragged.
  // display:none is the CSS default and both resetState()/onArm() call
  // hideGuides() explicitly, so nothing ever shows at a stale/(0,0) position
  // before the first real mousemove supplies real coordinates.
  //
  // The 'guides-active' body class (see overlay.html) is kept in lockstep
  // with the guides' own visibility and is the ONLY thing that hides the
  // native OS cursor (cursor:none) — so the cursor is never invisible except
  // while the guides themselves are actually standing in for it: it stays
  // visible for that first frame before any mousemove has occurred (the
  // class isn't added yet) and comes back the instant scroll-capture hides
  // the guides again (hideGuides() below always removes the class).
  function hideGuides() {
    if ($guideH) $guideH.style.display = 'none';
    if ($guideV) $guideV.style.display = 'none';
    document.body.classList.remove('guides-active');
  }

  function updateGuides(x, y) {
    if (scrollState) { hideGuides(); return; } // no crosshair once scroll-capture starts
    if ($guideH) { $guideH.style.display = 'block'; $guideH.style.top = y + 'px'; }
    if ($guideV) { $guideV.style.display = 'block'; $guideV.style.left = x + 'px'; }
    document.body.classList.add('guides-active');
  }

  function cancel() {
    if (committed) return;
    committed = true;
    // Tear down any in-flight scroll-capture resources before handing off —
    // Esc / right-click / the Cancel button can all land here mid-capture.
    stopAuto();
    stopGrabLoop();
    stopStream();
    host && host.cancel();
  }

  function commit(r) {
    if (committed) return;
    committed = true;
    host && host.commit(r);
  }

  // ---- Scroll-capture mode badge ----
  function updateModeBadge() {
    $modeBadge.style.display = (mode === 'scroll' && scrollState === null) ? 'flex' : 'none';
  }

  // Stop the self-paced pull loop. Does NOT touch `committed`/`scrollState` —
  // callers decide those; this only clears the pending setTimeout so no
  // further grabTick() gets scheduled. An in-flight (already-awaiting)
  // grabTick is NOT cancelled by this — it discards itself via the
  // committed/scrollState/grabGen checks once its await resolves.
  function stopGrabLoop() {
    if (grabTimer) { clearTimeout(grabTimer); grabTimer = null; }
  }

  // Tear down the getDisplayMedia() stream and everything it owns (video
  // element binding, offscreen canvas, crop/scale state). Safe to call
  // whether or not a stream was ever started (idempotent, all-null checks).
  // Called from resetState() AND directly from cancel()/finishCapture() so
  // the underlying track stops capturing immediately rather than waiting for
  // the 'overlay:disarm' round-trip from main.
  function stopStream() {
    if (videoTrack && streamEndedFn) {
      try { videoTrack.removeEventListener('ended', streamEndedFn); } catch { /* ignore */ }
    }
    streamEndedFn = null;
    if (mediaStream) {
      try { mediaStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    }
    mediaStream = null;
    videoTrack = null;
    if ($video) {
      try { $video.pause(); } catch { /* ignore */ }
      try { $video.srcObject = null; } catch { /* ignore */ }
    }
    offCanvas = null;
    offCtx = null;
    streamSx = 1;
    streamSy = 1;
    streamCropDev = null;
    captureMode = null;
  }

  // Shared by both frame sources: given the current DIP cursor position and
  // the scale/rect needed to map it into frame (device-px) space, returns a
  // { x, y, w, h } rect in frame pixel space, clamped to the frame bounds, or
  // null if the cursor is unknown or entirely outside the frame. The cursor
  // "hot spot" box (DIP -8,-8 to +28,+36 around the tracked point) covers a
  // standard arrow cursor glyph plus margin.
  //
  // `point`, if explicitly passed (even as `null`), is used INSTEAD of
  // `lastCursorDIP` — see A3's computeUnionCursorRect below, which needs a
  // rect for a SPECIFIC (possibly since-superseded) polled position, not
  // whatever `lastCursorDIP` happens to hold by the time this runs. Every
  // pre-existing call site omits this argument entirely, which preserves the
  // original behaviour exactly (falls back to `lastCursorDIP`).
  function computeCursorRect(sx, sy, rectDIP, frameW, frameH, point) {
    const p = point !== undefined ? point : lastCursorDIP;
    if (!p || !rectDIP || frameW <= 0 || frameH <= 0) return null;
    const cx = p.x;
    const cy = p.y;
    const fx0 = (cx - 8 - rectDIP.x) * sx;
    const fy0 = (cy - 8 - rectDIP.y) * sy;
    const fx1 = (cx + 28 - rectDIP.x) * sx;
    const fy1 = (cy + 36 - rectDIP.y) * sy;

    const cx0 = Math.max(0, Math.min(frameW, fx0));
    const cy0 = Math.max(0, Math.min(frameH, fy0));
    const cx1 = Math.max(0, Math.min(frameW, fx1));
    const cy1 = Math.max(0, Math.min(frameH, fy1));
    if (cx1 <= cx0 || cy1 <= cy0) return null; // no intersection with the frame

    return {
      x: Math.round(cx0),
      y: Math.round(cy0),
      w: Math.round(cx1 - cx0),
      h: Math.round(cy1 - cy0),
    };
  }

  // A3 fix (E2E-observed: a cursor residual left in a hole because the
  // frame's cursorRect reflected a STALE position). grabTick polls the OS
  // cursor position BEFORE grabbing a frame, but drawImage()/getImageData()
  // (or the IPC round-trip in the fallback path) takes non-zero time, during
  // which the real cursor may have kept moving — so the rect computed from
  // the pre-grab position can miss where the cursor actually was baked into
  // the frame we just captured, which would wrongly "heal" a hole with pixels
  // that still show the real cursor. Given both the pre-grab point (`a`) and
  // a freshly-polled post-grab point (`b`), this returns the union of both
  // candidate rects whenever they've drifted apart by more than
  // CURSOR_POLL_DRIFT_PX (a conservative over-exclusion — better to exclude a
  // few extra clean pixels than under-exclude the real cursor), or just `a`'s
  // rect unchanged when `b` is unavailable or the drift is negligible (the
  // overwhelmingly common case — avoids a second rect computation for free).
  function computeUnionCursorRect(sx, sy, rectDIP, frameW, frameH, a, b) {
    const rectA = computeCursorRect(sx, sy, rectDIP, frameW, frameH, a);
    if (!b) return rectA;
    const dx = a ? Math.abs(b.x - a.x) : Infinity;
    const dy = a ? Math.abs(b.y - a.y) : Infinity;
    if (dx <= CURSOR_POLL_DRIFT_PX && dy <= CURSOR_POLL_DRIFT_PX) return rectA;
    const rectB = computeCursorRect(sx, sy, rectDIP, frameW, frameH, b);
    if (!rectA) return rectB;
    if (!rectB) return rectA;
    const x0 = Math.min(rectA.x, rectB.x);
    const y0 = Math.min(rectA.y, rectB.y);
    const x1 = Math.max(rectA.x + rectA.w, rectB.x + rectB.w);
    const y1 = Math.max(rectA.y + rectA.h, rectB.y + rectB.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Draw the current video frame's crop region into the offscreen canvas and
  // read it back as RGBA pixels — a purely local operation (no IPC/await), so
  // grabTick() can call this synchronously. Returns null if the stream isn't
  // ready or the read fails (e.g. a torn-down context mid-teardown).
  function grabStreamFrame() {
    if (!offCtx || !offCanvas || !streamCropDev || !$video) return null;
    const { x, y, w, h } = streamCropDev;
    if (w <= 0 || h <= 0) return null;
    try {
      offCtx.drawImage($video, x, y, w, h, 0, 0, w, h);
      const imgData = offCtx.getImageData(0, 0, w, h);
      // ImageData.data is already RGBA — no BGRA swap needed (that's only a
      // property of nativeImage.toBitmap()'s fallback frames).
      return { data: imgData.data, width: w, height: h, rgba: true };
    } catch {
      return null;
    }
  }

  // Finish wiring a successfully-opened getDisplayMedia() stream: bind it to
  // the <video>, compute the DIP-selection -> device-px crop rect once
  // metadata is available (same round-edges method as capture.js's
  // dipRectToDevice, applied locally since this never leaves the renderer),
  // size the offscreen canvas, and start the shared grabTick() pull loop.
  function setupStream(stream, gen) {
    mediaStream = stream;
    videoTrack = stream.getVideoTracks()[0] || null;

    streamEndedFn = () => {
      if (gen !== grabGen) return; // stale session — resetState() already cleaned up
      if (stitcher && stitcher.totalHeight > 0) finishCapture();
      else cancel();
    };
    if (videoTrack) videoTrack.addEventListener('ended', streamEndedFn);

    $video.srcObject = stream;

    const onLoaded = () => {
      $video.removeEventListener('loadedmetadata', onLoaded);
      if (gen !== grabGen || committed || scrollState !== 'capturing') return;

      streamSx = $video.videoWidth / window.innerWidth;
      streamSy = $video.videoHeight / window.innerHeight;

      const r = scrollRect;
      let dx = Math.round(r.x * streamSx);
      let dy = Math.round(r.y * streamSy);
      let dw = Math.round((r.x + r.w) * streamSx) - dx;
      let dh = Math.round((r.y + r.h) * streamSy) - dy;
      if (dx < 0) { dw += dx; dx = 0; }
      if (dy < 0) { dh += dy; dy = 0; }
      if (dx + dw > $video.videoWidth) dw = $video.videoWidth - dx;
      if (dy + dh > $video.videoHeight) dh = $video.videoHeight - dy;
      dw = Math.max(0, dw);
      dh = Math.max(0, dh);
      streamCropDev = { x: dx, y: dy, w: dw, h: dh };

      offCanvas = document.createElement('canvas');
      offCanvas.width = dw;
      offCanvas.height = dh;
      offCtx = offCanvas.getContext('2d', { willReadFrequently: true });

      if (window.__SCROLL_DEBUG__) {
        console.log('[scroll-debug] stream-ready', JSON.stringify({
          videoWidth: $video.videoWidth, videoHeight: $video.videoHeight, streamCropDev,
        }));
      }

      captureMode = 'stream';
      $video.play().catch(() => { /* autoplay is already set; ignore */ });
      startGrabLoop();
    };
    $video.addEventListener('loadedmetadata', onLoaded);
  }

  // Entry point once main signals readiness: try the getDisplayMedia() stream
  // first (paired automatically by main's setDisplayMediaRequestHandler — no
  // chooser dialog), and fall back to the IPC/desktopCapturer pull loop if
  // it's unavailable or rejected.
  function startCaptureStream() {
    const gen = grabGen;
    scrollState = 'capturing';
    grabFailCount = 0;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] stream-unavailable (no getDisplayMedia); using ipc fallback');
      captureMode = 'ipc';
      startGrabLoop();
      return;
    }

    navigator.mediaDevices
      .getDisplayMedia({ video: { frameRate: { ideal: 10, max: 15 } }, audio: false })
      .then((stream) => {
        if (gen !== grabGen || committed || scrollState !== 'capturing') {
          try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
          return;
        }
        setupStream(stream, gen);
      })
      .catch((err) => {
        if (gen !== grabGen || committed || scrollState !== 'capturing') return;
        if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] stream-failed', JSON.stringify({ error: String(err && err.message || err) }));
        captureMode = 'ipc';
        startGrabLoop();
      });
  }

  // `color`, if given, is applied inline on #st-warn (CSS default is the
  // existing amber #ffb454 — see overlay.html) — FR-STABLE-GATE reuses this
  // one mechanism for its own distinct hint kinds (stalled/gap) rather than
  // adding new toolbar markup, per the task's "minimal toolbar diff" note;
  // a dedicated integration task owns the fuller redesign later.
  function setWarn(text, autoClearMs, color) {
    if (warnClearTimer) { clearTimeout(warnClearTimer); warnClearTimer = null; }
    $stWarn.textContent = text;
    $stWarn.style.color = color || '';
    if (autoClearMs > 0) {
      warnClearTimer = setTimeout(() => {
        $stWarn.textContent = '';
        $stWarn.style.color = '';
        warnClearTimer = null;
      }, autoClearMs);
    }
  }

  function clearWarn() {
    if (warnClearTimer) { clearTimeout(warnClearTimer); warnClearTimer = null; }
    $stWarn.textContent = '';
    $stWarn.style.color = '';
  }

  // Outset frame: drawn OUTSIDE the selected rect so it never occludes the
  // content the user is trying to scroll-capture.
  function positionScrollFrame(rect) {
    $sel.style.display = 'block';
    $sel.style.left = (rect.x - 2) + 'px';
    $sel.style.top = (rect.y - 2) + 'px';
    $sel.style.width = (rect.w + 4) + 'px';
    $sel.style.height = (rect.h + 4) + 'px';
  }

  // Prefer below the selection; flip above if that clips; last resort pin it
  // inside the selection's own bottom-right corner.
  function positionToolbar(rect) {
    $toolbar.style.display = 'flex';
    const tbW = $toolbar.offsetWidth;
    const tbH = $toolbar.offsetHeight;
    const W = window.innerWidth;
    const H = window.innerHeight;

    let x = rect.x;
    let y = rect.y + rect.h + 8;
    if (y + tbH > H) {
      y = rect.y - tbH - 8;
      if (y < 0) {
        x = rect.x + rect.w - tbW - 8;
        y = rect.y + rect.h - tbH - 8;
      }
    }
    x = Math.max(0, Math.min(x, W - tbW));
    y = Math.max(0, y);
    $toolbar.style.left = x + 'px';
    $toolbar.style.top = y + 'px';
  }

  function startScrollCapture(rect) {
    if (!window.ScrollStitcher) {
      // scroll-stitch.js failed to load — fail gracefully instead of throwing
      // on `new ScrollStitcher(...)` later.
      cancel();
      return;
    }
    scrollRect = rect;
    document.body.classList.add('scroll-capturing');
    $sel.classList.add('scroll-frame');
    positionScrollFrame(rect);
    $readout.style.display = 'none';
    positionToolbar(rect);
    $stHeight.textContent = '0 px';
    clearWarn();
    stGateWarnKind = null;
    scrollState = 'starting';
    hideGuides(); // crosshair is a pre-drag/pre-capture aid only
    setAutoButtonEnabled(false); // no frames to drive auto ticks against yet — see startGrabLoop()
    updateAutoButton();
    updateModeBadge(); // hides the badge now that capture has begun

    if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] scroll-start', JSON.stringify({ rect }));
    // [scroll-debug] E2E rig: MECHMARK_TEST_AUTOFINISH_MS (relayed via the
    // arm payload's `test.autofinishMs`) auto-calls finishCapture() n ms
    // after this point so a headless/background run doesn't need a human to
    // click "完成". finishCapture() itself already no-ops once `committed`.
    if (armPayload && armPayload.test && Number.isFinite(armPayload.test.autofinishMs)) {
      const ms = armPayload.test.autofinishMs;
      setTimeout(() => {
        if (committed) return;
        if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] test-autofinish firing', JSON.stringify({ ms }));
        finishCapture();
      }, ms);
    }

    host && host.scrollStart && host.scrollStart(rect);
  }

  // [scroll-debug] Downsample one already-RGBA frame to a 400px-wide JPEG
  // dataURL and hand it to main over 'overlay:debug-frame' for on-disk
  // inspection. Called at most once per 5 pushes, capped at 60 total per
  // session (dbgFrameSent, reset in resetState()) — see the file-level env
  // var contract in main.js/capture.js for why this only ever runs when
  // window.__SCROLL_DEBUG__ is set.
  function sendDebugFrame(px, width, height, seq) {
    if (!host || typeof host.debugFrame !== 'function') return;
    if (dbgFrameSent >= 60) return;
    if (width <= 0 || height <= 0) return;
    try {
      if (!dbgSrcCanvas) { dbgSrcCanvas = document.createElement('canvas'); dbgSrcCtx = dbgSrcCanvas.getContext('2d'); }
      dbgSrcCanvas.width = width;
      dbgSrcCanvas.height = height;
      dbgSrcCtx.putImageData(new ImageData(new Uint8ClampedArray(px), width, height), 0, 0);

      const outW = Math.min(400, width);
      const outH = Math.max(1, Math.round(height * (outW / width)));
      if (!dbgOutCanvas) { dbgOutCanvas = document.createElement('canvas'); dbgOutCtx = dbgOutCanvas.getContext('2d'); }
      dbgOutCanvas.width = outW;
      dbgOutCanvas.height = outH;
      dbgOutCtx.drawImage(dbgSrcCanvas, 0, 0, outW, outH);

      const dataUrl = dbgOutCanvas.toDataURL('image/jpeg', 0.6);
      dbgFrameSent++;
      host.debugFrame({ seq, dataUrl });
    } catch (err) {
      console.warn('[scroll-debug] debug-frame capture failed', err);
    }
  }

  // Shared pixel-format normalization for a raw grabbed frame — RGBA already
  // (stream path's getImageData) is returned as-is; BGRA (the IPC fallback's
  // nativeImage.toBitmap() format) is swapped in place into RGBA. Factored
  // out of handleFrame so A2's healBeforeFinish can reuse it for the one
  // extra pre-assemble() frame without duplicating the swap logic.
  function normalizeFramePixels(frame) {
    if (frame.rgba) return frame.data;
    const px = new Uint8ClampedArray(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
    for (let i = 0; i < px.length; i += 4) {
      const b = px[i];
      px[i] = px[i + 2];
      px[i + 2] = b;
    }
    return px;
  }

  // FR-STABLE-GATE colors for the two persistent gate-level hints — kept
  // distinct from #st-warn's CSS default amber (#ffb454, used for the
  // existing transient 'seam'/'at-cap' push()-level messages) so the user
  // can tell "gate is watching, please pause" (calm blue, matches the
  // existing selection-border accent) apart from "action needed to
  // reconnect" (a warmer red) at a glance, per the task's "minimal diff —
  // just swap text/colour" instruction.
  const GATE_HINT_COLOR = { stalled: '#8ab4ff', gap: '#ff7a6b' };

  // Process one grabbed frame: create/validate the stitcher, normalize pixel
  // format, and feed it through the stable-frame gate — window.ScrollStitcher
  // .ingest(), NOT push() directly (see scroll-stitch.js's own
  // "FR-STABLE-GATE: stable-frame gating" comment for the full rationale):
  // only a frame confirmed stationary (two consecutive grabs read as
  // pixel-identical, modulo any learned animated-region mask) is ever handed
  // to push()'s forward/reverse/pending matcher — every motion frame in
  // between is dropped by the gate before it can pollute the stitched image.
  // Reflects the resulting state in the toolbar UI. Called only with a
  // non-null frame. Returns the ingest() result object (`{ state,
  // totalHeight, pushStatus, stalled, waitStreak }` — see ingest()'s own doc
  // comment in scroll-stitch.js) so grabTick() can pace the next pull, or
  // null if no gate check happened (stitcher-missing bailout, or a
  // width-mismatch skip). `t0`, if given, is grabTick()'s own
  // performance.now() at the start of this frame's grab — used only to
  // report elapsed ms in the [scroll-debug] log below.
  function handleFrame(frame, cursorRect, t0) {
    // Kept fresh on every real grab (not just the first) — used by the
    // auto-scroll adaptive step sizing below as "the current frame height in
    // the same px units as stitcher.totalHeight".
    lastFrameHeight = frame.height;
    if (!stitcher) {
      // First successful frame of the session: size the stitcher to it.
      // (window.ScrollStitcher's own availability was already checked in
      // startScrollCapture(), but re-check defensively — see the same guard
      // there for why.)
      if (!window.ScrollStitcher) { cancel(); return null; }
      frameWidth = frame.width;
      stitcher = new window.ScrollStitcher(frameWidth);
    } else if (frame.width !== frameWidth) {
      // desktopCapturer thumbnail size / video frame size drifted (e.g. a
      // display mode change mid-capture) — skip this one frame rather than
      // feed the stitcher a width it will throw on.
      return null;
    }

    const px = normalizeFramePixels(frame);

    const result = stitcher.ingest(
      { data: px, width: frame.width, height: frame.height },
      { cursorRect: cursorRect || null },
    );
    $stHeight.textContent = `${stitcher.totalHeight} px`;

    // Auto-scroll driver hook: record every real ingest() result (including
    // 'waiting') so autoStep()'s waitForSettledIngest() can detect "a new
    // result arrived since my tick" without racing on object identity, and
    // tell a settled result apart from one still mid-motion. Purely additive
    // bookkeeping — read only by the auto loop below; never affects manual
    // mode or the gate/push logic above.
    lastStitchSeq++;
    lastStitchResult = { state: result.state, pushStatus: result.pushStatus, totalHeight: stitcher.totalHeight };

    // [scroll-debug] one JSON line per real grab (gated or pushed) — see the
    // env var contract (MECHMARK_SCROLL_DEBUG) in main.js/capture.js for how
    // window.__SCROLL_DEBUG__ gets set, and scroll-stitch.js's `lastDebug`
    // for what the stitcher fills in. `debug` is only meaningful when
    // `result.pushStatus` is non-null — a gated-out 'waiting' grab never
    // reaches push() at all, so `lastDebug` would otherwise just echo
    // whatever the PREVIOUS push left behind.
    if (window.__SCROLL_DEBUG__) {
      scrollDebugSeq++;
      console.log('[push]', JSON.stringify({
        seq: scrollDebugSeq,
        mode: captureMode,
        state: result.state,
        status: result.pushStatus,
        stalled: result.stalled,
        totalHeight: stitcher.totalHeight,
        cursorRect: cursorRect || null,
        lastCursorDIP,
        ms: typeof t0 === 'number' ? Math.round((performance.now() - t0) * 10) / 10 : null,
        debug: result.pushStatus !== null ? (stitcher.lastDebug || null) : null,
      }));
      if (scrollDebugSeq % 5 === 0) sendDebugFrame(px, frame.width, frame.height, scrollDebugSeq);
    }

    if (result.state === 'waiting') {
      // Motion detected — this frame was dropped before ever reaching
      // push(); nothing about the stitched image changed. Normal and silent
      // for the vast majority of grabs during active scrolling (see
      // ingest()'s own doc comment) — only surface a hint once the gate has
      // gone unpaused for GATE_STALL_AT-many grabs in a row (`result.stalled`
      // — a "still watching" reassurance, NOT a timeout that falls back to
      // accepting a blurry frame; there is no such fallback).
      if (result.stalled) {
        stGateWarnKind = 'stalled';
        setWarn('持續偵測到晃動，稍微停頓一下以銜接畫面', 0, GATE_HINT_COLOR.stalled);
      } else if (stGateWarnKind) {
        stGateWarnKind = null;
        clearWarn();
      }
      return result;
    }
    if (stGateWarnKind) {
      stGateWarnKind = null;
      clearWarn();
    }

    if (result.state === 'gap') {
      // Settled, but couldn't be reconciled with the stitched tail (the user
      // paused after scrolling further in one go than the searchable
      // overlap window) — persists until either a later stable frame
      // chains onto the held pending content or the user scrolls back into
      // overlap and re-pauses (both handled automatically by the existing
      // forward/reverse/pending machinery — see ingest()'s own doc comment).
      setWarn('停頓處與已擷取內容有落差，請稍微向上捲動幾行以銜接', 0, GATE_HINT_COLOR.gap);
      return result;
    }

    // result.state === 'stitched' — reflect push()'s own status exactly as
    // this file always has (the gate does not change these messages' text).
    if (result.pushStatus === 'seam') {
      setWarn('部分區段以接縫銜接（該處可能缺漏）', 1500);
    } else if (result.pushStatus === 'at-cap') {
      setWarn('已達高度上限，請按完成', 0);
      // Loop scheduling checks stitcher.atCap after this call returns, so no
      // explicit stopGrabLoop() is needed here.
    }
    return result;
  }

  // ---- Auto-scroll (long-screenshot) loop ----
  // Drives host.autoScrollTick() in a step loop on top of the ALREADY-RUNNING
  // grab loop (grabTick/handleFrame above, started by startCaptureStream() the
  // same way for both manual and auto mode). This code never grabs a frame or
  // touches the stitcher directly — it only injects wheel ticks and reads the
  // bookkeeping handleFrame() already left behind (lastStitchSeq/
  // lastStitchResult), so manual-mode behaviour (and every guard/warning the
  // gate itself produces) is completely unaffected when auto is off.

  function updateAutoButton() {
    if (!$stAuto) return;
    $stAuto.textContent = autoRunning ? '暫停自動' : '自動捲動';
    $stAuto.classList.toggle('active', autoRunning);
  }

  // [scroll-debug] Shared logger for the auto-scroll loop only — every event
  // below is prefixed '[scroll-debug] auto-*' so a session log can be
  // grepped for the whole auto-scroll timeline (button click -> startAuto ->
  // per-step tick/settle -> stop reason) independent of the manual-mode
  // '[push]'/'[scroll-debug] ...' lines already emitted elsewhere in this
  // file. No-op unless window.__SCROLL_DEBUG__ is set (see onArm()).
  function adbg(event, extra) {
    if (!window.__SCROLL_DEBUG__) return;
    console.log('[scroll-debug] ' + event, JSON.stringify(extra || {}));
  }

  // Enabled only once the grab loop is actually pulling frames (scrollState
  // === 'capturing') — before that ('starting', waiting on main's
  // click-through/content-protection round trip) there is nothing yet for an
  // auto tick to observe. Toggled from startScrollCapture()/startGrabLoop()
  // and reset in resetState().
  function setAutoButtonEnabled(enabled) {
    if (!$stAuto) return;
    $stAuto.disabled = !enabled;
  }

  // gen pins an autoStep()/waitForSettledIngest() chain to the run that
  // started it: bumped on every startAuto()/stopAuto() so a stale resumption
  // (auto was paused and possibly restarted while an await was in flight)
  // discards itself instead of double-driving ticks — same pattern as
  // grabGen/grabTick above. committed/scrollState are re-checked too, exactly
  // like grabTick, so cancel()/finishCapture()/resetState() (which flip
  // `committed` or tear down scrollState) also stop this loop cleanly even if
  // stopAuto() somehow wasn't called directly.
  function autoValid(gen) {
    return gen === autoGen && autoRunning && !committed && scrollState === 'capturing';
  }

  function stopAuto() {
    const wasRunning = autoRunning;
    if (autoStepTimer) { clearTimeout(autoStepTimer); autoStepTimer = null; }
    if (autoWaitTimer) { clearTimeout(autoWaitTimer); autoWaitTimer = null; }
    if (autoRunning) autoGen++; // invalidate any in-flight autoStep()/poll for the run being stopped
    autoRunning = false;
    autoTimeoutStreak = 0;
    bottomStreak = 0;
    autoRecoveryStreak = 0;
    updateAutoButton();
    if (wasRunning) adbg('auto-stopped', { autoGen });
  }

  // Defect-2 fix: once auto-scroll itself is confident there is nothing
  // further to capture (a genuine bottom-of-page zero-growth streak, or the
  // stitched-height cap), there is no reason to make the user reach for the
  // "完成" button by hand — finish the SAME way that button does
  // (finishCapture(), unchanged: healBeforeFinish -> stopStream -> assemble
  // -> commit). Deliberately NOT called from stopAuto() itself (which is
  // shared by every stop reason) — only from the two call sites above that
  // represent "auto itself is certain capture is complete". It is NOT called
  // for: gap-recovery give-up, tick/settle-timeout give-up, or the user's own
  // "暫停自動" — all three leave real doubt (a stuck/broken injection, or the
  // user's own choice to pause) where auto-committing on the user's behalf
  // would be presumptuous; the existing "hold at stopAuto(), let the user
  // decide" behaviour is kept for those.
  //
  // The ~400ms delay is a UX nicety, not a correctness requirement: the
  // 'stitched'/zero-growth result that triggered this was already confirmed
  // STABLE by the stable-frame gate (ingest() only ever reports settled
  // states after two consecutive pixel-identical grabs — see
  // scroll-stitch.js's FR-STABLE-GATE), and finishCapture()'s own
  // healBeforeFinish() already performs one more explicit, unconditional
  // grab-and-heal pass regardless of how much time has passed before it's
  // called. So no extra delay is needed to let "one more frame settle" —
  // that grab happens either way. The delay exists only so the "已到底部，
  // 自動完成中…" status is actually readable for a moment before the overlay
  // disappears into the commit/PNG hand-off, instead of flashing and vanishing
  // in the same tick.
  function triggerAutoFinish(reason) {
    adbg('auto-finish-scheduled', { reason });
    setWarn(reason === 'at-cap' ? '已達高度上限，自動完成中…' : '已到底部，自動完成中…', 0);
    setTimeout(() => {
      // Re-check: cancel()/finishCapture()/resetState() may have already run
      // (e.g. the user clicked Cancel or Done themselves) during this delay.
      if (committed || scrollState !== 'capturing') {
        adbg('auto-finish-stale', { reason, committed, scrollState });
        return;
      }
      adbg('auto-finish', { reason });
      finishCapture();
    }, 400);
  }

  function startAuto() {
    adbg('auto-start-request', { autoRunning, committed, scrollState, hasStitcher: !!stitcher });
    if (autoRunning) return;
    if (committed || scrollState !== 'capturing') return; // not ready yet, or already ending
    autoGen++; // fresh generation — any leftover awaits from a just-stopped run become stale
    const gen = autoGen;
    autoRunning = true;
    autoTimeoutStreak = 0;
    bottomStreak = 0;
    autoUseLegacyRoute = false; // every fresh run starts back on the default PostMessage route
    autoFallbackTested = false;
    postWheelEverGrew = false; // no growth history yet for this fresh run
    // Fresh calibration every run: a previous run's px-per-notch estimate may
    // not apply (different target window/page/zoom level) and the first step
    // must be the smallest possible until re-measured (see FR-AUTOSCROLL-ADAPT
    // state block above).
    pxPerNotch = null;
    curStepNotches = MIN_STEP_NOTCHES;
    autoLastStepWasRecovery = false;
    autoRecoveryStreak = 0;
    clearWarn();
    stGateWarnKind = null;
    updateAutoButton();
    adbg('auto-started', { gen });
    autoStep(gen);
  }

  function toggleAuto() {
    if (autoRunning) stopAuto();
    else startAuto();
  }

  // Counts one failed step (a tick that either couldn't be sent at all, or
  // whose settle-wait timed out) toward auto-pausing. Returns true if the
  // loop should retry (resend the tick on the next autoStep()), false if it
  // just paused (caller must stop scheduling further steps).
  function handleAutoStepFailure() {
    autoTimeoutStreak++;
    if (autoTimeoutStreak >= 2) {
      adbg('auto-give-up', { autoTimeoutStreak });
      stopAuto();
      setWarn('自動捲動未偵測到穩定畫面，已暫停自動，請確認視窗仍可捲動', 0, GATE_HINT_COLOR.gap);
      return false;
    }
    return true;
  }

  // Polls lastStitchSeq/lastStitchResult (updated by handleFrame(), driven by
  // the independently-running grab loop) until a result more recent than
  // seqBefore shows up whose state is settled ('stitched' or 'gap' — never
  // 'waiting', which just means the grab loop is still watching the scroll
  // animation quiesce and is normal/expected right after a tick). Resolves to
  // that result object, or null on timeout / if this run was invalidated
  // mid-wait (stale gen, stopAuto(), commit, teardown).
  function waitForSettledIngest(gen, seqBefore, timeoutMs) {
    return new Promise((resolve) => {
      const start = performance.now();
      function poll() {
        if (!autoValid(gen)) { resolve(null); return; }
        if (lastStitchSeq > seqBefore && lastStitchResult && lastStitchResult.state !== 'waiting') {
          resolve(lastStitchResult);
          return;
        }
        if (performance.now() - start >= timeoutMs) { resolve(null); return; }
        autoWaitTimer = setTimeout(poll, AUTO_POLL_MS);
      }
      poll();
    });
  }

  // Feeds one step's measured growth into the pxPerNotch moving average.
  // Only ever called for a "clean" ordinary forward step — see the call site
  // in autoStep() for the exact conditions (plain 'appended', not the tick
  // immediately following a gap-recovery reconnect) — so `growthPx` can be
  // trusted to reflect THIS tick's own scroll distance and nothing else.
  function updatePxPerNotch(growthPx, notchesUsed) {
    if (!(notchesUsed > 0) || !(growthPx > 0)) return;
    const measured = growthPx / notchesUsed;
    pxPerNotch = (pxPerNotch === null) ? measured : (pxPerNotch * (1 - PX_PER_NOTCH_EMA_ALPHA) + measured * PX_PER_NOTCH_EMA_ALPHA);
  }

  // Picks the notch count for the NEXT forward tick from the current
  // pxPerNotch estimate, targeting TARGET_STEP_FRACTION of the current frame
  // (selection) height so consecutive stable frames keep enough real pixel
  // overlap for the stitcher's matcher. Falls back to MIN_STEP_NOTCHES (1)
  // whenever there isn't yet a usable estimate (before the first successful
  // measured step, or if the frame height is somehow unknown) — per the task
  // spec's "pxPerNotch 未知時維持 1".
  function computeNextStepNotches() {
    if (pxPerNotch === null || !(pxPerNotch > 0) || !(lastFrameHeight > 0)) return MIN_STEP_NOTCHES;
    const targetPx = lastFrameHeight * TARGET_STEP_FRACTION;
    const n = Math.round(targetPx / pxPerNotch);
    return Math.max(MIN_STEP_NOTCHES, Math.min(MAX_STEP_NOTCHES, n));
  }

  // Persistent give-up path shared by both the initial tick-failure case and
  // every subsequent failed recovery attempt inside autoRecoverStep(). Kept
  // as its own function (rather than inlined at each call site) so the stop
  // reason/warning text is defined in exactly one place.
  function giveUpOnGap(gen) {
    adbg('auto-recovery-give-up', { gen, autoRecoveryStreak });
    stopAuto();
    setWarn('停頓處與已擷取內容有落差，自動捲動已暫停，請手動向上捲動幾行以銜接後再試一次', 0, GATE_HINT_COLOR.gap);
  }

  // Gap-recovery: rather than immediately giving up the moment a step
  // overshoots the stitcher's searchable overlap window (the original bug —
  // a fixed, too-large step could produce ZERO overlap and stop auto-scroll
  // on the very first tick), scroll BACK UP by half of the step that just
  // overshot (positive notches — see wheel-inject.js's sign convention) and
  // let the existing revisit/reverse-match machinery in scroll-stitch.js
  // re-establish a stitched position, then resume forward with a halved step.
  // PRIORITY vs. the other two auto-scroll mechanisms (adaptive step sizing
  // above, and the legacy-route bottom-of-page switch in autoStep() below):
  // a 'gap' result is checked FIRST or every step, before the zero-growth /
  // route-switch logic ever runs — a gap is a positional problem (this tick
  // couldn't be placed at all), which is unrelated to and must be resolved
  // before "did this placed step add height" can even be evaluated. Only
  // after AUTO_RECOVERY_GIVE_UP consecutive FAILED recovery attempts (the
  // back-scroll itself still landing on 'gap', or the tick failing outright)
  // does this give up and stop auto entirely — a single gap never stops the
  // run outright anymore.
  async function autoRecoverStep(gen, recoveryNotches, prevStepNotches) {
    if (!autoValid(gen)) { adbg('auto-recovery-invalid', { gen }); return; }

    adbg('auto-recovery-tick', { gen, recoveryNotches, prevStepNotches, autoRecoveryStreak });
    const seqBefore = lastStitchSeq;
    // See postWheelEverGrew's declaration comment: a successful
    // revisit-append reconnect can flush an entire held-pending chain in one
    // shot, growing totalHeight right here rather than in autoStep()'s own
    // heightBefore/After comparison — this tick is sent through the exact
    // same postWheel/legacy route as an ordinary step, so it must count
    // identically rather than being a silent blind spot.
    const heightBeforeRecovery = stitcher ? stitcher.totalHeight : 0;

    let tickRes;
    try {
      tickRes = (host && typeof host.autoScrollTick === 'function')
        ? await host.autoScrollTick(recoveryNotches, { legacy: autoUseLegacyRoute })
        : { ok: false };
    } catch (err) {
      tickRes = { ok: false };
      adbg('auto-recovery-tick-threw', { gen, error: String((err && err.message) || err) });
    }
    if (!autoValid(gen)) { adbg('auto-recovery-invalid-after-tick', { gen }); return; }

    if (!tickRes || !tickRes.ok) {
      autoRecoveryStreak++;
      adbg('auto-recovery-tick-failed', { gen, autoRecoveryStreak });
      if (autoRecoveryStreak >= AUTO_RECOVERY_GIVE_UP) { giveUpOnGap(gen); return; }
      autoStepTimer = setTimeout(() => autoRecoverStep(gen, recoveryNotches, prevStepNotches), AUTO_STEP_GAP_MS);
      return;
    }

    const settled = await waitForSettledIngest(gen, seqBefore, AUTO_WAIT_TIMEOUT_MS);
    if (!autoValid(gen)) { adbg('auto-recovery-invalid-after-wait', { gen }); return; }

    if (!settled || settled.state === 'gap') {
      autoRecoveryStreak++;
      adbg('auto-recovery-failed', { gen, autoRecoveryStreak, settledState: settled && settled.state });
      if (autoRecoveryStreak >= AUTO_RECOVERY_GIVE_UP) { giveUpOnGap(gen); return; }
      autoStepTimer = setTimeout(() => autoRecoverStep(gen, recoveryNotches, prevStepNotches), AUTO_STEP_GAP_MS);
      return;
    }

    // Reconnected — 'stitched' (very likely via scroll-stitch.js's own
    // 'revisit-append' path, splicing the whole held-pending chain back onto
    // the main image in one shot) or 'revisit' (re-localized but nothing new
    // to flush yet; a following ordinary forward step will pick up from
    // here). Either way this recovery attempt succeeded.
    autoRecoveryStreak = 0;
    autoTimeoutStreak = 0;
    if (!autoUseLegacyRoute && settled.totalHeight > heightBeforeRecovery) postWheelEverGrew = true;
    autoLastStepWasRecovery = true; // the NEXT forward step's growth (if any) must not feed pxPerNotch — see autoStep()'s growth branch
    curStepNotches = Math.max(MIN_STEP_NOTCHES, Math.round(prevStepNotches / 2)); // halve the step that overshot, per spec
    adbg('auto-recovery-settled', {
      gen, state: settled.state, pushStatus: settled.pushStatus, totalHeight: settled.totalHeight, nextStepNotches: curStepNotches,
    });
    autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
  }

  // One auto-scroll step: tick, wait for the grab loop to confirm a settled
  // frame, then decide whether to continue, pause (bottom reached / gap /
  // repeated failure), or retry. Re-checks autoValid(gen) after every await —
  // same defensive pattern as grabTick — so a stopAuto()/resetState()/commit
  // that lands mid-step never touches stale state afterward.
  async function autoStep(gen) {
    if (!autoValid(gen)) { adbg('auto-step-invalid', { gen, committed, scrollState }); return; }

    if (!stitcher) {
      // The grab loop hasn't ingested its first frame yet (a brief window
      // right after scrollState flips to 'capturing') — wait for it rather
      // than spending a tick/failure-retry budget on nothing to scroll yet.
      adbg('auto-step-wait-stitcher', { gen });
      autoStepTimer = setTimeout(() => autoStep(gen), 150);
      return;
    }

    if (stitcher.atCap) {
      // Already at the stitched-height cap — handleFrame() already surfaced
      // '已達高度上限，請按完成' the moment push() first reported 'at-cap'.
      // Ticking further would just scroll the target with nothing left to
      // capture (the grab loop itself has also already stopped polling — see
      // grabTick's own `if (stitcher && stitcher.atCap) return;`), so stop
      // immediately instead of burning through stability-wait timeouts first.
      adbg('auto-step-at-cap', { gen, totalHeight: stitcher.totalHeight });
      stopAuto();
      triggerAutoFinish('at-cap');
      return;
    }

    const heightBefore = stitcher.totalHeight;
    const seqBefore = lastStitchSeq;
    const stepNotches = curStepNotches; // pin this tick's magnitude — computeNextStepNotches() may change curStepNotches only after this step settles

    // FR-AUTOSCROLL-TINY-SELECTION: if calibration already shows even a
    // single notch would overshoot the frame badly, there is no smaller step
    // to fall back to — log it and let the normal flow continue; an actual
    // overshoot is caught and handled by the gap-recovery path below (and, if
    // recovery keeps failing, by AUTO_RECOVERY_GIVE_UP's stop), so this is
    // purely a diagnostic breadcrumb, not a separate control path.
    if (pxPerNotch !== null && pxPerNotch > lastFrameHeight * 0.8) {
      adbg('auto-tiny-selection-warning', { gen, pxPerNotch, lastFrameHeight, stepNotches });
    }

    let tickRes;
    try {
      tickRes = (host && typeof host.autoScrollTick === 'function')
        ? await host.autoScrollTick(-stepNotches, { legacy: autoUseLegacyRoute })
        : { ok: false };
    } catch (err) {
      tickRes = { ok: false };
      adbg('auto-tick-threw', { gen, error: String((err && err.message) || err) });
    }
    if (!autoValid(gen)) { adbg('auto-step-invalid-after-tick', { gen }); return; }

    adbg('auto-tick-result', {
      gen,
      ok: !!(tickRes && tickRes.ok),
      anchorDIP: tickRes && tickRes.anchorDIP,
      heightBefore,
      stepNotches,
      pxPerNotch,
      route: autoUseLegacyRoute ? 'legacy' : 'postWheel',
    });

    if (!tickRes || !tickRes.ok) {
      // Injection itself failed (no session / wrong sender / SendInput error
      // on main's side) — nothing will happen from this tick, so there is no
      // point waiting out the full settle timeout; treat exactly like a
      // settle-wait timeout for retry/pause purposes.
      const willRetry = handleAutoStepFailure();
      adbg('auto-tick-failed', { gen, willRetry, autoTimeoutStreak });
      if (!willRetry) return;
      autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
      return;
    }

    const settled = await waitForSettledIngest(gen, seqBefore, AUTO_WAIT_TIMEOUT_MS);
    if (!autoValid(gen)) { adbg('auto-step-invalid-after-wait', { gen }); return; }

    if (!settled) {
      const willRetry = handleAutoStepFailure();
      adbg('auto-settle-timeout', { gen, willRetry, autoTimeoutStreak, waitedMs: AUTO_WAIT_TIMEOUT_MS, seqBefore, lastStitchSeq });
      if (!willRetry) return;
      autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
      return;
    }
    autoTimeoutStreak = 0;
    adbg('auto-settled', { gen, state: settled.state, pushStatus: settled.pushStatus, totalHeight: settled.totalHeight, heightBefore, stepNotches });

    // PRIORITY (see autoRecoverStep()'s doc comment for the full rationale):
    // 1) 'gap' — a positional problem — is handled FIRST, via recovery, before
    //    any growth/bottom-of-page reasoning runs at all.
    if (settled.state === 'gap') {
      // Confirmed stable, but push() couldn't reconcile it with the stitched
      // tail — this step's own stepNotches most likely overshot the
      // searchable overlap window. Don't stop outright: scroll back up by
      // half of it (at least 1 notch) and let the recovery path try to
      // re-establish position before giving up.
      const recoveryNotches = Math.max(1, Math.round(stepNotches / 2));
      adbg('auto-gap-detected', { gen, stepNotches, recoveryNotches });
      autoStepTimer = setTimeout(() => autoRecoverStep(gen, recoveryNotches, stepNotches), AUTO_STEP_GAP_MS);
      return;
    }

    // 2) Not a gap — any recovery streak from an EARLIER step is done; a
    //    plain settled step (whether or not it grew) confirms the position is
    //    fine now.
    autoRecoveryStreak = 0;

    // settled.state === 'stitched' (or 'revisit', which never grows).
    if (settled.totalHeight > heightBefore) {
      // Confirmed growth — the step actually revealed new content.
      bottomStreak = 0;
      // postWheel demonstrably works against this window now — see the
      // autoUseLegacyRoute/postWheelEverGrew comment block above for why this
      // is gated on the current route and permanently sticky for the rest of
      // this run.
      if (!autoUseLegacyRoute) postWheelEverGrew = true;
      const growth = settled.totalHeight - heightBefore;
      // Only calibrate pxPerNotch from a clean, ordinary forward append: NOT
      // the tick immediately after a gap-recovery reconnect (that growth can
      // be an entire held-pending chain flushing in one shot — see
      // scroll-stitch.js's 'revisit-append' path — not this single tick's own
      // scroll distance), and NOT a 'seam' append (the overlap was already
      // thin enough to need a seam, so it's not a reliable full-step sample).
      if (!autoLastStepWasRecovery && settled.pushStatus === 'appended') {
        updatePxPerNotch(growth, stepNotches);
      }
      autoLastStepWasRecovery = false;
      curStepNotches = computeNextStepNotches();
      adbg('auto-grew', {
        gen, heightBefore, heightAfter: settled.totalHeight, growth, pxPerNotch, nextStepNotches: curStepNotches,
      });
      autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
      return;
    }

    // Settled but zero height growth (push()'s 'idle' status, a 'revisit'
    // with nothing to flush yet, or any other status that happened to add
    // nothing) — a bottom-of-page candidate. Require BOTTOM_STREAK_TARGET in
    // a row (not just one) before declaring done, since the two are
    // otherwise indistinguishable from a single sample: a real "nothing new
    // below" step looks identical to a one-off idle repeat.
    autoLastStepWasRecovery = false;
    bottomStreak++;
    adbg('auto-no-growth', { gen, bottomStreak, target: BOTTOM_STREAK_TARGET, route: autoUseLegacyRoute ? 'legacy' : 'postWheel' });
    if (bottomStreak >= BOTTOM_STREAK_TARGET) {
      if (!postWheelEverGrew && !autoUseLegacyRoute && !autoFallbackTested) {
        // Ambiguous ONLY because postWheel has produced NO growth at all,
        // even once, since this run started (postWheelEverGrew still false)
        // — genuinely can't yet tell "reached the bottom" apart from "this
        // target window silently ignores PostMessage'd WM_MOUSEWHEEL" (see
        // wheel-inject.js's module doc, POSTMESSAGE ROUTE section, for the
        // known-limitation this guards against). Switch to the legacy
        // SendInput+moveCursor cursor-hijacking route (capture.js's
        // 'overlay:auto-scroll-tick' handler reads this via the `legacy`
        // option on the next autoScrollTick() call) and give it its own
        // BOTTOM_STREAK_TARGET steps before trusting a bottom verdict —
        // autoFallbackTested ensures this only happens once per run, so a
        // second zero-growth streak (the legacy route ALSO produced no
        // growth) falls through to the real "reached bottom" stop below
        // instead of looping the switch forever. This is mechanism (3),
        // lowest priority: it only ever runs once (1) found no gap and (2)
        // found no growth for a full streak. If postWheel HAS already grown
        // the page at least once this run, this branch never runs at all —
        // a later zero-growth streak is trusted directly as a real bottom
        // (see the postWheelEverGrew declaration comment above), so a
        // perfectly normal capture that simply reaches the end of the page
        // never hijacks the user's cursor.
        autoUseLegacyRoute = true;
        autoFallbackTested = true;
        bottomStreak = 0;
        adbg('auto-switch-legacy-route', { gen });
        autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
        return;
      }
      adbg('auto-stop-bottom', { gen, route: autoUseLegacyRoute ? 'legacy' : 'postWheel', postWheelEverGrew });
      stopAuto();
      triggerAutoFinish('bottom');
      return;
    }
    autoStepTimer = setTimeout(() => autoStep(gen), AUTO_STEP_GAP_MS);
  }

  // Self-paced pull loop: grab one frame (stream: local drawImage/
  // getImageData, synchronous; fallback: await one host.grabFrame() IPC
  // round-trip), process it, then schedule the next tick — never overlapping
  // (the next call is only ever scheduled AFTER the previous one resolves).
  // `gen` pins this chain to the session that started it (see grabGen's
  // declaration comment); any stale resumption (this session was
  // reset/committed while the await was in flight, or — for the stream path —
  // even though nothing is actually awaited, defensively re-checked anyway)
  // discards itself instead of touching a foreign/disposed stitcher.
  async function grabTick(gen) {
    if (gen !== grabGen || committed || scrollState !== 'capturing') return;
    const t0 = performance.now();

    // Poll main for the actual OS cursor position before grabbing this
    // frame. Renderer-side mousemove is NOT reliably delivered once main has
    // set setIgnoreMouseEvents(true, { forward: true }) on this window (see
    // updateToolbarHover's comment), so without this poll lastCursorDIP would
    // stay frozen at the scroll-ready seed for the whole capture — breaking
    // both cursorRect exclusion (stream path) and the toolbar hover
    // click-through toggle below. Runs for BOTH capture modes: the ipc
    // fallback's frames never carry the cursor either way (cursorRect stays
    // null for that path), but the polled position still drives
    // updateToolbarHoverFromPoint(). A null result (no session yet, guard
    // failure, transient error) just keeps the last-known position.
    if (host && typeof host.getCursor === 'function') {
      let cur = null;
      try {
        cur = await host.getCursor();
      } catch {
        cur = null;
      }
      // The await may have outlived this session (torn down / superseded
      // while the IPC round-trip was in flight) — discard rather than touch
      // stale state, same pattern as the frame-grab await below.
      if (gen !== grabGen || committed || scrollState !== 'capturing') return;
      if (cur) {
        lastCursorDIP = cur;
        updateToolbarHoverFromPoint(cur);
        if (window.__SCROLL_DEBUG__ && !dbgCursorPollLogged) {
          dbgCursorPollLogged = true;
          console.log('[scroll-debug] cursor-poll', JSON.stringify({ lastCursorDIP }));
        }
      }
    }

    const isStream = captureMode === 'stream';
    // A3: snapshot the pre-grab cursor position (already polled above) BEFORE
    // grabbing the frame — grabStreamFrame()'s drawImage()/getImageData() (or
    // the IPC await in the fallback branch) takes non-zero time, during which
    // the real cursor may keep moving, so this is captured here rather than
    // re-read from `lastCursorDIP` after the fact (which may already reflect
    // a LATER position by the time we use it below).
    const cursorAtGrabStart = lastCursorDIP ? { x: lastCursorDIP.x, y: lastCursorDIP.y } : null;

    let frame = null;
    let cursorRect = null;
    if (isStream) {
      frame = grabStreamFrame();
      if (frame) {
        // A3: poll the cursor a SECOND time, right after the frame was
        // actually captured — if it moved meaningfully between the two
        // polls, the frame's true baked-in cursor position is uncertain
        // between them, so computeUnionCursorRect conservatively excludes
        // BOTH candidate positions rather than trusting the (potentially
        // stale) pre-grab one alone.
        let cursorAtGrabEnd = cursorAtGrabStart;
        if (host && typeof host.getCursor === 'function') {
          let cur2 = null;
          try { cur2 = await host.getCursor(); } catch { cur2 = null; }
          if (gen !== grabGen || committed || scrollState !== 'capturing') return; // stale after this extra await
          if (cur2) {
            cursorAtGrabEnd = cur2;
            lastCursorDIP = cur2;
            updateToolbarHoverFromPoint(cur2);
          }
        }
        cursorRect = computeUnionCursorRect(
          streamSx, streamSy, scrollRect, frame.width, frame.height,
          cursorAtGrabStart, cursorAtGrabEnd,
        );
      }
    } else {
      try {
        frame = (host && host.grabFrame) ? await host.grabFrame() : null;
      } catch {
        frame = null;
      }
      // The desktopCapturer fallback never carries the cursor baked in a way
      // we can locate, and the frame itself never includes it — always null.
      cursorRect = null;
    }

    if (gen !== grabGen || committed || scrollState !== 'capturing') return; // stale by the time we resumed

    const fastMs = isStream ? STREAM_FAST_MS : FAST_MS;
    const idleMs = isStream ? STREAM_IDLE_MS : IDLE_MS;
    const slowMs = isStream ? STREAM_SLOW_MS : SLOW_MS;

    let delay = FAIL_MS;
    if (!frame) {
      grabFailCount++;
      if (grabFailCount >= 5) {
        if (stitcher && stitcher.totalHeight > 0) {
          finishCapture();
        } else {
          cancel();
        }
        return;
      }
      idleStreak = 0;
      delay = FAIL_MS;
    } else {
      grabFailCount = 0;
      const result = handleFrame(frame, cursorRect, t0);

      // Re-check after handleFrame(): it may have hit 'at-cap' (stop pulling,
      // wait for the user to press Done) or, via the ScrollStitcher-missing
      // guard, called cancel().
      if (gen !== grabGen || committed || scrollState !== 'capturing') return;
      if (stitcher && stitcher.atCap) return;

      if (!result) {
        // null (skipped frame / stitcher-creation bailout) — retry promptly.
        idleStreak = 0;
        delay = FAIL_MS;
      } else if (result.state === 'waiting') {
        // FR-STABLE-GATE: motion detected — the gate dropped this frame
        // before it ever reached push(). Poll quickly to catch the moment
        // the scroll actually settles (mirrors the old fast-pacing case for
        // 'first'/'appended'/'seam'/'too-fast', which existed for the same
        // "stay responsive while the view is still changing" reason).
        idleStreak = 0;
        delay = fastMs;
      } else {
        // 'stitched' or 'gap' — this grab was confirmed STABLE (the user is
        // currently paused), whether or not push() found anything new to
        // reconcile it with. Additional immediate re-polls at an unchanged
        // position add nothing, so back off exactly like the old 'idle'
        // status did: stay moderately responsive for the first couple of
        // ticks in case scrolling resumes, then settle into the slow
        // steady-state rate.
        idleStreak++;
        delay = idleStreak <= 2 ? idleMs : slowMs;
      }
    }

    const elapsed = performance.now() - t0;
    grabTimer = setTimeout(() => grabTick(gen), Math.max(30, delay - elapsed));
  }

  // Kick off the pull loop for the CURRENT session. Bumping grabGen here (via
  // the caller, onScrollReady/startCaptureStream) is not needed — grabGen is
  // only bumped in resetState(), which always runs before a session reaches
  // this point. Used both to start the IPC fallback loop directly and to
  // start pulling once a stream has finished setupStream() (captureMode is
  // already set to 'stream' by the caller in that case).
  function startGrabLoop() {
    scrollState = 'capturing';
    grabFailCount = 0;
    setAutoButtonEnabled(true); // frames are about to start flowing — auto ticks now have something to observe
    adbg('auto-button-enabled', { captureMode });
    // [scroll-debug] captureMode is already 'ipc' by the time this fires from
    // the fallback path (stream unavailable/failed) — 'stream' callers land
    // here too (post-setupStream), so only log the actual fallback case.
    if (window.__SCROLL_DEBUG__ && captureMode === 'ipc') console.log('[scroll-debug] fallback-start (ipc pull loop)');
    // [scroll-debug] E2E test hook: MECHMARK_TEST_AUTOSCROLL, relayed via the
    // arm payload's `test.autoscroll` (see capture.js's armAndShow — same
    // pattern as `test.rect`/`test.autofinishMs`), auto-triggers startAuto()
    // the moment the grab loop is actually running — equivalent to a real
    // user pressing "自動捲動", but usable from a headless/background E2E run
    // that has no real click source (and sidesteps the click-through/hover
    // timing this button's real click depends on — see
    // updateToolbarHoverFromPoint()'s comment block below). Fires at most
    // once per armed session (autoTestTriggered, reset in resetState()).
    if (!autoTestTriggered && armPayload && armPayload.test && armPayload.test.autoscroll) {
      autoTestTriggered = true;
      adbg('test-autoscroll-autopilot', {});
      startAuto();
    }
    grabTick(grabGen);
  }

  // A2 fix (E2E-observed residual cursor at the END of a capture): by the
  // time the user reaches for "Done" the cursor has typically already left
  // the content and moved onto the toolbar/button — but the grab loop has
  // usually already backed off to idle pacing (or stopped), so the LAST
  // pushed frame is often not this final, cursor-free view. This grabs ONE
  // more frame, synchronously, using whichever frame source this session was
  // already using, and hands it to ScrollStitcher.healFinalFrame — which
  // NEVER appends it to the stitched image, only closes open holes with it,
  // and only when doing so is safe (see that method's own comment). Called
  // BEFORE stopStream()/assemble() so the stream/IPC path is still alive to
  // grab from. A no-op (returns without awaiting anything meaningful) if
  // there's no stitcher yet, nothing was ever captured, or the session was
  // torn down while any of this was in flight.
  async function healBeforeFinish() {
    if (!stitcher || stitcher.totalHeight === 0) return;
    const gen = grabGen;

    // A3-style re-poll: the cursor may have moved further between the last
    // grabTick poll and this final grab (finishCapture is very often
    // triggered by the user moving the mouse toward the Done button right
    // now) — refresh `lastCursorDIP` immediately before grabbing so the
    // cursorRect passed to healFinalFrame reflects reality, not a stale tick.
    if (host && typeof host.getCursor === 'function') {
      try {
        const cur = await host.getCursor();
        if (gen === grabGen && cur) lastCursorDIP = cur;
      } catch { /* keep last known position */ }
    }
    if (gen !== grabGen) return; // torn down while awaiting the cursor poll

    let frame = null;
    let cursorRect = null;
    if (captureMode === 'stream') {
      frame = grabStreamFrame();
      if (frame) cursorRect = computeCursorRect(streamSx, streamSy, scrollRect, frame.width, frame.height);
    } else if (captureMode === 'ipc' && host && host.grabFrame) {
      try { frame = await host.grabFrame(); } catch { frame = null; }
      if (gen !== grabGen) return; // torn down while awaiting the IPC round-trip
      cursorRect = null; // the IPC/desktopCapturer path never carries the cursor
    }
    if (!frame || frame.width !== frameWidth) return;

    const px = normalizeFramePixels(frame);
    try {
      stitcher.healFinalFrame({ data: px, width: frame.width, height: frame.height }, { cursorRect });
    } catch { /* best-effort only — never block finishing the capture on this */ }
  }

  async function finishCapture() {
    if (committed) return;
    committed = true;
    stopAuto();
    stopGrabLoop();
    // A2: one last best-effort grab, used ONLY to heal any still-open cursor
    // holes before assembling — see healBeforeFinish's own comment for why
    // this is the ONLY chance some trailing holes ever get, and why it must
    // run before stopStream() tears down the frame source below.
    await healBeforeFinish();
    stopStream();
    const cv = stitcher ? stitcher.assemble() : null;
    if (!cv) {
      // Nothing usable was captured — abort the session outright. (We've
      // already latched `committed`, so go straight to host.cancel() rather
      // than the shared cancel() helper, which would no-op on that guard.)
      host && host.cancel && host.cancel();
      return;
    }
    cv.toBlob((blob) => {
      if (!blob) { host && host.cancel && host.cancel(); return; }
      blob.arrayBuffer().then((ab) => {
        host && host.scrollCommit && host.scrollCommit({ png: ab, width: cv.width, height: cv.height });
      });
    }, 'image/png');
  }

  // Shared toolbar-hover/click-through logic, driven by EITHER of two
  // position sources: this renderer's own mousemove listener (immediate when
  // it's actually delivered) and the per-grabTick host.getCursor() poll
  // (ground truth under click-through, where mousemove is not reliably
  // delivered — see grabTick's comment). Both funnel into this one function
  // so the `mouseIgnored` dedupe guard is a single source of truth: whichever
  // path runs first for a given hover-state change sends the IPC toggle, and
  // the other one's redundant call is a no-op because `wantIgnore` already
  // matches `mouseIgnored` — they never fight each other or double-send.
  //
  // Active from 'starting' onward: main makes us click-through the moment
  // scrollStart() is processed, so the Cancel button must already be
  // reachable while main is still wiring up the session (before the pull
  // loop has started).
  function updateToolbarHoverFromPoint(dipPoint) {
    if (!scrollState) return;
    const rect = $toolbar.getBoundingClientRect();
    const pad = 4;
    const inside = dipPoint.x >= rect.left - pad && dipPoint.x <= rect.right + pad &&
                   dipPoint.y >= rect.top - pad && dipPoint.y <= rect.bottom + pad;
    const wantIgnore = !inside;
    if (wantIgnore !== mouseIgnored) {
      mouseIgnored = wantIgnore;
      host && host.setIgnoreMouse && host.setIgnoreMouse(wantIgnore);
    }
  }

  // Track whether the pointer is over the floating toolbar so we can ask
  // main to toggle click-through only while it's actually needed. This is the
  // SUPPLEMENTARY position source (immediate when it fires) — the per-tick
  // host.getCursor() poll in grabTick is the primary one once click-through
  // is active, since Windows does not reliably deliver mousemove to a
  // click-through window even with { forward: true }.
  function updateToolbarHover(e) {
    // Keep the tracked cursor position fresh for cursorRect exclusion. Once
    // scrollStart() is processed, main sets { forward: true } click-through;
    // when this listener DOES still receive mousemove it's an immediate,
    // no-IPC-round-trip update, but it is no longer the only (or even
    // primary) source of truth — see grabTick's host.getCursor() poll.
    lastCursorDIP = { x: e.clientX, y: e.clientY };

    // [scroll-debug] Throttled (>=500ms apart) confirmation of whether
    // click-through mousemove forwarding is actually reaching this renderer
    // — kept even though the poll no longer depends on it, since it's still
    // useful signal for diagnosing platform mousemove-delivery differences.
    if (window.__SCROLL_DEBUG__) {
      const now = performance.now();
      if (now - dbgLastMouseLogTs >= 500) {
        dbgLastMouseLogTs = now;
        console.log('[scroll-debug] mousemove', JSON.stringify({ lastCursorDIP, scrollState }));
      }
    }

    updateToolbarHoverFromPoint({ x: e.clientX, y: e.clientY });
  }
  document.addEventListener('mousemove', updateToolbarHover);

  if ($stAuto) $stAuto.addEventListener('click', () => {
    // [scroll-debug] logged unconditionally-cheap (one boolean check) so a
    // real click that never reaches this listener (e.g. eaten by the
    // click-through/setIgnoreMouseEvents state instead of the toolbar) shows
    // up as an ABSENCE of this line in the session log rather than silence
    // being ambiguous between "click didn't fire" and "click fired but did
    // nothing".
    adbg('auto-button-click', { autoRunning, scrollState, committed, disabled: $stAuto.disabled });
    toggleAuto();
  });
  $stDone.addEventListener('click', () => finishCapture());
  $stCancel.addEventListener('click', () => cancel());

  // ---- Pointer handling ----
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return; // only left-drag starts a selection
    if (scrollState) return; // selection phase is over once scroll-capture began
    e.preventDefault();
    hideWinHover(); // dragging always wins over the auto-pick highlight
    dragging = true;
    committed = false;
    document.body.classList.add('dragging');
    startX = e.clientX;
    startY = e.clientY;
    curRect = { x: startX, y: startY, w: 0, h: 0 };
    drawSelection(curRect);
  });

  window.addEventListener('mousemove', (e) => {
    // Crosshair guides: follow the cursor on every move (dragging or not)
    // except during scroll-capture — updateGuides() itself checks
    // scrollState, so this stays a single unconditional call here rather
    // than duplicating that guard. Piggybacks on this existing listener
    // instead of adding a third window 'mousemove' handler.
    updateGuides(e.clientX, e.clientY);
    if (!dragging || scrollState) return;
    curRect = normRect(startX, startY, e.clientX, e.clientY);
    drawSelection(curRect);
  });

  // Hover auto-pick: only while idle (no drag in progress, not scroll-
  // capturing) — see hoverWindows' declaration comment for the data contract.
  window.addEventListener('mousemove', (e) => {
    if (dragging || scrollState) return;
    updateWinHover(e.clientX, e.clientY);
  });

  window.addEventListener('mouseup', (e) => {
    if (!dragging || e.button !== 0) return;
    dragging = false;
    if (scrollState) return;
    curRect = normRect(startX, startY, e.clientX, e.clientY);
    // Non-trivial selection required (avoid stray clicks committing a 0-area).
    if (curRect.w >= 3 && curRect.h >= 3) {
      if (mode === 'scroll') {
        startScrollCapture(curRect);
      } else {
        commit(curRect);
      }
      return;
    }
    // Tiny/no-drag click: if the pointer is currently over a candidate
    // window rect (hover auto-pick), treat it as if the user had dragged
    // exactly that rect — same mode branching as a real drag. The rect is
    // already local DIP and clamped (see capture.js's pushHoverWindows()),
    // so it can be handed straight to commit()/startScrollCapture().
    const hit = findHoverRect(e.clientX, e.clientY);
    if (hit) {
      if (mode === 'scroll') {
        startScrollCapture(hit);
      } else {
        commit(hit);
      }
      return;
    }
    // No drag, no window hit: keep selecting — reset to scrim (unchanged).
    $sel.style.display = 'none';
    $readout.style.display = 'none';
    resetScrim();
  });

  // Esc cancels; L toggles normal/scroll mode before a selection has started.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
    if ((e.key === 'l' || e.key === 'L') && !dragging && scrollState === null) {
      e.preventDefault();
      const next = mode === 'scroll' ? 'normal' : 'scroll';
      if (next === 'scroll' && !window.ScrollStitcher) {
        // Can't offer scroll capture without the stitcher — stay in normal
        // mode rather than arming a feature that would immediately cancel.
        console.warn('[overlay] ScrollStitcher unavailable; scroll capture disabled.');
        return;
      }
      mode = next;
      updateModeBadge();
    }
  });

  // Right-click cancels (and never shows the OS context menu).
  window.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); });

  window.addEventListener('resize', () => {
    if (dragging || $sel.style.display === 'block') return;
    resetScrim();
  });

  // Reset all interaction/visual state. Called when (re)armed for a new capture
  // and when disarmed — the overlay window is pooled and reused across captures.
  function resetState() {
    dragging = false;
    committed = false;
    startX = 0; startY = 0;
    curRect = { x: 0, y: 0, w: 0, h: 0 };
    document.body.classList.remove('dragging'); // brings the hint back
    $sel.style.display = 'none';
    $sel.classList.remove('scroll-frame');
    $sel.style.left = ''; $sel.style.top = ''; $sel.style.width = ''; $sel.style.height = '';
    $readout.style.display = 'none';
    resetScrim();
    hoverWindows = [];
    hideWinHover();
    hideGuides();

    // --- scroll-capture resource teardown (pooled window reuse) ---
    stopAuto();
    lastStitchSeq = 0;
    lastStitchResult = null;
    setAutoButtonEnabled(false);
    stopGrabLoop();
    // Bump grabGen so any grabTick() currently awaiting host.grabFrame() (or
    // any stream 'ended'/loadedmetadata callback still pending) from the
    // session we're tearing down discards its result on resume instead of
    // feeding it into whatever session (or stitcher) exists next — see
    // grabGen's declaration comment.
    grabGen++;
    // Stop the getDisplayMedia() stream (if any) and free its resources —
    // covers BOTH re-arm (new capture) and disarm (session ended); this
    // overlay window is pooled and reused, so nothing stream-related may
    // survive into the next capture.
    stopStream();
    lastCursorDIP = null;
    grabFailCount = 0;
    idleStreak = 0;
    autoTestTriggered = false;
    if (stitcher) { stitcher.dispose(); stitcher = null; }
    frameWidth = 0;
    scrollRect = null;
    scrollState = null;
    clearWarn();
    stGateWarnKind = null;
    mouseIgnored = true;
    document.body.classList.remove('scroll-capturing');
    $toolbar.style.display = 'none';
    $stHeight.textContent = '0 px';
    mode = 'normal';
    updateModeBadge();

    // [scroll-debug] per-session diagnostics counters — fresh for every
    // (re)arm/disarm, same lifecycle as the rest of the scroll state above.
    scrollDebugSeq = 0;
    dbgFrameSent = 0;
    dbgLastMouseLogTs = 0;
    dbgCursorPollLogged = false;
  }

  // ---- Boot: arm/disarm are PUSHED from main (pooled, reused overlay) ----
  if (host) {
    // main pushes this overlay's screenshot for each capture.
    host.onArm((shot) => {
      if (!shot) { cancel(); return; }
      scaleFactor = shot.scaleFactor || 1;
      // app://shots/<id> — streamed from main's protocol handler (no base64).
      $shot.src = shot.shotUrl;
      armPayload = shot;
      resetState(); // clears any leftover scroll state (also resets mode)
      mode = shot.mode === 'scroll' ? 'scroll' : 'normal';
      // [scroll-debug] `shot.test` is only ever present when at least one
      // MECHMARK_SCROLL_DEBUG/MECHMARK_TEST_* env var was set in main
      // (see capture.js armAndShow) — absent entirely in production, so
      // window.__SCROLL_DEBUG__ is always false/undefined there.
      window.__SCROLL_DEBUG__ = !!(shot.test && shot.test.debug);
      updateModeBadge();

      // [scroll-debug] E2E rig: MECHMARK_TEST_RECT lets an automated run skip
      // the manual drag-select and jump straight into scroll capture with a
      // fixed rect (relayed via shot.test.rect). Deferred one tick so the
      // rest of onArm's UI setup above (mode badge, etc.) settles first.
      if (mode === 'scroll' && shot.test && shot.test.rect) {
        const r = shot.test.rect;
        setTimeout(() => {
          if (committed || scrollState) return; // already progressed/torn down
          if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] test-rect autopilot', JSON.stringify({ rect: r }));
          startScrollCapture({ x: r.x, y: r.y, w: r.w, h: r.h });
        }, 50);
      }
    });
    // main signals capture ended; clear state so the next show starts clean.
    host.onDisarm(() => { resetState(); });
    // main pushes candidate top-level window rects for hover auto-pick, once
    // per capture, asynchronously after the screenshot itself (see
    // capture.js's pushHoverWindows()). Guarded: an older/mismatched preload
    // build, or a wheel-inject.js without enumTopWindows, simply never calls
    // this — hover auto-pick then just never lights up, no other overlay
    // behaviour is affected.
    if (typeof host.onWindows === 'function') {
      host.onWindows((rects) => {
        hoverWindows = Array.isArray(rects) ? rects : [];
      });
    }
    // main has finished wiring up click-through + content protection for the
    // scroll session, and hands us a seed cursor position; safe to start
    // pulling frames (stream first, falling back to host.grabFrame()).
    if (typeof host.onScrollReady === 'function') {
      host.onScrollReady((info) => {
        lastCursorDIP = (info && info.cursorPos) ? info.cursorPos : null;
        if (window.__SCROLL_DEBUG__) console.log('[scroll-debug] scroll-ready', JSON.stringify({ cursorPos: lastCursorDIP }));
        startCaptureStream();
      });
    }
    // Tell main we're listening; it will arm us (now or on the next capture).
    host.ready();
  }
})();

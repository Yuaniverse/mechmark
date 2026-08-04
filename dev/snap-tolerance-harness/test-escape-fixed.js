// Reproduces the FIXED select.js whole-object translate data flow
// (src/tools/select.js onPointerDown ~L76-90 / onPointerMove ~L108-129) against
// the real snapTranslate() from src/snap.js.
//
// Unlike the old flow (dev/snap-tolerance-harness/test-escape.js), the fix:
//   - snapshots drag.startWorld (raw cursor at pointerdown) and drag.startBounds
//     (selection bounds at pointerdown) ONCE, not every frame;
//   - every pointermove computes totalDx/totalDy = p - startWorld (an ABSOLUTE,
//     cumulative offset from the drag origin, never a delta off the previous
//     frame's already-snapped position);
//   - feeds that fixed startBounds + cumulative offset into snapTranslate();
//   - applies only the incremental step (target - drag.applied) to the object,
//     then updates drag.applied = target.
//
// snap.js now has capture/release hysteresis. Once an axis snaps, it stays
// snapped until the cursor's cumulative offset from the snap LINE exceeds
// SNAP_RELEASE_TOL (not SNAP_CAPTURE_TOL, which only governs the initial
// grab). Hysteresis is caller-driven: the fixed flow's `drag` state must
// carry `sticky` forward across pointermoves exactly like it already
// carries `drag.applied`, so this harness threads it below.
//
// Run: node dev/snap-tolerance-harness/test-escape-fixed.js
import { snapTranslate, SNAP_CAPTURE_TOL, SNAP_RELEASE_TOL } from '../../src/snap.js';

// --- Minimal env, zoom = 1 so env.px(n) === n (screen px == world px) ---
const env = {
  px: (n) => n,
  scene: {
    objects: [],
    imageSize: { w: 200, h: 200 }, // canvas-bounds edges at x=0,200 / y=0,200
  },
  typeFor: () => ({ bounds: (o) => o }),
};

// One simulated whole-object drag, driving snapTranslate() exactly the way
// the fixed select.js onPointerDown/onPointerMove do.
function simulateDrag({ label, startObj, startCursor, altKey, frames }) {
  console.log(`\n=== ${label} (capture=${SNAP_CAPTURE_TOL}, release=${SNAP_RELEASE_TOL} world px @ zoom=1) ===`);
  // onPointerDown: snapshot origin once.
  const drag = {
    startWorld: { ...startCursor },
    startBounds: { ...startObj },
    applied: { x: 0, y: 0 },
    sticky: null, // hysteresis state, carried forward across pointermoves same as `applied`
  };
  let obj = { ...startObj };
  let cursor = { ...startCursor };
  const startCursorX = cursor.x;
  const startObjX = obj.minX;

  console.log('frame | cursor cumulative Δ | object cumulative Δ | totalDx (from origin) | applied step dx');
  for (let i = 1; i < frames.length; i++) {
    const p = frames[i]; // absolute raw cursor point this pointermove event
    cursor = { ...p };

    const totalDx = p.x - drag.startWorld.x, totalDy = p.y - drag.startWorld.y;
    let targetDx = totalDx, targetDy = totalDy;
    if (!altKey) {
      const r = snapTranslate(drag.startBounds, totalDx, totalDy, env, { excludeIds: new Set(), sticky: drag.sticky });
      drag.sticky = r.sticky;
      targetDx = r.dx; targetDy = r.dy;
    }
    const stepDx = targetDx - drag.applied.x, stepDy = targetDy - drag.applied.y;
    drag.applied.x = targetDx; drag.applied.y = targetDy;

    obj = { minX: obj.minX + stepDx, maxX: obj.maxX + stepDx, minY: obj.minY + stepDy, maxY: obj.maxY + stepDy };

    const cursorCum = (cursor.x - startCursorX).toFixed(2);
    const objCum = (obj.minX - startObjX).toFixed(2);
    console.log(`${String(i).padStart(5)} | ${String(cursorCum).padStart(20)} | ${String(objCum).padStart(20)} | ${totalDx.toFixed(2).padStart(22)} | ${stepDx.toFixed(3).padStart(16)}`);
  }

  const finalCursorCum = cursor.x - startCursorX;
  const finalObjCum = obj.minX - startObjX;
  console.log(`Final: cursor moved ${finalCursorCum.toFixed(2)}px total, object moved ${finalObjCum.toFixed(3)}px total.`);
  return { finalCursorCum, finalObjCum, obj };
}

function buildFrames(startCursor, frameDeltaWorldPx, frames) {
  const out = [{ ...startCursor }];
  let x = startCursor.x;
  for (let i = 1; i <= frames; i++) { x += frameDeltaWorldPx; out.push({ x, y: startCursor.y }); }
  return out;
}

// ---------------------------------------------------------------------------
// Scenario A: slow drag, 1 world px/frame x 30 frames (30px cumulative cursor
// travel, well past SNAP_RELEASE_TOL). Object starts snapped with its left
// edge on x=0. With hysteresis threaded, the axis stays held while
// cumulative totalDx (measured from the FIXED drag origin, per the
// absolute-displacement fix) is <= SNAP_RELEASE_TOL, then releases once it
// exceeds SNAP_RELEASE_TOL — so the relevant lag scale here is release, not
// capture. Expect: object eventually tracks the cursor (no permanent-pin
// regression); final lag should be release-scale, not the full 30px cursor
// travel.
{
  const startObj = { minX: 0, maxX: 20, minY: 50, maxY: 70 };
  const startCursor = { x: 10, y: 60 };
  const frames = buildFrames(startCursor, 1, 30);
  const { finalCursorCum, finalObjCum } = simulateDrag({
    label: 'Scenario A: slow drag, 1px/frame x 30 frames', startObj, startCursor, altKey: false, frames,
  });
  const lag = Math.abs(finalCursorCum - finalObjCum);
  console.log(`Cursor cum=${finalCursorCum.toFixed(2)}px, object cum=${finalObjCum.toFixed(2)}px, lag=${lag.toFixed(2)}px (release-scale = ${SNAP_RELEASE_TOL}px).`);
  if (finalObjCum > 20 && lag <= SNAP_RELEASE_TOL + 0.5) {
    console.log('NO ACCUMULATION BUG: object followed the cursor (bounded release-scale lag) once cumulative distance exceeded release.');
  } else if (Math.abs(finalObjCum) < 0.001) {
    console.log('ESCAPE BUG STILL PRESENT: object never moved despite 30x the tolerance in cumulative cursor travel.');
  } else {
    console.log('UNEXPECTED: check per-frame table above.');
  }
}

// ---------------------------------------------------------------------------
// Scenario F: object edge already snapped to x=0; cursor jitters +-1px around
// its start point for 20 frames (well within the SNAP_RELEASE_TOL band, so
// hysteresis should keep the axis held throughout regardless of capture).
// Expect: object stays pinned to the snap line the whole time (no drift/jitter).
{
  const startObj = { minX: 0, maxX: 20, minY: 50, maxY: 70 };
  const startCursor = { x: 10, y: 60 };
  const jitterFrames = [{ ...startCursor }];
  const pattern = [1, -1, 1, -1, 0.5, -0.5, 1, -1, 1, -1, 1, -1, 0.5, -0.5, 1, -1, 1, -1, 1, -1];
  let x = startCursor.x;
  for (const d of pattern) { x = startCursor.x + d; jitterFrames.push({ x, y: startCursor.y }); }
  const { obj } = simulateDrag({
    label: 'Scenario F: cursor jitters +-1px around a snap line for 20 frames', startObj, startCursor, altKey: false, frames: jitterFrames,
  });
  console.log(`Object minX after jitter: ${obj.minX.toFixed(4)} (started at 0).`);
  if (Math.abs(obj.minX) < 0.001) {
    console.log('SNAP HOLDS: object stayed pinned to the snap line through jitter (no regression).');
  } else {
    console.log('SNAP BROKE: object drifted off the line during sub-tolerance jitter.');
  }
}

// ---------------------------------------------------------------------------
// Scenario G: Alt held throughout -> snapping is skipped entirely; object must
// track the cursor 1:1 from frame 1, with zero snap correction.
{
  const startObj = { minX: 0, maxX: 20, minY: 50, maxY: 70 };
  const startCursor = { x: 10, y: 60 };
  const frames = buildFrames(startCursor, 1, 10);
  const { finalCursorCum, finalObjCum } = simulateDrag({
    label: 'Scenario G: Alt held, 1px/frame x 10 frames, snap disabled', startObj, startCursor, altKey: true, frames,
  });
  console.log(`Cursor cum=${finalCursorCum.toFixed(2)}px, object cum=${finalObjCum.toFixed(2)}px.`);
  if (Math.abs(finalCursorCum - finalObjCum) < 1e-9) {
    console.log('ALT BYPASS OK: object tracked the cursor exactly 1:1 with no snap correction.');
  } else {
    console.log('ALT BYPASS BROKEN: object did not track the cursor 1:1 while Alt was held.');
  }
}

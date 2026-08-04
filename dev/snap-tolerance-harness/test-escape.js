// Reproduces the select.js whole-object translate data flow (src/tools/select.js:85-115)
// against the real snapTranslate() from src/snap.js.
//
// snap.js now has capture/release hysteresis, which is caller-driven: the
// caller must carry the `sticky` cell returned by snapTranslate() forward
// into the next call, exactly like it already carries `cursor`/`obj` state
// across pointermove events below. This harness does that threading — a
// naive rename of the old SNAP_TOL import without threading `sticky` would
// silently fall back to held=null every frame and never exercise release
// at all.
//
// Empirically (see Scenario A/B/C output), threading `sticky` does NOT fix
// this OLD data flow's escape bug — it makes it worse. Because `rawDx` is
// always exactly the per-frame delta (the raw cursor tracks itself,
// unaffected by snapping) and `bounds` is re-read from the object's already
// snap-corrected position every frame, the distance-from-line the held cell
// sees never grows past a single frame's delta, so it never crosses
// SNAP_RELEASE_TOL and the object is captured forever the instant a single
// frame's delta is <= SNAP_CAPTURE_TOL. Escaping this OLD flow requires a
// single frame's raw delta > SNAP_CAPTURE_TOL (Scenario D); cumulative
// travel is irrelevant (Scenario A: 30px cumulative, still 0 object
// movement). This is exactly the class of bug the drag.startWorld/
// startBounds absolute-displacement fix (see test-escape-fixed.js) exists
// to prevent — hysteresis alone does not.
//
// Run: node dev/snap-tolerance-harness/test-escape.js
import { snapTranslate, snapPoint, SNAP_CAPTURE_TOL, SNAP_RELEASE_TOL } from '../../src/snap.js';

// --- Minimal env, zoom = 1 so env.px(n) === n (screen px == world px) ---
const env = {
  px: (n) => n,
  scene: {
    objects: [],          // no sibling objects — deliberately testing the "few objects" case
    imageSize: { w: 200, h: 200 }, // canvas-bounds edges at x=0,200 / y=0,200 (always "relevant", see snap.js:41 isCanvasBounds bypass of spanNear)
  },
  typeFor: () => ({ bounds: (o) => o }),
};

function runScenario(label, frameDeltaWorldPx, frames) {
  console.log(`\n=== ${label} (capture=${SNAP_CAPTURE_TOL}, release=${SNAP_RELEASE_TOL} world px @ zoom=1, per-frame raw delta=${frameDeltaWorldPx}px x ${frames} frames) ===`);
  // Moving object's bounds already sitting snapped with its left edge on x=0
  // (as if a previous drag had already snapped it there).
  let obj = { minX: 0, maxX: 20, minY: 50, maxY: 70 };
  // The raw cursor position select.js tracks as `last` (src/tools/select.js:11,42,89).
  let cursor = { x: 10, y: 60 };
  const startCursorX = cursor.x;
  const startObjX = obj.minX;
  // Caller-owned hysteresis state, threaded across frames just like `cursor`/`obj`.
  let sticky = null;

  console.log('frame | cursor cumulative Δ | object cumulative Δ | this-frame raw dx | this-frame applied dx (post-snap)');
  for (let i = 1; i <= frames; i++) {
    // pointermove: new raw cursor point
    const p = { x: cursor.x + frameDeltaWorldPx, y: cursor.y };
    // select.js:88 — dx computed from RAW previous `last`, not from the snap line
    const rawDx = p.x - cursor.x, rawDy = p.y - cursor.y;
    // select.js:89 — `last` immediately overwritten with the raw p (never the snapped result)
    cursor = { ...p };

    // select.js:104 selectionBounds() re-reads the object's CURRENT (already
    // snapped-in-place) bounds every frame — not the drag's original bounds.
    const bounds = { ...obj };
    const r = snapTranslate(bounds, rawDx, rawDy, env, { excludeIds: new Set(), sticky });
    sticky = r.sticky;
    const appliedDx = r.dx, appliedDy = r.dy;

    // select.js:110-113 — type.translate applies the (possibly snap-corrected) dx/dy
    obj = { minX: obj.minX + appliedDx, maxX: obj.maxX + appliedDx, minY: obj.minY + appliedDy, maxY: obj.maxY + appliedDy };

    const cursorCum = (cursor.x - startCursorX).toFixed(2);
    const objCum = (obj.minX - startObjX).toFixed(2);
    console.log(`${String(i).padStart(5)} | ${String(cursorCum).padStart(20)} | ${String(objCum).padStart(20)} | ${rawDx.toFixed(2).padStart(18)} | ${appliedDx.toFixed(3).padStart(20)}`);
  }

  const finalCursorCum = cursor.x - startCursorX;
  const finalObjCum = obj.minX - startObjX;
  console.log(`Final: cursor moved ${finalCursorCum}px total, object moved ${finalObjCum.toFixed(3)}px total.`);
  if (Math.abs(finalObjCum) < 0.001) {
    console.log('ESCAPE BUG CONFIRMED: object never moved despite 30x the tolerance in cumulative cursor travel.');
  } else if (Math.abs(finalObjCum - finalCursorCum) < 0.001) {
    console.log('NO ACCUMULATION BUG: object tracked the cursor 1:1 once cumulative distance exceeded tolerance.');
  } else {
    console.log('PARTIAL: object moved, but lagged the cursor (see per-frame table above).');
  }
  return { finalCursorCum, finalObjCum };
}

// Scenario A: slow drag — 1 world px per pointermove event, 30 consecutive events (30px cumulative cursor travel, well past SNAP_RELEASE_TOL).
runScenario('Scenario A: slow drag, 1px/frame', 1, 30);

// Scenario B: a single fast frame that jumps past SNAP_CAPTURE_TOL immediately (e.g. a fast mouse flick sampled as one big pointermove delta).
runScenario('Scenario B: one big frame, 5px in a single frame', 5, 1);

// Scenario C: per-frame delta just at the capture boundary (world==screen since zoom=1)
runScenario('Scenario C: per-frame delta == SNAP_CAPTURE_TOL exactly', SNAP_CAPTURE_TOL, 5);

// Scenario D: per-frame delta just above the capture boundary
runScenario('Scenario D: per-frame delta == SNAP_CAPTURE_TOL + 0.1', SNAP_CAPTURE_TOL + 0.1, 3);

// --- rect.js / revcloud.js new-shape-draw path (src/tools/rect.js:73-78) ---
// Unlike select.js's whole-object move, this path feeds snapPoint() the RAW
// ABSOLUTE cursor world point every pointermove event (src/app.js:238,256-258
// -> world = wpt(ev) computed fresh from ev.clientX/clientY each event, no
// delta/accumulator involved). Simulate the corner (`st.b`) growing away from
// a snap line at x=0 by moving the ABSOLUTE cursor position frame by frame,
// exactly like a real pointermove stream would deliver it.
function runAbsoluteScenario(label, frameDeltaWorldPx, frames) {
  // No `sticky` is threaded here — this deliberately mirrors rect.js/revcloud.js's
  // stateless corner-drag flow (a fresh absolute point every frame, no persisted
  // drag state), so every call starts with held=null and only SNAP_CAPTURE_TOL
  // (not release) governs whether the point snaps.
  console.log(`\n=== ${label} (absolute-point snapPoint path, no sticky threaded, SNAP_CAPTURE_TOL=${SNAP_CAPTURE_TOL}) ===`);
  let cursorX = 0; // starts ON the snap line (x=0), like the object's corner does in select.js scenarios
  console.log('frame | cursor absolute x (== cumulative Δ from 0) | snapped st.b.x | escaped?');
  let escapedAtFrame = null;
  for (let i = 1; i <= frames; i++) {
    cursorX += frameDeltaWorldPx; // absolute cursor position this event, NOT a delta relative to a lagging object
    const p = { x: cursorX, y: 60 };
    const r = snapPoint(p, env); // src/tools/rect.js:76 — st.b = snapPoint(p, env).p
    const escaped = Math.abs(r.p.x - p.x) < 1e-9; // unsnapped == returned point equals raw input
    if (escaped && escapedAtFrame === null) escapedAtFrame = i;
    console.log(`${String(i).padStart(5)} | ${cursorX.toFixed(2).padStart(10)} | ${r.p.x.toFixed(3).padStart(14)} | ${escaped}`);
  }
  console.log(escapedAtFrame
    ? `Escaped at frame ${escapedAtFrame}, i.e. after only ${(escapedAtFrame * frameDeltaWorldPx).toFixed(2)}px of ABSOLUTE cursor travel from the line (no accumulation lag).`
    : 'Never escaped within simulated frames.');
}

// Scenario E: same slow 1px/frame movement as Scenario A, but through the
// absolute-point rect.js/revcloud.js data flow instead of select.js's delta flow.
runAbsoluteScenario('Scenario E: rect/revcloud new-box draw, slow 1px/frame absolute cursor', 1, 10);


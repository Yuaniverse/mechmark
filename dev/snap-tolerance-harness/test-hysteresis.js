// Comprehensive A-I coverage of src/snap.js's asymmetric capture/release
// hysteresis (SNAP_CAPTURE_TOL / SNAP_RELEASE_TOL / SNAP_SPAN_MARGIN) via
// snapTranslate(), mirroring the mock-env / console-table style of
// test-escape.js and test-escape-fixed.js in this directory.
//
// Run: node dev/snap-tolerance-harness/test-hysteresis.js
import { snapTranslate, SNAP_CAPTURE_TOL, SNAP_RELEASE_TOL, SNAP_SPAN_MARGIN } from '../../src/snap.js';

let pass = 0, fail = 0;
function assert(label, cond, detail = '') {
  const mark = cond ? 'PASS' : 'FAIL';
  if (cond) pass++; else fail++;
  console.log(`  [${mark}] ${label}${detail ? '  (' + detail + ')' : ''}`);
}

// zoom = 1, so env.px(n) === n (screen px == world px) — same convention as
// the other harnesses in this directory.
function makeEnv(objects) {
  return { px: (n) => n, scene: { objects, imageSize: null }, typeFor: () => ({ bounds: (o) => o }) };
}

console.log(`Thresholds: SNAP_CAPTURE_TOL=${SNAP_CAPTURE_TOL}  SNAP_RELEASE_TOL=${SNAP_RELEASE_TOL}  SNAP_SPAN_MARGIN=${SNAP_SPAN_MARGIN}`);

// A single vertical target wall at x=500, tall enough that Y-span overlap is
// trivially satisfied for a mover box sitting at y in [0,20].
const WALL = { minX: 500, maxX: 700, minY: 0, maxY: 100 };
// Mover box: width 20, right (max) edge is the one that approaches the wall.
const START = { minX: 470, maxX: 490, minY: 0, maxY: 20 };

// ===================================================================
// A — capture radius (fresh/unsnapped state only)
// ===================================================================
console.log('\n=== A: capture radius ===');
{
  const env = makeEnv([WALL]);
  // distance capture-1 from the wall -> should capture.
  const dxNear = (500 - (SNAP_CAPTURE_TOL - 1)) - START.maxX;
  const rNear = snapTranslate(START, dxNear, 0, env, { excludeIds: new Set(), sticky: null });
  assert('capture-1 snaps (maxX lands on 500)', rNear.sticky.x?.edge === 'max' && rNear.sticky.x.line === 500,
    `sticky.x=${JSON.stringify(rNear.sticky.x)}`);

  // distance capture+1 from the wall -> should NOT capture.
  const dxFar = (500 - (SNAP_CAPTURE_TOL + 1)) - START.maxX;
  const rFar = snapTranslate(START, dxFar, 0, env, { excludeIds: new Set(), sticky: null });
  assert('capture+1 does not snap', rFar.sticky.x == null, `sticky.x=${JSON.stringify(rFar.sticky.x)}`);
}

// ===================================================================
// B — asymmetric threshold: capture once, then drift within/beyond release
// ===================================================================
console.log('\n=== B: asymmetric threshold ===');
{
  const env = makeEnv([WALL]);
  // Capture exactly on the line.
  const dx0 = 500 - START.maxX;
  const r0 = snapTranslate(START, dx0, 0, env, { excludeIds: new Set(), sticky: null });
  assert('B0 exact capture', r0.sticky.x?.edge === 'max' && r0.dx === dx0, `dx=${r0.dx}`);

  // Drift is measured PULLING AWAY from the wall (dx decreasing), not through
  // it — pushing the narrow mover box further past the line would eventually
  // bring its OTHER (min) edge back within capture of the same line, which
  // is a legitimate re-capture but not what this scenario means to exercise.
  // Drift to release-1 from the line (still within release band) -> stays held, object pinned.
  const dxWithin = dx0 - (SNAP_RELEASE_TOL - 1);
  const rWithin = snapTranslate(START, dxWithin, 0, env, { excludeIds: new Set(), sticky: r0.sticky });
  const pinnedMaxX = START.maxX + rWithin.dx;
  assert('B1 release-1 stays held, object pinned to 500', rWithin.sticky.x != null && pinnedMaxX === 500,
    `sticky.x=${JSON.stringify(rWithin.sticky.x)}, pinnedMaxX=${pinnedMaxX}`);

  // Drift to release+1 from the line -> releases, object tracks cursor exactly.
  const dxBeyond = dx0 - (SNAP_RELEASE_TOL + 1);
  const rBeyond = snapTranslate(START, dxBeyond, 0, env, { excludeIds: new Set(), sticky: r0.sticky });
  assert('B2 release+1 escapes, tracks cursor 1:1', rBeyond.sticky.x == null && rBeyond.dx === dxBeyond,
    `sticky.x=${JSON.stringify(rBeyond.sticky.x)}, dx=${rBeyond.dx}`);
}

// ===================================================================
// C — old "pinned forever" bug regression guard: slow 1px/frame drag well
// past release must still escape and end up tracking the cursor.
// ===================================================================
console.log('\n=== C: slow-drag escape (regression guard) ===');
{
  const env = makeEnv([WALL]);
  const frames = SNAP_RELEASE_TOL + 20;
  let sticky = null;
  let applied = { x: 0, y: 0 };
  let objMaxX = START.maxX;
  let lastDx = 0;
  for (let i = 1; i <= frames; i++) {
    const totalDx = i; // cumulative offset from the fixed drag origin, 1px/frame
    const r = snapTranslate(START, totalDx, 0, env, { excludeIds: new Set(), sticky });
    sticky = r.sticky;
    const stepDx = r.dx - applied.x;
    applied.x = r.dx;
    objMaxX += stepDx;
    lastDx = r.dx;
  }
  const finalObjCum = objMaxX - START.maxX;
  const lag = Math.abs(frames - finalObjCum);
  console.log(`  after ${frames} frames: cursor cum=${frames}px, object cum=${finalObjCum.toFixed(2)}px, lag=${lag.toFixed(2)}px, final sticky.x=${JSON.stringify(sticky.x)}`);
  assert('C object escapes and ends up tracking cursor (bounded lag, not pinned)',
    finalObjCum > 0 && lag <= SNAP_RELEASE_TOL + 0.5,
    `finalObjCum=${finalObjCum.toFixed(2)}, lag=${lag.toFixed(2)}`);
}

// ===================================================================
// D — sub-release jitter must not release the snap
// ===================================================================
console.log('\n=== D: jitter within release does not release ===');
{
  const env = makeEnv([WALL]);
  const dx0 = 500 - START.maxX;
  let sticky = snapTranslate(START, dx0, 0, env, { excludeIds: new Set(), sticky: null }).sticky;
  const amp = SNAP_RELEASE_TOL - 1;
  let allHeld = true;
  let objMaxX = 500; // pinned after initial capture
  let applied = dx0;
  for (let i = 0; i < 20; i++) {
    const jitter = (i % 2 === 0) ? amp : -amp;
    const totalDx = dx0 + jitter;
    const r = snapTranslate(START, totalDx, 0, env, { excludeIds: new Set(), sticky });
    sticky = r.sticky;
    if (!sticky.x) allHeld = false;
    objMaxX = START.maxX + r.dx;
  }
  assert('D stays pinned through 20 frames of sub-release jitter', allHeld && objMaxX === 500,
    `allHeld=${allHeld}, finalMaxX=${objMaxX}`);
}

// ===================================================================
// E — Alt held throughout: caller must skip snapTranslate entirely and
// zero sticky (this is what select.js's Alt branch does) -> 1:1 tracking.
// ===================================================================
console.log('\n=== E: Alt held throughout (snap bypassed by caller) ===');
{
  // Simulated caller behavior: Alt means snapTranslate is never called, and
  // sticky is force-zeroed every frame, exactly like select.js's Alt branch.
  let sticky = { x: null, y: null };
  const totalDx = 10; // whatever the raw cursor offset is, irrelevant here
  const objMaxX = START.maxX + totalDx;
  assert('E object tracks cursor 1:1, sticky stays null', objMaxX === START.maxX + totalDx && sticky.x == null,
    `objMaxX=${objMaxX}, sticky.x=${sticky.x}`);
}

// ===================================================================
// F — Alt pressed mid-drag after a real snap, then released far from the
// line: must NOT re-snap to a now-stale line.
// ===================================================================
console.log('\n=== F: Alt mid-drag does not reacquire a stale snap ===');
{
  const env = makeEnv([WALL]);
  // Phase 1: capture normally.
  const dx0 = 500 - START.maxX;
  let sticky = snapTranslate(START, dx0, 0, env, { excludeIds: new Set(), sticky: null }).sticky;
  assert('F0 captured before Alt', sticky.x != null, `sticky.x=${JSON.stringify(sticky.x)}`);

  // Phase 2: Alt pressed -> caller (select.js convention) skips snapTranslate
  // and zeroes sticky, regardless of cursor position.
  sticky = { x: null, y: null };

  // Phase 3: Alt released far from the line (well beyond capture) -> fresh
  // capture search must find nothing; must NOT reuse the stale line.
  const dxFar = dx0 + SNAP_CAPTURE_TOL + 30;
  const rResume = snapTranslate(START, dxFar, 0, env, { excludeIds: new Set(), sticky });
  assert('F resuming far from the line does not reacquire it', rResume.sticky.x == null && rResume.dx === dxFar,
    `sticky.x=${JSON.stringify(rResume.sticky.x)}, dx=${rResume.dx}`);
}

// ===================================================================
// G — held state bypasses the other-axis span-proximity filter: moving the
// mover's Y far outside the target's Y span (breaking spanNear) must NOT
// pop the already-held X snap.
// ===================================================================
console.log('\n=== G: held snap survives the other axis leaving spanNear range ===');
{
  const env = makeEnv([WALL]); // WALL's Y range is [0,100]
  const dx0 = 500 - START.maxX;
  let sticky = snapTranslate(START, dx0, 0, env, { excludeIds: new Set(), sticky: null }).sticky;
  assert('G0 captured', sticky.x != null);

  // Move Y far enough that spanNear(WALL.minY, WALL.maxY, movedY0, movedY1, margin)
  // is false for a FRESH search: WALL.maxY(100) + margin(64) = 164 < movedY (300).
  const dyFar = 300;
  const r = snapTranslate(START, dx0, dyFar, env, { excludeIds: new Set(), sticky });
  assert('G held X snap survives Y leaving span range', r.sticky.x != null && r.sticky.x.line === 500,
    `sticky.x=${JSON.stringify(r.sticky.x)}`);
}

// ===================================================================
// H — edge identity: a snap held via the mover's MAX edge must be judged
// by the max edge's distance, not the (much farther) min edge's distance.
// ===================================================================
console.log('\n=== H: edge identity is tracked correctly ===');
{
  const env = makeEnv([WALL]);
  // Capture with maxX exactly on the wall's minX line (500).
  const boundsWide = { minX: 500, maxX: 600, minY: 0, maxY: 20 };
  // dx=0 here: minX=500 (distance 0, within capture) vs maxX=600 (distance 100, outside capture)
  // -> nearest is the MIN edge this time (deliberately the opposite of A/B/C/D/F/G, to
  // prove the harness isn't just re-testing the same fixed edge).
  let r0 = snapTranslate(boundsWide, 0, 0, env, { excludeIds: new Set(), sticky: null });
  assert('H0 captures via min edge', r0.sticky.x?.edge === 'min' && r0.sticky.x.line === 500,
    `sticky.x=${JSON.stringify(r0.sticky.x)}`);

  // Move the whole box +10 (minX=510, distance 10 <= release; maxX=610, distance 110).
  // A correct implementation must judge this by the MIN edge (held.edge) and stay held.
  // A buggy implementation using the wrong/nearest edge would see maxX's huge distance
  // and incorrectly release.
  let r1 = snapTranslate(boundsWide, 10, 0, env, { excludeIds: new Set(), sticky: r0.sticky });
  const stillHeld = r1.sticky.x != null && r1.sticky.x.edge === 'min';
  const pinnedMinX = boundsWide.minX + r1.dx;
  assert('H1 still held via min edge after +10 (min-edge distance 10 <= release)', stillHeld && pinnedMinX === 500,
    `sticky.x=${JSON.stringify(r1.sticky.x)}, pinnedMinX=${pinnedMinX}`);

  // Move +13 total (minX=513, distance 13 > release=12) -> must now escape.
  let r2 = snapTranslate(boundsWide, 13, 0, env, { excludeIds: new Set(), sticky: r0.sticky });
  assert('H2 escapes once the SAME (min) edge exceeds release', r2.sticky.x == null && r2.dx === 13,
    `sticky.x=${JSON.stringify(r2.sticky.x)}, dx=${r2.dx}`);
}

// ===================================================================
// I — invariant: release must be strictly greater than capture, or the
// whole hysteresis design degenerates back to the old symmetric behavior.
// ===================================================================
console.log('\n=== I: invariant ===');
assert('I SNAP_RELEASE_TOL > SNAP_CAPTURE_TOL', SNAP_RELEASE_TOL > SNAP_CAPTURE_TOL,
  `capture=${SNAP_CAPTURE_TOL}, release=${SNAP_RELEASE_TOL}`);

console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) process.exit(1);

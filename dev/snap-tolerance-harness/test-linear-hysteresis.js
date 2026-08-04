// Exercises src/tools/linear.js's type.snapHandle() against the shared
// asymmetric capture/release thresholds now imported from src/snap.js
// (SNAP_CAPTURE_TOL / SNAP_RELEASE_TOL), replacing the old local `const SNAP
// = 3` symmetric radius. Mirrors the mock-env / console-table style of
// test-escape.js and test-escape-fixed.js in this directory.
//
// Run: node dev/snap-tolerance-harness/test-linear-hysteresis.js
import { type } from '../../src/tools/linear.js';
import { SNAP_CAPTURE_TOL, SNAP_RELEASE_TOL } from '../../src/snap.js';

let pass = 0, fail = 0;
function assert(label, cond, detail = '') {
  const mark = cond ? 'PASS' : 'FAIL';
  if (cond) pass++; else fail++;
  console.log(`  [${mark}] ${label}${detail ? '  (' + detail + ')' : ''}`);
}

// zoom = 1, so env.px(n) === n (screen px == world px) — same convention as
// the other harnesses in this directory.
function makeEnv(objects) {
  return { px: (n) => n, scene: { objects } };
}

console.log(`Thresholds: SNAP_CAPTURE_TOL=${SNAP_CAPTURE_TOL}  SNAP_RELEASE_TOL=${SNAP_RELEASE_TOL}`);

// ===================================================================
// J — mid handle: level alignment to another same-axis dim's level
// ===================================================================
console.log('\n=== J: mid handle level alignment (horizontal axis) ===');
{
  const otherH = { id: 'oH', kind: 'linear', axis: 'horizontal', level: 100, a: { x: 0, y: 200 }, b: { x: 80, y: 200 } };
  const meH = { id: 'meH', kind: 'linear', axis: 'horizontal', level: 50, a: { x: 5, y: 50 }, b: { x: 75, y: 50 } };
  const env = makeEnv([otherH]);

  // J1: fresh drag, cursor within capture-1 of the target level -> should snap.
  const p1 = { x: 40, y: 100 - (SNAP_CAPTURE_TOL - 1) };
  const r1 = type.snapHandle(meH, 'mid', p1, env, null);
  assert('J1 capture-1 snaps to level 100', r1.p.y === 100 && r1.sticky.y != null,
    `p.y=${r1.p.y}, sticky.y=${JSON.stringify(r1.sticky.y && { line: r1.sticky.y.line })}`);

  // J2: fresh drag, cursor just outside capture (capture+1) -> should NOT snap.
  const p2 = { x: 40, y: 100 - (SNAP_CAPTURE_TOL + 1) };
  const r2 = type.snapHandle(meH, 'mid', p2, env, null);
  assert('J2 capture+1 does not snap', r2.p.y === p2.y && r2.sticky.y == null,
    `p.y=${r2.p.y}`);

  // J3: continue from the J1 snap; move to release-1 from the line -> stays snapped.
  const p3 = { x: 40, y: 100 - (SNAP_RELEASE_TOL - 1) };
  const r3 = type.snapHandle(meH, 'mid', p3, env, r1.sticky);
  assert('J3 release-1 (from held snap) stays snapped', r3.p.y === 100 && r3.sticky.y != null,
    `p.y=${r3.p.y}`);

  // J4: continue from J3; move past release -> unsnaps.
  const p4 = { x: 40, y: 100 - (SNAP_RELEASE_TOL + 1) };
  const r4 = type.snapHandle(meH, 'mid', p4, env, r3.sticky);
  assert('J4 release+1 (from held snap) escapes', r4.p.y === p4.y && r4.sticky.y == null,
    `p.y=${r4.p.y}`);
}

console.log('\n=== J: mid handle level alignment (vertical axis) ===');
{
  const otherV = { id: 'oV', kind: 'linear', axis: 'vertical', level: 100, a: { x: 200, y: 0 }, b: { x: 200, y: 80 } };
  const meV = { id: 'meV', kind: 'linear', axis: 'vertical', level: 50, a: { x: 50, y: 5 }, b: { x: 50, y: 75 } };
  const env = makeEnv([otherV]);

  const p1 = { x: 100 - (SNAP_CAPTURE_TOL - 1), y: 40 };
  const r1 = type.snapHandle(meV, 'mid', p1, env, null);
  assert('capture-1 snaps to level 100', r1.p.x === 100 && r1.sticky.x != null, `p.x=${r1.p.x}`);

  const p2 = { x: 100 - (SNAP_CAPTURE_TOL + 1), y: 40 };
  const r2 = type.snapHandle(meV, 'mid', p2, env, null);
  assert('capture+1 does not snap', r2.p.x === p2.x && r2.sticky.x == null, `p.x=${r2.p.x}`);

  const p3 = { x: 100 - (SNAP_RELEASE_TOL - 1), y: 40 };
  const r3 = type.snapHandle(meV, 'mid', p3, env, r1.sticky);
  assert('release-1 (from held snap) stays snapped', r3.p.x === 100 && r3.sticky.x != null, `p.x=${r3.p.x}`);

  const p4 = { x: 100 - (SNAP_RELEASE_TOL + 1), y: 40 };
  const r4 = type.snapHandle(meV, 'mid', p4, env, r3.sticky);
  assert('release+1 (from held snap) escapes', r4.p.x === p4.x && r4.sticky.x == null, `p.x=${r4.p.x}`);
}

// ===================================================================
// K — a/b endpoint handles: independent x / y snap to another dim's a/b
// ===================================================================
console.log('\n=== K: a/b endpoint alignment (x axis, independent of y) ===');
{
  const otherK = { id: 'oK', kind: 'linear', axis: 'aligned', level: 0, a: { x: 100, y: 20 }, b: { x: 150, y: 200 } };
  const meK = { id: 'meK', kind: 'linear', axis: 'aligned', level: 0, a: { x: 5, y: 5 }, b: { x: 60, y: 5 } };
  const env = makeEnv([otherK]);
  const farY = 500; // keep well away from any candidate y (20, 200) so only x is exercised

  const p1 = { x: 100 - (SNAP_CAPTURE_TOL - 1), y: farY };
  const r1 = type.snapHandle(meK, 'a', p1, env, null);
  assert('capture-1 snaps x to 100, y untouched', r1.p.x === 100 && r1.p.y === farY && r1.sticky.x != null && r1.sticky.y == null,
    `p=${JSON.stringify(r1.p)}`);

  const p2 = { x: 100 - (SNAP_CAPTURE_TOL + 1), y: farY };
  const r2 = type.snapHandle(meK, 'a', p2, env, null);
  assert('capture+1 does not snap x', r2.p.x === p2.x && r2.sticky.x == null, `p.x=${r2.p.x}`);

  const p3 = { x: 100 - (SNAP_RELEASE_TOL - 1), y: farY };
  const r3 = type.snapHandle(meK, 'a', p3, env, r1.sticky);
  assert('release-1 (from held snap) stays snapped', r3.p.x === 100 && r3.sticky.x != null, `p.x=${r3.p.x}`);

  const p4 = { x: 100 - (SNAP_RELEASE_TOL + 1), y: farY };
  const r4 = type.snapHandle(meK, 'a', p4, env, r3.sticky);
  assert('release+1 (from held snap) escapes', r4.p.x === p4.x && r4.sticky.x == null, `p.x=${r4.p.x}`);
}

console.log('\n=== K: a/b endpoint alignment (y axis, independent of x) ===');
{
  const otherK = { id: 'oK2', kind: 'linear', axis: 'aligned', level: 0, a: { x: 100, y: 20 }, b: { x: 150, y: 200 } };
  const meK = { id: 'meK2', kind: 'linear', axis: 'aligned', level: 0, a: { x: 5, y: 5 }, b: { x: 60, y: 5 } };
  const env = makeEnv([otherK]);
  const farX = 500; // keep well away from any candidate x (100, 150) so only y is exercised

  const p1 = { x: farX, y: 20 - (SNAP_CAPTURE_TOL - 1) };
  const r1 = type.snapHandle(meK, 'b', p1, env, null);
  assert('capture-1 snaps y to 20, x untouched', r1.p.y === 20 && r1.p.x === farX && r1.sticky.y != null && r1.sticky.x == null,
    `p=${JSON.stringify(r1.p)}`);

  const p2 = { x: farX, y: 20 - (SNAP_CAPTURE_TOL + 1) };
  const r2 = type.snapHandle(meK, 'b', p2, env, null);
  assert('capture+1 does not snap y', r2.p.y === p2.y && r2.sticky.y == null, `p.y=${r2.p.y}`);

  const p3 = { x: farX, y: 20 - (SNAP_RELEASE_TOL - 1) };
  const r3 = type.snapHandle(meK, 'b', p3, env, r1.sticky);
  assert('release-1 (from held snap) stays snapped', r3.p.y === 20 && r3.sticky.y != null, `p.y=${r3.p.y}`);

  const p4 = { x: farX, y: 20 - (SNAP_RELEASE_TOL + 1) };
  const r4 = type.snapHandle(meK, 'b', p4, env, r3.sticky);
  assert('release+1 (from held snap) escapes', r4.p.y === p4.y && r4.sticky.y == null, `p.y=${r4.p.y}`);
}

// ===================================================================
// L — slow-drift escape guard: 1px/frame outward for release+10 frames must
// eventually escape (proves hysteresis never pins the drag forever).
// ===================================================================
console.log(`\n=== L: slow drift escape (1px/frame x ${SNAP_RELEASE_TOL + 10} frames) ===`);
{
  const otherH = { id: 'oH2', kind: 'linear', axis: 'horizontal', level: 100, a: { x: 0, y: 200 }, b: { x: 80, y: 200 } };
  const meH = { id: 'meH2', kind: 'linear', axis: 'horizontal', level: 50, a: { x: 5, y: 50 }, b: { x: 75, y: 50 } };
  const env = makeEnv([otherH]);

  // Establish the initial snap exactly on the line.
  let r = type.snapHandle(meH, 'mid', { x: 40, y: 100 }, env, null);
  let sticky = r.sticky;
  console.log('frame | cursor dist from line | snapped p.y | escaped?');
  console.log(`${'init'.padStart(5)} | ${'0'.padStart(21)} | ${String(r.p.y).padStart(11)} | ${r.p.y !== 100}`);

  const frames = SNAP_RELEASE_TOL + 10;
  let escapedAtFrame = null;
  let reSnappedAfterEscape = false;
  for (let i = 1; i <= frames; i++) {
    const dist = i; // 1px further outward each frame
    const p = { x: 40, y: 100 - dist };
    r = type.snapHandle(meH, 'mid', p, env, sticky);
    sticky = r.sticky;
    const escaped = r.p.y !== 100;
    if (escaped && escapedAtFrame === null) escapedAtFrame = i;
    if (!escaped && escapedAtFrame !== null) reSnappedAfterEscape = true;
    console.log(`${String(i).padStart(5)} | ${String(dist).padStart(21)} | ${String(r.p.y).padStart(11)} | ${escaped}`);
  }

  assert('escapes within the simulated frames', escapedAtFrame !== null, `escaped at frame ${escapedAtFrame}`);
  assert('escapes at/after crossing release (not before)', escapedAtFrame !== null && escapedAtFrame >= SNAP_RELEASE_TOL,
    `escapedAtFrame=${escapedAtFrame}, release=${SNAP_RELEASE_TOL}`);
  assert('final frame is unsnapped', r.p.y !== 100, `final p.y=${r.p.y}`);
  assert('never re-snaps after escaping (no flicker)', !reSnappedAfterEscape);
}

// ===================================================================
// M — axis ownership: horizontal dims use sticky.y, vertical dims use
// sticky.x; the other axis's sticky cell stays null for the mid/label branch.
// ===================================================================
console.log('\n=== M: horizontal uses sticky.y, vertical uses sticky.x ===');
{
  const otherH = { id: 'oH3', kind: 'linear', axis: 'horizontal', level: 100, a: { x: 0, y: 200 }, b: { x: 80, y: 200 } };
  const meH = { id: 'meH3', kind: 'linear', axis: 'horizontal', level: 50, a: { x: 5, y: 50 }, b: { x: 75, y: 50 } };
  const envH = makeEnv([otherH]);
  const rH = type.snapHandle(meH, 'mid', { x: 40, y: 100 }, envH, null);
  assert('horizontal: sticky.y set, sticky.x null', rH.sticky.y != null && rH.sticky.x === null,
    `sticky=${JSON.stringify({ x: rH.sticky.x, y: rH.sticky.y && 'set' })}`);

  const otherV = { id: 'oV3', kind: 'linear', axis: 'vertical', level: 100, a: { x: 200, y: 0 }, b: { x: 200, y: 80 } };
  const meV = { id: 'meV3', kind: 'linear', axis: 'vertical', level: 50, a: { x: 50, y: 5 }, b: { x: 50, y: 75 } };
  const envV = makeEnv([otherV]);
  const rV = type.snapHandle(meV, 'mid', { x: 100, y: 40 }, envV, null);
  assert('vertical: sticky.x set, sticky.y null', rV.sticky.x != null && rV.sticky.y === null,
    `sticky=${JSON.stringify({ x: rV.sticky.x && 'set', y: rV.sticky.y })}`);
}

console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) process.exit(1);

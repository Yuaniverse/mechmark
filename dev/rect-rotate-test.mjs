// Geometry test for free rotation of rect marks (src/tools/rect.js).
// Run: node dev/rect-rotate-test.mjs
import assert from 'node:assert/strict';
const { type } = await import('../src/tools/rect.js');

const env = (sel = true, shift = false) => ({ px: (n) => n, isSelected: () => sel, shiftDown: shift });
const near = (a, b, msg, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
const mk = (x, y, w, h, angle) => ({ id: 1, kind: 'rect', style: {}, x, y, w, h, ...(angle ? { angle } : {}) });
const corner = (o, id) => type.handles(o, env()).find((h) => h.id === id);

// 1. Angle 0: corner resize gives exactly the old numbers.
{
  const o = mk(10, 20, 100, 50); const d = {};
  type.moveHandle(o, 'se', { x: 200, y: 90 }, env(), d);
  assert.deepEqual([o.x, o.y, o.w, o.h], [10, 20, 190, 70]);
  const o2 = mk(10, 20, 100, 50); const d2 = {};
  type.moveHandle(o2, 'nw', { x: 300, y: 300 }, env(), d2); // drag past the opposite corner = flip
  assert.deepEqual([o2.x, o2.y, o2.w, o2.h], [110, 70, 190, 230]);
  assert.equal(o.angle, undefined);
}

// 2. Rotation handle: straight up = 0, right of centre = 90°, Shift snaps 15°.
{
  const o = mk(0, 0, 100, 40); // centre (50,20)
  type.moveHandle(o, 'rotate', { x: 50, y: -100 }, env());
  assert.equal(o.angle, undefined);
  type.moveHandle(o, 'rotate', { x: 150, y: 20 }, env());
  near(o.angle, Math.PI / 2, '90deg');
  type.moveHandle(o, 'rotate', { x: 50 + 100 * Math.sin(0.4), y: 20 - 100 * Math.cos(0.4) }, env(false, true));
  near(o.angle, 30 * Math.PI / 180, 'shift snap'); // 0.4 rad ≈ 22.9° → 30°
  near(o.x + o.w / 2, 50, 'centre x kept'); near(o.y + o.h / 2, 20, 'centre y kept');
}

// 3. Rotated resize keeps the opposite corner fixed and the angle.
{
  const o = mk(0, 0, 100, 40, 0.5);
  const fixed = corner(o, 'nw'); const d = {};
  type.moveHandle(o, 'se', { x: 160, y: 140 }, env(), d);
  const nw = corner(o, 'nw'), se = corner(o, 'se');
  near(nw.x, fixed.x, 'nw.x fixed'); near(nw.y, fixed.y, 'nw.y fixed');
  near(se.x, 160, 'se follows x'); near(se.y, 140, 'se follows y');
  near(o.angle, 0.5, 'angle kept');
}

// 4. Hit test follows the turned shape; rotate handle only when selected.
{
  const o = mk(-50, -5, 100, 10, Math.PI / 2); // a tall thin box around (0,0)
  assert.equal(type.hitTest(o, { x: 0, y: 40 }, env())?.part, 'body');
  assert.equal(type.hitTest(o, { x: 40, y: 0 }, env()), null);
  const rh = type.handles(o, env()).find((h) => h.id === 'rotate');
  assert.deepEqual(type.hitTest(o, rh, env()), { part: 'handle', id: 'rotate' });
  assert.notEqual(type.hitTest(o, rh, env(false))?.id, 'rotate');
  const b = type.bounds(o);
  near(b.minX, -5, 'bounds minX'); near(b.maxY, 50, 'bounds maxY');
}

// 5. Image quarter-turn keeps a turned box's shape (centre mapped, angle kept),
//    and right-then-left restores the numbers.
{
  const W = 400, H = 300;
  // After the clockwise turn the image is H wide, so the counter-clockwise map
  // uses the NEW width (H) — same as rotate.js reading scene.imageSize again.
  const Rcw = (p) => ({ x: H - p.y, y: p.x }), Rccw = (p) => ({ x: p.y, y: H - p.x });
  const o = mk(30, 40, 120, 60, 0.3);
  const before = type.handles(o, env()).filter((h) => h.id !== 'rotate').map(Rcw);
  type.rotate90(o, Rcw, 1);
  const after = type.handles(o, env()).filter((h) => h.id !== 'rotate');
  const key = (p) => `${p.x.toFixed(6)},${p.y.toFixed(6)}`;
  assert.deepEqual(new Set(after.map(key)), new Set(before.map(key)));
  type.rotate90(o, Rccw, -1);
  assert.deepEqual([o.x, o.y, o.w, o.h, o.angle], [30, 40, 120, 60, 0.3]);
}

// 6. Snap: skipped for the rotation handle and for a turned box.
{
  assert.deepEqual(type.snapHandle(mk(0, 0, 10, 10), 'rotate', { x: 1, y: 2 }, env(), {}), { p: { x: 1, y: 2 } });
  assert.deepEqual(type.snapHandle(mk(0, 0, 10, 10, 0.2), 'se', { x: 1, y: 2 }, env(), {}), { p: { x: 1, y: 2 } });
}

// 7. Corner hover cursor turns with the box; thin boxes still get diagonals.
{
  const thin = mk(0, 0, 300, 10);
  assert.equal(type.handleCursor(thin, 'se'), 'nwse-resize');
  assert.equal(type.handleCursor(thin, 'ne'), 'nesw-resize');
  const turned = mk(0, 0, 100, 50, Math.PI / 4);
  assert.equal(type.handleCursor(turned, 'se'), 'ns-resize');
  assert.equal(type.handleCursor(turned, 'ne'), 'ew-resize');
  assert.equal(type.handleCursor(turned, 'rotate'), null);
}

console.log('rect-rotate-test: all passed');

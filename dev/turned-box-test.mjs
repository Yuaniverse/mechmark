// Turned ellipse / revision cloud geometry (set by the custom-angle image turn).
// Run: node dev/turned-box-test.mjs
import assert from 'node:assert/strict';
const { type: ell } = await import('../src/tools/ellipse.js');
const { type: cloud } = await import('../src/tools/revcloud.js');
const env = { px: (n) => n, isSelected: () => true, shiftDown: false };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);
const R = (t, c) => (p) => ({ x: c.x + (p.x - c.x) * Math.cos(t) - (p.y - c.y) * Math.sin(t), y: c.y + (p.x - c.x) * Math.sin(t) + (p.y - c.y) * Math.cos(t) });

// Unturned objects resize exactly as before.
{
  const o = { kind: 'ellipse', style: {}, cx: 50, cy: 40, rx: 30, ry: 10 };
  ell.moveHandle(o, 'se', { x: 120, y: 90 }, env, {});
  assert.deepEqual([o.cx, o.cy, o.rx, o.ry, o.angle], [70, 60, 50, 30, undefined]);
  const r = { kind: 'revcloud', style: {}, x: 10, y: 20, w: 100, h: 50, arc: 22 };
  cloud.moveHandle(r, 'nw', { x: 300, y: 300 }, env, {});
  assert.deepEqual([r.x, r.y, r.w, r.h].map((v) => +v.toFixed(6)).map(Math.abs), [110, 70, 190, 230]);
}
// Turned: opposite corner fixed, dragged corner follows, angle kept, hit test follows.
for (const [name, type, o] of [
  ['ellipse', ell, { kind: 'ellipse', style: {}, cx: 100, cy: 100, rx: 60, ry: 8 }],
  ['cloud', cloud, { kind: 'revcloud', style: {}, x: 40, y: 92, w: 120, h: 16, arc: 22 }],
]) {
  const t = Math.PI / 3, rot = R(t, { x: 100, y: 100 });
  type.rotateBy(o, rot, t);
  near(o.angle, t, name);
  const tip = rot({ x: 160, y: 100 });
  assert.ok(type.hitTest(o, tip, env), `${name}: hit at the turned tip`);
  assert.equal(type.hitTest(o, { x: 158, y: 100 }, env), null, `${name}: no hit at the old tip`);
  const b = type.bounds(o);
  assert.ok(b.maxY - b.minY > 100 && b.maxX - b.minX < 110, `${name}: bounds follow`);
  const h0 = type.handles(o).find((h) => h.id === 'nw');
  type.moveHandle(o, 'se', { x: 200, y: 260 }, env, {});
  const nw = type.handles(o).find((h) => h.id === 'nw'), se = type.handles(o).find((h) => h.id === 'se');
  near(nw.x, h0.x, name); near(nw.y, h0.y, name); near(se.x, 200, name); near(se.y, 260, name); near(o.angle, t, name);
  type.rotateBy(o, (p) => p, -t);
  assert.equal(o.angle, undefined, `${name}: back to 0 drops the field`);
}
// Circle: no angle needed.
{
  const o = { kind: 'ellipse', style: {}, cx: 0, cy: 0, rx: 5, ry: 5 };
  ell.rotateBy(o, (p) => p, 1);
  assert.equal(o.angle, undefined);
}
console.log('turned-box-test: all passed');

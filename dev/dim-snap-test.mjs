// Point snap onto existing dimensions (src/snap.js dimSnap, linear.js tool).
// Run: node dev/dim-snap-test.mjs
import assert from 'node:assert/strict';
const { dimSnap } = await import('../src/snap.js');
const linear = (await import('../src/tools/linear.js')).default;
const baseline = (await import('../src/tools/baseline.js')).default;

const types = { linear: linear.type, baseline: baseline.type };
const mkEnv = (objects, zoom = 1) => ({
  px: (n) => n / zoom, typeFor: (k) => types[k] || null, orthoLock: true,
  scene: { objects, byId: (id) => objects.find((o) => o.id === id) },
  inputs: [], beginTextInput(o) { this.inputs.push(o); },
  addObject(o) { objects.push({ ...o, id: objects.length + 1 }); },
});
// Horizontal dimension: points (100,200)/(300,220), line at y=120, tips overshoot to y=113.
const dim = () => ({ id: 1, kind: 'linear', style: {}, a: { x: 100, y: 200 }, b: { x: 300, y: 220 }, axis: 'horizontal', level: 120, text: '' });
const snapped = (env, x, y, opt) => dimSnap({ x, y }, env, opt);

{ // points beat lines; lines lock only across; far = untouched
  const env = mkEnv([dim()]);
  assert.deepEqual(snapped(env, 104, 203).p, { x: 100, y: 200 });      // measured point
  assert.deepEqual(snapped(env, 296, 117).p, { x: 300, y: 120 });      // arrow tip
  assert.deepEqual(snapped(env, 105, 160).p, { x: 100, y: 160 });      // extension line
  assert.deepEqual(snapped(env, 200, 125).p, { x: 200, y: 120 });      // dimension line
  assert.deepEqual(snapped(env, 108, 160), { p: { x: 108, y: 160 }, hit: null });
  assert.equal(snapped(env, 100, 400).hit, null);                      // same x but far away: no
}
{ // tolerance is screen px
  assert.equal(snapped(mkEnv([dim()], 4), 104, 160).hit, null);
  assert.ok(snapped(mkEnv([dim()], 0.5), 112, 160).hit);
}
{ // hysteresis: held until 12 px, then free; a stale key is ignored
  const env = mkEnv([dim()]);
  const held = snapped(env, 105, 160).hit.key;
  assert.deepEqual(snapped(env, 111, 160, { held }).p, { x: 100, y: 160 });
  assert.equal(snapped(env, 113, 160, { held }).hit, null);
  assert.equal(snapped(mkEnv([]), 101, 160, { held }).hit, null);
  // moving along a held line onto a real point switches to the point
  assert.equal(snapped(env, 101, 196, { held }).hit.kind, 'point');
}
{ // `from`: not the same point twice, not the line it starts on
  const env = mkEnv([dim()]);
  assert.equal(snapped(env, 103, 163, { from: { x: 100, y: 160 } }).hit, null);
  assert.notDeepEqual(snapped(env, 102, 200, { from: { x: 100, y: 200 } }).p, { x: 100, y: 200 });
  assert.deepEqual(snapped(env, 297, 121, { from: { x: 100, y: 120 } }).p, { x: 300, y: 120 });
}
{ // baseline edge and aligned dimension
  const env = mkEnv([{ id: 1, kind: 'baseline', style: {}, a: { x: 0, y: 0 }, b: { x: 0, y: 100 } }]);
  assert.deepEqual(snapped(env, 5, 50).p, { x: 0, y: 50 });
  const al = { id: 1, kind: 'linear', style: {}, a: { x: 0, y: 0 }, b: { x: 100, y: 100 }, axis: 'aligned', alignedAngle: Math.PI / 4, level: 0, text: '' };
  const r = snapped(mkEnv([al]), 52, 48).p;
  assert.ok(Math.abs(r.x - 50) < 1e-9 && Math.abs(r.y - 50) < 1e-9);
}
{ // whole tool: both picked points snap; the dimension-line position does not
  const objs = [dim()], env = mkEnv(objs), t = linear.tool;
  t.mode = 'single'; t.reset();
  t.onPointerMove({ x: 103, y: 203 }, env, {});
  t.onPointerDown({ x: 103, y: 203 }, env, {});
  t.onPointerMove({ x: 304, y: 170 }, env, {});
  t.onPointerDown({ x: 304, y: 170 }, env, {});
  t.onPointerMove({ x: 200, y: 123 }, env, {});
  t.onPointerDown({ x: 200, y: 123 }, env, {});
  env.inputs[0].onCommit('5');
  const o = objs[1];
  assert.deepEqual([o.a, o.b, o.level], [{ x: 100, y: 200 }, { x: 300, y: 170 }, 123]);
}
{ // Alt = off
  const objs = [dim()], env = mkEnv(objs), t = linear.tool; t.reset();
  for (const [x, y] of [[103, 203], [304, 170], [200, 60]]) { t.onPointerMove({ x, y }, env, { altKey: true }); t.onPointerDown({ x, y }, env, { altKey: true }); }
  env.inputs[0].onCommit('');
  assert.deepEqual([objs[1].a, objs[1].b], [{ x: 103, y: 203 }, { x: 304, y: 170 }]);
}
console.log('dim-snap: all passed');

import assert from 'node:assert/strict';
import linear, { resolveLinearEnds } from '../../src/tools/linear.js';
import baseline from '../../src/tools/baseline.js';
import { dimStackStep } from '../../src/draw.js';
import { current as currentStyle } from '../../src/style.js';

const EPS = 1e-8;
const near = (a, b, message) => assert.ok(Math.abs(a - b) < EPS, `${message}: ${a} != ${b}`);
const normal = (angle) => ({ x: -Math.sin(angle), y: Math.cos(angle) });
const dot = (a, b) => a.x * b.x + a.y * b.y;

function immediateInputEnv(objects, orthoLock = false) {
  return {
    orthoLock,
    px: (n) => n,
    addObject: (o) => objects.push(o),
    beginTextInput: (opts) => opts.onCommit('10'),
  };
}

console.log('aligned linear: endpoint drag keeps the frozen dimension line');
{
  const angle = Math.atan2(1, 2);
  const n = normal(angle);
  const o = {
    kind: 'linear', axis: 'aligned', alignedAngle: angle, level: 30,
    a: { x: 10, y: 20 }, b: { x: 110, y: 70 },
    style: { textSize: 15 }, text: '', extOver: null,
  };
  // Move a to a genuinely different point that is not collinear with the
  // original a->b direction.  Re-deriving the angle from the edited points
  // would rotate the dimension line, which is the original regression.
  linear.type.moveHandle(o, 'a', { x: -25, y: 95 });
  const { A, B } = resolveLinearEnds(o);
  near(o.alignedAngle, angle, 'creation angle changed');
  near(o.level, 30, 'dimension line level changed');
  near(dot(A, n), 30, 'A left the frozen line');
  near(dot(B, n), 30, 'B left the frozen line');
  near((B.y - A.y) * Math.cos(angle) - (B.x - A.x) * Math.sin(angle), 0, 'dimension line rotated');
}

console.log('aligned linear: chain segments inherit the first angle and line');
{
  const objects = [];
  const env = immediateInputEnv(objects);
  linear.tool.reset();
  linear.tool.mode = 'chain';
  linear.tool.onPointerDown({ x: 0, y: 0 }, env);
  linear.tool.onPointerDown({ x: 100, y: 50 }, env);
  linear.tool.onPointerMove({ x: 90, y: 85 }, env);
  linear.tool.onPointerDown({ x: 90, y: 85 }, env);
  linear.tool.onPointerDown({ x: 180, y: 20 }, env);
  linear.tool.onPointerDown({ x: 245, y: 115 }, env);
  linear.tool.reset();
  linear.tool.mode = 'single';

  assert.equal(objects.length, 3);
  assert.equal(objects[0].axis, 'aligned');
  const n = normal(objects[0].alignedAngle);
  for (const [i, o] of objects.entries()) {
    near(o.alignedAngle, objects[0].alignedAngle, `segment ${i + 1} angle differs`);
    near(o.level, objects[0].level, `segment ${i + 1} line differs`);
    const { A, B } = resolveLinearEnds(o);
    near(dot(A, n), objects[0].level, `segment ${i + 1} A is off the shared line`);
    near(dot(B, n), objects[0].level, `segment ${i + 1} B is off the shared line`);
  }
}

console.log('orthogonal linear: endpoint drags keep axis and absolute level');
{
  const cases = [
    {
      axis: 'horizontal', level: 42,
      a: { x: 10, y: 5 }, b: { x: 90, y: 25 },
      id: 'a', dragged: { x: -30, y: 110 },
      verify: ({ A, B }, o) => {
        near(A.y, 42, 'horizontal A left its level');
        near(B.y, 42, 'horizontal B left its level');
        near(B.y - A.y, 0, 'horizontal dimension line rotated');
        assert.equal(o.axis, 'horizontal');
      },
    },
    {
      axis: 'vertical', level: 64,
      a: { x: 8, y: 12 }, b: { x: 30, y: 100 },
      id: 'b', dragged: { x: 140, y: 155 },
      verify: ({ A, B }, o) => {
        near(A.x, 64, 'vertical A left its level');
        near(B.x, 64, 'vertical B left its level');
        near(B.x - A.x, 0, 'vertical dimension line rotated');
        assert.equal(o.axis, 'vertical');
      },
    },
  ];

  for (const c of cases) {
    const o = {
      axis: c.axis, level: c.level, a: { ...c.a }, b: { ...c.b },
      style: { textSize: 15 }, text: '', extOver: null,
    };
    linear.type.moveHandle(o, c.id, c.dragged);
    near(o.level, c.level, `${c.axis} level changed during endpoint drag`);
    c.verify(resolveLinearEnds(o), o);
  }
}

console.log('aligned linear: legacy render is stable and first edit upgrades losslessly');
{
  const o = {
    axis: 'aligned', level: 18, a: { x: 20, y: 10 }, b: { x: 80, y: 55 },
    style: { textSize: 15 }, text: '', extOver: null,
  };
  const before = resolveLinearEnds(o);
  assert.equal(o.alignedAngle, undefined, 'render mutated legacy data');
  linear.type.moveHandle(o, 'a', { ...o.a });
  const after = resolveLinearEnds(o);
  assert.ok(Number.isFinite(o.alignedAngle), 'legacy object was not upgraded on edit');
  near(after.A.x, before.A.x, 'legacy A.x moved during upgrade');
  near(after.A.y, before.A.y, 'legacy A.y moved during upgrade');
  near(after.B.x, before.B.x, 'legacy B.x moved during upgrade');
  near(after.B.y, before.B.y, 'legacy B.y moved during upgrade');

  const translatedBefore = resolveLinearEnds(o);
  linear.type.translate(o, 13, -7);
  const translatedAfter = resolveLinearEnds(o);
  near(translatedAfter.A.x, translatedBefore.A.x + 13, 'translated A.x');
  near(translatedAfter.A.y, translatedBefore.A.y - 7, 'translated A.y');
  near(translatedAfter.B.x, translatedBefore.B.x + 13, 'translated B.x');
  near(translatedAfter.B.y, translatedBefore.B.y - 7, 'translated B.y');
}

console.log('baseline: aligned segment uses the frozen absolute-level schema');
{
  const objects = [];
  const env = immediateInputEnv(objects);
  const d1 = { x: 10, y: 10 };
  const d2 = { x: 110, y: 60 };
  baseline.tool.reset();
  baseline.tool.onPointerDown(d1, env);
  baseline.tool.onPointerDown(d2, env);
  baseline.tool.onPointerDown({ x: 60, y: 100 }, env);
  baseline.tool.reset();

  assert.equal(objects.length, 2);
  const seg = objects[1];
  assert.equal(seg.kind, 'linear');
  assert.equal(seg.axis, 'aligned');
  assert.ok(Number.isFinite(seg.alignedAngle));
  const n = normal(seg.alignedAngle);
  const { A, B } = resolveLinearEnds(seg);
  near(dot(A, n), seg.level, 'baseline A uses relative level');
  near(dot(B, n), seg.level, 'baseline B uses relative level');

  // The first stacked line must meet the baseline exactly one stack step past
  // d2.  This independently checks levelForLayer's placement rather than only
  // feeding its output back through the same absolute-level resolver.
  const edge = { x: d2.x - d1.x, y: d2.y - d1.y };
  const edgeLength = Math.hypot(edge.x, edge.y);
  const e = { x: edge.x / edgeLength, y: edge.y / edgeLength };
  const aFromD1 = { x: A.x - d1.x, y: A.y - d1.y };
  near(dot(aFromD1, e), edgeLength + dimStackStep(currentStyle.textSize), 'baseline first-layer arclength');
  near(aFromD1.x * -e.y + aFromD1.y * e.x, 0, 'baseline first-layer A left the baseline');
}

console.log('PASS: aligned linear regression harness');

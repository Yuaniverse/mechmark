import assert from 'node:assert/strict';

import { Scene } from '../../src/scene.js';
import { api as balloonApi } from '../../src/tools/balloon.js';
import { type as radiusType } from '../../src/tools/radius.js';
import { type as diameterType } from '../../src/tools/diameter.js';
import { type as angleType } from '../../src/tools/angle.js';
import { type as linearType } from '../../src/tools/linear.js';
import leaderMod from '../../src/tools/leader.js';
import balloonMod from '../../src/tools/balloon.js';
import highlighterMod from '../../src/tools/highlighter.js';
import * as style from '../../src/style.js';
import { descriptorForKind, register, typeFor } from '../../src/registry.js';

const STYLE = Object.freeze({
  lineWidth: 1.4,
  textSize: 15,
  color: '#E5342B',
  lineStyle: 'solid',
  dimArrowEnds: 'both',
});

// Deterministic font metrics keep this test independent from the host's fonts.
// The production export path supplies a real CanvasRenderingContext2D instead.
const measureCtx = {
  font: '',
  measureText(text) { return { width: Array.from(String(text)).length * 10 }; },
};
const boundsEnv = { ctx: measureCtx, px: (n) => n };

const results = [];

async function runCase(id, label, test) {
  try {
    await test();
    results.push({ id, ok: true });
    console.log(`PASS ${id} ${label}`);
  } catch (error) {
    results.push({ id, ok: false });
    console.error(`FAIL ${id} ${label}`);
    console.error(`     ${error?.stack || error}`);
  }
}

function assertCovers(bounds, expected, message) {
  assert.ok(bounds, `${message}: bounds must exist`);
  const epsilon = 1e-6;
  assert.ok(bounds.minX <= expected.minX + epsilon, `${message}: minX ${bounds.minX} does not cover ${expected.minX}`);
  assert.ok(bounds.minY <= expected.minY + epsilon, `${message}: minY ${bounds.minY} does not cover ${expected.minY}`);
  assert.ok(bounds.maxX >= expected.maxX - epsilon, `${message}: maxX ${bounds.maxX} does not cover ${expected.maxX}`);
  assert.ok(bounds.maxY >= expected.maxY - epsilon, `${message}: maxY ${bounds.maxY} does not cover ${expected.maxY}`);
}

await runCase('BUG-001', 'dimension export bounds include labels, arcs, and extended lines', () => {
  const circlePoints = {
    p1: { x: 10, y: 0 },
    p2: { x: 0, y: 10 },
    p3: { x: -10, y: 0 },
  };

  const radius = {
    kind: 'radius', style: { ...STYLE }, ...circlePoints,
    angle: 0, text: 'R10', labelPos: { x: 100, y: 0 },
  };
  // 3 chars * 10px, plus drawLabel's 4px horizontal padding on each side.
  assertCovers(radiusType.bounds(radius, boundsEnv), {
    minX: 81, minY: -11.375, maxX: 119, maxY: 11.375,
  }, 'radius dragged label');

  const diameter = {
    kind: 'diameter', style: { ...STYLE }, ...circlePoints,
    angle: 0, text: 'D20', labelPos: { x: -100, y: 0 },
  };
  assertCovers(diameterType.bounds(diameter, boundsEnv), {
    minX: -119, minY: -11.375, maxX: -81, maxY: 11.375,
  }, 'diameter dragged label');

  // Rays at 45 and 135 degrees. The old endpoint-only AABB stopped at
  // y=70.71 even though the directed arc crosses the cardinal top at y=100.
  const angle = {
    kind: 'angle', style: { ...STYLE },
    p1: { x: 0, y: 0 }, p2: { x: 1, y: 1 },
    p3: { x: 0, y: 0 }, p4: { x: -1, y: 1 },
    sA: 1, sB: 1, radius: 100, text: '90.0°',
  };
  const angleBounds = angleType.bounds(angle, boundsEnv);
  assert.ok(angleBounds.maxY >= 124, `angle arc/label top is clipped at ${angleBounds.maxY}`);

  const degrade2 = {
    kind: 'linear', style: { ...STYLE },
    a: { x: 0, y: 30 }, b: { x: 10, y: 30 },
    axis: 'horizontal', level: 0, text: '123456',
    extOver: null, labelT: null,
  };
  const autoBounds = linearType.bounds(degrade2, boundsEnv);
  assert.ok(autoBounds.maxX >= 100, `linear degrade-2 tail/label is clipped at ${autoBounds.maxX}`);

  const manual = {
    kind: 'linear', style: { ...STYLE },
    a: { x: 0, y: 30 }, b: { x: 20, y: 30 },
    axis: 'horizontal', level: 0, text: 'MANUAL',
    extOver: null, labelT: -80,
  };
  const manualBounds = linearType.bounds(manual, boundsEnv);
  assert.ok(manualBounds.minX <= -114, `linear dragged label is clipped at ${manualBounds.minX}`);
});

await runCase('SUPPORT-BALLOON-RESET-API', 'new-document numbering reset API clears session state', () => {
  assert.equal(typeof balloonApi.reset, 'function', 'balloon.api.reset must be exposed');
  balloonApi.reset();
  const oldScene = {
    objects: [
      { kind: 'balloon', text: '1' },
      { kind: 'balloon', text: '2' },
    ],
  };
  balloonApi.noteCommitted(1);
  balloonApi.noteCommitted(2);
  balloonApi.noteDeleted([2]);
  assert.equal(balloonApi.next(oldScene), 3, 'test precondition: old document state should be non-fresh');

  balloonApi.reset();
  assert.equal(balloonApi.next({ objects: [] }), 1, 'fresh document must restart at balloon 1');
});

await runCase('SUPPORT-WIDTH-BUCKETS', 'descriptor width buckets preserve the editable object format', () => {
  assert.equal(leaderMod.widthStyleKey, 'leaderLineWidth');
  assert.equal(balloonMod.widthStyleKey, 'balloonLineWidth');
  assert.equal(highlighterMod.widthStyleKey, 'hlWidth');
  assert.deepEqual(style.RANGE.leaderLineWidth, style.RANGE.lineWidth);
  assert.deepEqual(style.RANGE.balloonLineWidth, style.RANGE.lineWidth);

  const firstType = {};
  const secondType = {};
  const firstDescriptor = { id: 'qa-width-kind', type: firstType, kinds: ['qa-width-alias'] };
  const secondDescriptor = { id: 'qa-width-kind', type: secondType, kinds: ['qa-width-alias'] };
  register(firstDescriptor);
  register(secondDescriptor);
  assert.equal(typeFor('qa-width-kind'), secondType, 'type id lookup must keep last-write semantics');
  assert.equal(typeFor('qa-width-alias'), secondType, 'type alias lookup must keep last-write semantics');
  assert.equal(descriptorForKind('qa-width-kind'), secondDescriptor, 'descriptor id lookup must match type ownership');
  assert.equal(descriptorForKind('qa-width-alias'), secondDescriptor, 'descriptor alias lookup must match type ownership');

  const original = { ...style.current };
  try {
    style.set('lineWidth', 3);
    style.set('leaderLineWidth', 4);
    style.set('balloonLineWidth', 5);
    style.set('dimLineWidth', 1.5);
    style.set('hlWidth', 12);
    style.set('textSize', 22);
    style.set('color', '#2563EB');

    const widths = ['lineWidth', 'leaderLineWidth', 'balloonLineWidth', 'dimLineWidth', 'hlWidth'];
    assert.deepEqual(widths.map((key) => style.snapshotForWidth(key).lineWidth), [3, 4, 5, 1.5, 12]);
    for (const key of widths) {
      const snapshot = style.snapshotForWidth(key);
      assert.equal(snapshot.textSize, 22, `${key} must keep shared text size`);
      assert.equal(snapshot.color, '#2563EB', `${key} must keep shared colour`);
      assert.equal(Object.hasOwn(snapshot, 'widthStyleKey'), false, 'editable objects must store only style.lineWidth');
    }
    assert.equal(style.snapshot(false).lineWidth, 3, 'legacy markup snapshot must stay compatible');
    assert.equal(style.snapshot(true).lineWidth, 1.5, 'legacy dimension snapshot must stay compatible');
  } finally {
    for (const [key, value] of Object.entries(original)) style.set(key, value);
  }
});

await runCase('BUG-004', 'Scene.commit immediately publishes cleared Redo state', () => {
  const scene = new Scene();
  scene.add({ kind: 'probe', value: 1 });
  scene.commit();
  scene.add({ kind: 'probe', value: 2 });
  scene.undo();
  assert.equal(scene.canRedo, true, 'test precondition: undo must make Redo available');

  const events = [];
  scene.onChange((current) => events.push({ canUndo: current.canUndo, canRedo: current.canRedo }));
  scene.commit();

  assert.equal(scene.canRedo, false, 'a new history branch must clear Redo');
  assert.deepEqual(events.at(-1), { canUndo: true, canRedo: false }, 'history listeners must observe the new state during commit');
});

const failed = results.filter((result) => !result.ok);
console.log(`NODE SUMMARY ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;

// Run: node dev/balloon-harness/test-balloon.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scene } from '../../src/scene.js';
import { api, type } from '../../src/tools/balloon.js';

const balloon = (text, mode) => ({ kind: 'balloon', text, ...(mode ? { numberingMode: mode } : {}) });
function place(scene, mode, text = api.next(scene, mode)) {
  scene.commit();
  const obj = balloon(text, mode);
  obj.text = api.normalizeText(obj, text);
  scene.add(obj);
  api.noteCommitted(scene, obj);
  return obj;
}
function remove(scene, objects, close = false) {
  scene.commit();
  scene.remove(objects.map((o) => o.id));
  if (close) api.renumberAfterDelete(scene, objects);
  else api.noteDeleted(scene, objects);
}
const labels = (scene, mode) => scene.objects.filter((o) => api.modeFor(o) === mode).map((o) => o.text);

test('letters cross Z and AZ using Excel ordering', () => {
  const scene = new Scene();
  for (let i = 0; i < 28; i++) place(scene, 'alpha');
  assert.deepEqual(labels(scene, 'alpha').slice(-4), ['Y', 'Z', 'AA', 'AB']);
  place(scene, 'alpha', 'az');
  assert.equal(api.next(scene, 'alpha'), 'BA');
  place(scene, 'alpha', 'zz');
  assert.equal(api.next(scene, 'alpha'), 'AAA');
});

test('numeric and alpha sequences continue independently, including a typed start', () => {
  const scene = new Scene();
  place(scene, 'number'); place(scene, 'number');
  place(scene, 'alpha'); place(scene, 'alpha');
  assert.equal(api.next(scene, 'number'), '3');
  assert.equal(api.next(scene, 'alpha'), 'C');
  const obj = place(scene, 'alpha', ' k ');
  assert.equal(obj.text, 'K');
  assert.equal(api.next(scene, 'alpha'), 'L');
  assert.equal(api.next(scene, 'number'), '3');
});

test('keep-gap delete refills only its own mode; undo/redo restores freed state', () => {
  const scene = new Scene();
  place(scene, 'alpha'); const b = place(scene, 'alpha'); place(scene, 'alpha');
  place(scene, 'number');
  remove(scene, [b]);
  assert.deepEqual(labels(scene, 'alpha'), ['A', 'C']);
  assert.equal(api.next(scene, 'alpha'), 'B');
  assert.equal(api.next(scene, 'number'), '2');
  scene.undo();
  assert.equal(api.next(scene, 'alpha'), 'D');
  scene.redo();
  assert.equal(api.next(scene, 'alpha'), 'B');
  place(scene, 'alpha');
  assert.equal(api.next(scene, 'alpha'), 'D');
});

test('Shift+Delete closes mixed gaps in one undo step, preserving other labels', () => {
  const scene = new Scene();
  place(scene, 'alpha'); const b = place(scene, 'alpha'); place(scene, 'alpha');
  place(scene, 'number'); const two = place(scene, 'number'); place(scene, 'number');
  const custom = place(scene, 'alpha', 'P-01');
  const before = JSON.stringify(scene.objects), state = JSON.stringify(scene.balloonNumbering);
  remove(scene, [b, two], true);
  assert.deepEqual(labels(scene, 'alpha'), ['A', 'B', 'P-01']);
  assert.deepEqual(labels(scene, 'number'), ['1', '2']);
  assert.equal(custom.text, 'P-01');
  assert.equal(api.next(scene, 'alpha'), 'C');
  assert.equal(api.next(scene, 'number'), '3');
  scene.undo();
  assert.equal(JSON.stringify(scene.objects), before);
  assert.equal(JSON.stringify(scene.balloonNumbering), state);
  scene.redo();
  assert.equal(api.next(scene, 'alpha'), 'C');
});

test('previously freed holes move with a later gap-closing delete', () => {
  const scene = new Scene();
  const objects = Array.from({ length: 5 }, () => place(scene, 'alpha'));
  remove(scene, [objects[3]]);
  remove(scene, [objects[1]], true);
  assert.deepEqual(labels(scene, 'alpha'), ['A', 'B', 'D']);
  assert.equal(api.next(scene, 'alpha'), 'C');
});

test('duplicate deletions close each actual gap only once', () => {
  const scene = new Scene();
  place(scene, 'alpha'); const b1 = place(scene, 'alpha');
  const b2 = place(scene, 'alpha', 'B'); const c = place(scene, 'alpha');
  assert.equal(api.hasDuplicate(scene, b2), true);
  remove(scene, [b1], true);
  assert.equal(c.text, 'C');
  scene.undo();
  remove(scene, scene.objects.filter((o) => o.text === 'B'), true);
  assert.deepEqual(labels(scene, 'alpha'), ['A', 'B']);
});

test('manual edit, undo and redo restore the exact continuation', () => {
  const scene = new Scene();
  const a = place(scene, 'alpha'); place(scene, 'alpha');
  scene.commit(); type.editText(a).set('k'); api.noteCommitted(scene, a);
  assert.equal(a.text, 'K');
  assert.equal(api.next(scene, 'alpha'), 'L');
  scene.undo(); assert.equal(api.next(scene, 'alpha'), 'C');
  scene.redo(); assert.equal(api.next(scene, 'alpha'), 'L');
});

test('legacy letter codes remain free text; only explicitly tagged letters count', () => {
  const scene = new Scene();
  scene.setObjects([balloon('2'), balloon('A'), balloon('CODE'), balloon('P-01'), balloon('B', 'alpha')]);
  assert.equal(api.next(scene, 'number'), '3');
  assert.equal(api.next(scene, 'alpha'), 'C');
  assert.equal(api.sequenceFor(scene.objects[1]), null);
  assert.equal(api.sequenceFor(scene.objects[2]), null);
  assert.equal(api.sequenceFor(scene.objects[3]), null);
});

test('scene replacement preserves saved sequence state and isolates documents', () => {
  const one = new Scene();
  const a = place(one, 'alpha'); place(one, 'alpha'); remove(one, [a]);
  const restored = new Scene();
  restored.setObjects(JSON.parse(JSON.stringify(one.objects)), one.balloonNumbering);
  assert.equal(api.next(restored, 'alpha'), 'A');
  place(restored, 'alpha');
  assert.equal(api.next(one, 'alpha'), 'A');
  restored.reset();
  assert.equal(api.next(restored, 'alpha'), 'A');
  assert.equal(api.next(restored, 'number'), '1');
});

test('preview reads do not mutate scene or history', () => {
  const scene = new Scene();
  const before = JSON.stringify(scene._snapshot());
  api.next(scene, 'number'); api.next(scene, 'alpha');
  assert.equal(JSON.stringify(scene._snapshot()), before);
  assert.equal(scene.canUndo, false);
});

test('legacy text reserves its spelling without becoming an auto-numbering start', () => {
  const scene = new Scene();
  scene.add(balloon('CODE'));
  assert.equal(api.next(scene, 'alpha'), 'A');
  scene.add(balloon('A'));
  assert.equal(api.next(scene, 'alpha'), 'B');
  const obj = place(scene, 'alpha', 'a');
  assert.equal(api.hasDuplicate(scene, obj), true);
  assert.equal(api.sequenceFor(scene.objects[0]), null);
});

test('untrusted optional state ignores invalid gaps and preserves valid ones', () => {
  const scene = new Scene();
  scene.setObjects([balloon('A', 'alpha'), balloon('C', 'alpha')], {
    alpha: { lastPlaced: -2, freed: ['bad', null, -1, 2] },
  });
  assert.equal(api.next(scene, 'alpha'), 'B');
  place(scene, 'alpha');
  assert.equal(api.next(scene, 'alpha'), 'D');
});

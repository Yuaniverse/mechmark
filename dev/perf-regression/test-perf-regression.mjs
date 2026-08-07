import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { Scene } from '../../src/scene.js';
import { tool as selectTool } from '../../src/tools/select.js';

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

function makeSelectEnv(object) {
  let hit = null;
  const ids = new Set();
  const type = {
    bounds: () => ({ minX: 0, minY: 0, maxX: 10, maxY: 10 }),
    moveHandle: (obj, id, p) => { obj.lastHandle = { id, p }; },
    translate: (obj, dx, dy) => { obj.x += dx; obj.y += dy; },
  };
  const scene = {
    objects: [object],
    commits: 0,
    commit() { this.commits++; },
    byId(id) { return id === object.id ? object : undefined; },
  };
  return {
    scene,
    typeFor: () => type,
    hitTest: () => hit,
    setHit(value) { hit = value; },
    selection: {
      ids,
      list: () => [...ids],
      has: (id) => ids.has(id),
      set(values) { ids.clear(); for (const id of values) ids.add(id); },
      add: (id) => ids.add(id),
      clear: () => ids.clear(),
    },
  };
}

await runCase('POINTERMOVE-CONTRACT', 'select redraws only while visible drag state changes', () => {
  const object = { id: 'probe', kind: 'probe', x: 0, y: 0 };
  const env = makeSelectEnv(object);
  selectTool.reset();
  assert.equal(selectTool.onPointerMove({ x: 1, y: 1 }, env, {}), false, 'idle select move must opt out of redraw');

  env.setHit(null);
  selectTool.onPointerDown({ x: 0, y: 0 }, env, { shiftKey: false });
  assert.equal(selectTool.onPointerMove({ x: 5, y: 6 }, env, {}), true, 'marquee move must redraw');
  selectTool.onPointerUp({ x: 5, y: 6 }, env);

  env.setHit({ obj: object, part: 'body' });
  selectTool.onPointerDown({ x: 0, y: 0 }, env, { shiftKey: false, altKey: false });
  assert.equal(selectTool.onPointerMove({ x: 4, y: 3 }, env, { altKey: true }), true, 'selection drag must redraw');
  assert.deepEqual({ x: object.x, y: object.y }, { x: 4, y: 3 }, 'selection drag must still translate');
  selectTool.onPointerUp({ x: 4, y: 3 }, env);

  env.selection.set([object.id]);
  env.setHit({ obj: object, part: 'handle', id: 'end' });
  selectTool.onPointerDown({ x: 4, y: 3 }, env, { shiftKey: false, altKey: false });
  assert.equal(selectTool.onPointerMove({ x: 8, y: 9 }, env, { altKey: true }), true, 'handle drag must redraw');
  assert.deepEqual(object.lastHandle, { id: 'end', p: { x: 8, y: 9 } }, 'handle drag must still reach type handler');
  selectTool.onPointerUp({ x: 8, y: 9 }, env);
});

await runCase('SCENE-ID-INDEX', 'Scene id index stays synchronized across every list replacement path', () => {
  const scene = new Scene();
  const first = scene.add({ id: 'first', kind: 'probe', value: 1 });
  assert.equal(scene.byId('first'), first, 'add must index the original object');

  scene.commit();
  scene.add({ id: 'second', kind: 'probe', value: 2 });
  scene.undo();
  assert.equal(scene.byId('second'), undefined, 'undo restore must discard stale ids');
  assert.equal(scene.byId('first'), scene.objects[0], 'undo restore must index restored object instances');
  scene.redo();
  assert.equal(scene.byId('second'), scene.objects[1], 'redo restore must index restored object instances');

  scene.remove('first');
  assert.equal(scene.byId('first'), undefined, 'remove must discard ids');
  const replacement = [{ id: 'loaded', kind: 'probe' }];
  scene.setObjects(replacement);
  assert.equal(scene.byId('loaded'), replacement[0], 'setObjects must rebuild the index');

  const duplicateA = { id: 'duplicate', kind: 'probe', value: 'first' };
  const duplicateB = { id: 'duplicate', kind: 'probe', value: 'second' };
  scene.setObjects([duplicateA, duplicateB]);
  assert.equal(scene.byId('duplicate'), duplicateA, 'malformed duplicate ids must retain historical first-match behaviour');

  scene.reset();
  assert.equal(scene.byId('loaded'), undefined, 'reset must clear old ids');
  assert.equal(scene.byId('duplicate'), undefined, 'reset must clear the rebuilt index');
});

await runCase('APP-DISPATCH-RESIZE', 'App honors pointer result and skips identical canvas resize', async () => {
  const listeners = new Map();
  let width = 200;
  let height = 100;
  let widthWrites = 0;
  let heightWrites = 0;
  let rectWidth = 200;
  let rectHeight = 100;
  const canvas = {
    get width() { return width; },
    set width(value) { widthWrites++; width = value; },
    get height() { return height; },
    set height(value) { heightWrites++; height = value; },
    clientWidth: 200,
    clientHeight: 100,
    getContext: () => ({}),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: rectWidth, height: rectHeight }),
    addEventListener: (name, fn) => listeners.set(name, fn),
    setPointerCapture() {},
  };
  globalThis.window = {
    devicePixelRatio: 1,
    addEventListener() {},
  };
  globalThis.ResizeObserver = class { observe() {} };
  globalThis.requestAnimationFrame = () => 1;

  const { App } = await import('../../src/app.js');
  const app = new App(canvas, new Scene(), {});
  assert.deepEqual({ widthWrites, heightWrites }, { widthWrites: 0, heightWrites: 0 }, 'constructor resize must be a no-op when backing size and DPR match');

  let renders = 0;
  app.requestRender = () => { renders++; };
  const pointermove = listeners.get('pointermove');
  const event = { clientX: 10, clientY: 20, shiftKey: false };

  app.tool = { onPointerMove: () => false };
  pointermove(event);
  assert.equal(renders, 0, 'explicit false must suppress redraw');
  app.tool = { onPointerMove: () => false, drawCursor() {} };
  pointermove(event);
  assert.equal(renders, 1, 'cursor overlays must redraw even when the handler returns false');
  app.tool = { onPointerMove: () => undefined };
  pointermove(event);
  assert.equal(renders, 2, 'legacy undefined must continue to redraw');
  app.tool = { onPointerMove: () => true };
  pointermove(event);
  assert.equal(renders, 3, 'explicit true must redraw');

  app._resize();
  assert.deepEqual({ widthWrites, heightWrites, renders }, { widthWrites: 0, heightWrites: 0, renders: 3 }, 'identical resize must not reset canvas or redraw');
  rectWidth = 240;
  rectHeight = 120;
  app._resize();
  assert.deepEqual({ width, height, widthWrites, heightWrites, renders }, { width: 240, height: 120, widthWrites: 1, heightWrites: 1, renders: 4 }, 'real CSS resize must update backing canvas and redraw');
  window.devicePixelRatio = 2;
  app._resize();
  assert.deepEqual({ width, height, widthWrites, heightWrites, renders }, { width: 480, height: 240, widthWrites: 2, heightWrites: 2, renders: 5 }, 'DPR change must update backing canvas and redraw');
});

// A non-gating same-process comparison makes the algorithmic gain visible
// without turning noisy wall-clock timing into a correctness assertion.
const benchObjects = Array.from({ length: 10000 }, (_, i) => ({ id: `bench-${i}`, kind: 'probe' }));
const benchScene = new Scene();
benchScene.setObjects(benchObjects);
const lookupIds = Array.from({ length: 1000 }, (_, i) => `bench-${(i * 7919) % benchObjects.length}`);
const measure = (lookup) => {
  const samples = [];
  for (let sample = 0; sample < 7; sample++) {
    const start = performance.now();
    for (let repeat = 0; repeat < 10; repeat++) for (const id of lookupIds) lookup(id);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
};
const linearMs = measure((id) => benchObjects.find((object) => object.id === id));
const indexedMs = measure((id) => benchScene.byId(id));
console.log(`PERF byId 10000 objects x 10000 lookups: linear=${linearMs.toFixed(3)}ms indexed=${indexedMs.toFixed(3)}ms speedup=${(linearMs / indexedMs).toFixed(1)}x`);

const failed = results.filter((result) => !result.ok);
console.log(`PERF REGRESSION SUMMARY ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;

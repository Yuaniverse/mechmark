import assert from 'node:assert/strict';
import { initRecent } from '../../src/recent.js';
import { loadOpenFilePayload } from '../../src/open-file.js';
import { OpenFileQueue } from '../../electron/open-file.js';

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function mockScene(label = 'A') {
  const listeners = [];
  return {
    baseImage: { label, width: 1, height: 1 },
    imageSize: { w: 1, h: 1 },
    objects: [],
    onChange(fn) { listeners.push(fn); },
    emit() { for (const fn of listeners) fn(this); },
  };
}

const gate = deferred();
const saves = [];
globalThis.window = {
  mechmarkHost: {
    recent: {
      async save(payload) {
        saves.push(payload.name);
        await gate.promise;
        return { ok: true, entry: { id: 'saved-A' } };
      },
    },
  },
};

const scene = mockScene();
const recent = initRecent({
  scene,
  loadFromBlob: async () => {},
  getFilename: () => 'A.png',
  toast: () => {},
  encodeScene: async () => ({ png: new Uint8Array([1]), thumb: new Uint8Array([2]), orig: null }),
});

const firstSave = recent.beginNew('A.png');
await waitFor(() => saves.length === 1);
let flushSettled = false;
const flush = recent.flush().then((ok) => { flushSettled = true; return ok; });
await Promise.resolve();
assert.equal(flushSettled, false, 'flush waits while a save is in flight');
scene.emit(); // edit after flush has begun waiting on A's blocked save
gate.resolve();
assert.equal(await firstSave, true);
assert.equal(await flush, true);
assert.deepEqual(saves, ['A.png', 'A.png'], 'queued flush persists the edit made during A save');

let adopted = false;
const openResult = await loadOpenFilePayload(
  { name: 'B.jpg', mime: 'image/jpeg', bytes: new Uint8Array([3]) },
  {
    createScene: () => mockScene('B'),
    decode: async () => {},
    recent: { flush: async () => false },
    adopt: () => { adopted = true; },
    afterImage: async () => true,
    toast: () => {},
  },
);
assert.equal(openResult, false, 'failed outgoing save rejects the open request');
assert.equal(adopted, false, 'failed outgoing save leaves the live scene untouched');

const order = [];
const success = await loadOpenFilePayload(
  { name: 'B.jpg', mime: 'image/jpeg', bytes: new Uint8Array([4]) },
  {
    createScene: () => mockScene('B'),
    decode: async () => { order.push('decode-B'); },
    recent: { flush: async () => { order.push('flush-A'); return true; } },
    adopt: () => { order.push('adopt-B'); },
    afterImage: async ({ name }) => { order.push(`save-${name}`); return true; },
    toast: () => {},
  },
);
assert.equal(success, true);
assert.deepEqual(order, ['decode-B', 'flush-A', 'adopt-B', 'save-B.png']);

// Full A/B path: the main queue does not dispatch B until A's renderer work
// (including beginNew's history save) has resolved and been acknowledged.
const saveOrder = [];
globalThis.window.mechmarkHost.recent = {
  async save(payload) {
    saveOrder.push(payload.name);
    await new Promise((resolve) => setTimeout(resolve, 2));
    return { ok: true, entry: { id: `id-${payload.name}` } };
  },
};
const live = mockScene('old');
const sequentialRecent = initRecent({
  scene: live,
  loadFromBlob: async () => {},
  getFilename: () => 'unused.png',
  toast: () => {},
  encodeScene: async () => ({ png: new Uint8Array([1]), thumb: new Uint8Array([2]), orig: null }),
});
let activeName = '';
const queue = new OpenFileQueue({
  statFile: async () => ({ size: 1, isFile: () => true }),
  readFile: async (path) => new TextEncoder().encode(path),
  sendError: () => { throw new Error('unexpected read error'); },
  sendFile(payload, requestId) {
    void loadOpenFilePayload(payload, {
      createScene: () => mockScene(payload.name),
      decode: async () => {},
      recent: sequentialRecent,
      adopt(staged) {
        live.baseImage = staged.baseImage;
        live.imageSize = staged.imageSize;
        live.objects = staged.objects;
        live.emit();
      },
      afterImage: async ({ name }) => {
        activeName = name;
        return sequentialRecent.beginNew(name);
      },
      toast: () => {},
    }).then((ok) => queue.acknowledge({ requestId, ok }));
  },
});
queue.enqueueArgs(['C:\\drawings\\A.jpg']);
queue.enqueueArgs(['C:\\drawings\\B.png']);
queue.rendererBecameReady();
await waitFor(() => queue.pending.length === 0);
assert.deepEqual(saveOrder, ['A.png', 'B.png'], 'A history save completes before B is dispatched');
assert.equal(activeName, 'B.png');

console.log('open-file flow harness: save drain, failure rollback and A/B ordering passed');

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('timed out waiting for sequential open-file pipeline');
}

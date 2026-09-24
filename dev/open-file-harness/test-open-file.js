import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { firstOpenImagePath, mimeForOpenImage, OPEN_IMAGE_MIME, OpenFileQueue } from '../../electron/open-file.js';
import { pngOutputName } from '../../src/filename.js';

const dir = mkdtempSync(join(tmpdir(), 'mechmark-open-file-'));
try {
  const spaced = join(dir, '圖 片 測試.JpEg');
  const second = join(dir, 'second.png');
  const wrong = join(dir, 'notes.txt');
  const fakeDir = join(dir, 'folder.webp');
  writeFileSync(spaced, 'image bytes');
  writeFileSync(second, 'image bytes');
  writeFileSync(wrong, 'not an image');
  mkdirSync(fakeDir);

  const regular = (candidate) => statSync(candidate).isFile();

  assert.equal(mimeForOpenImage(spaced), 'image/jpeg');
  assert.equal(mimeForOpenImage('sample.HEIC'), 'image/heic');
  assert.equal(mimeForOpenImage('sample.gif'), null);
  assert.deepEqual(Object.keys(OPEN_IMAGE_MIME), [
    '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.heic', '.heif',
  ]);
  assert.equal(firstOpenImagePath(['MechMark.exe', '--hidden', spaced, second], regular), spaced);
  assert.equal(firstOpenImagePath([`"${spaced}"`], regular), spaced);
  assert.equal(firstOpenImagePath([wrong, fakeDir, join(dir, 'missing.png')], regular), null);
  assert.equal(firstOpenImagePath([second, spaced], regular), second, 'only the first image is opened');
  assert.equal(pngOutputName('圖面.JPEG'), '圖面.png');
  assert.equal(pngOutputName('already.PNG'), 'already.PNG');

  const sent = [];
  const errors = [];
  const reads = [];
  const queue = new OpenFileQueue({
    statFile: async (path) => statSync(path),
    readFile: async (path) => { reads.push(path); return readFileSync(path); },
    sendFile: (payload, requestId) => sent.push({ payload, requestId }),
    sendError: (payload, requestId) => errors.push({ payload, requestId }),
  });
  queue.enqueueArgs([spaced]);
  queue.enqueueArgs([second]);
  queue.rendererBecameReady();
  await waitFor(() => sent.length === 1);
  assert.deepEqual(reads, [spaced], 'only one queued path is read before ACK');
  assert.equal(sent[0].payload.name, '圖 片 測試.JpEg');

  queue.rendererBecameUnavailable();
  queue.rendererBecameReady();
  await waitFor(() => sent.length === 2);
  assert.equal(sent[1].requestId, sent[0].requestId, 'reload resends the unacknowledged item');
  assert.deepEqual(reads, [spaced], 'reload reuses the sole in-flight bytes');

  assert.equal(queue.acknowledge({ requestId: -1, ok: true }), false, 'wrong ACK cannot dequeue');
  assert.equal(queue.acknowledge({ requestId: sent[0].requestId, ok: true }), true);
  await waitFor(() => sent.length === 3);
  assert.equal(sent[2].payload.name, 'second.png', 'second file waits for first ACK');
  assert.deepEqual(reads, [spaced, second]);
  queue.acknowledge({ requestId: sent[2].requestId, ok: true });

  const tooLarge = new OpenFileQueue({
    maxBytes: 1,
    statFile: async (path) => statSync(path),
    readFile: async () => { throw new Error('must not read oversized input'); },
    sendFile: () => { throw new Error('must not send oversized input'); },
    sendError: (payload, requestId) => errors.push({ payload, requestId }),
  });
  tooLarge.enqueueArgs([spaced]);
  tooLarge.rendererBecameReady();
  await waitFor(() => errors.length === 1);
  assert.match(errors[0].payload.message, /1 MB 上限/);

  console.log('open-file harness: argv, whitelist, filename, queue/ACK and size-limit checks passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('timed out waiting for async queue');
}

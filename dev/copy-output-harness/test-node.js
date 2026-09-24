import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeSceneChunk, plainPngByteSize } from '../../src/png-meta.js';
import { saveRecentEntry, listRecentWithCopySizes, loadRecentIndex } from '../../electron/recent-store.js';
import { formatBytes } from '../../src/copy-panel.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1kAAAAASUVORK5CYII=', 'base64');
const embedded = encodeSceneChunk(png, JSON.stringify({ app: 'mechmark', image: 'x'.repeat(20000) }));
assert.equal(plainPngByteSize(png), png.length);
assert.equal(plainPngByteSize(embedded), png.length);
assert.equal(plainPngByteSize(png.subarray(0, 30)), null);
assert.equal(plainPngByteSize(Buffer.from('invalid')), null);
assert.equal(formatBytes(null), '—');
assert.equal(formatBytes(1234), '1.2 KB');
assert.equal(formatBytes(1234567), '1.23 MB');
const dir = mkdtempSync(join(tmpdir(), 'mechmark-copy-node-'));
try {
  const saved = saveRecentEntry(dir, { png: embedded, thumb: png, orig: png, name: 'test.png' }, 20);
  assert.equal(saved.ok, true);
  assert.equal(saved.entry.copyBytes, png.length);
  assert.equal(listRecentWithCopySizes(dir)[0].copyBytes, png.length);
  const original = readFileSync(join(dir, saved.entry.id + '.orig.png'));
  const idx = loadRecentIndex(dir);
  delete idx.entries[0].copyBytes;
  writeFileSync(join(dir, 'index.json'), JSON.stringify(idx));
  assert.equal(listRecentWithCopySizes(dir)[0].copyBytes, png.length, 'legacy backfill');
  rmSync(join(dir, 'index.json'));
  assert.equal(listRecentWithCopySizes(dir)[0].copyBytes, png.length, 'rebuilt index');
  assert.deepEqual(readFileSync(join(dir, saved.entry.id + '.orig.png')), original);
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ entries: [{ id: '../../escape' }] }));
  assert.equal(listRecentWithCopySizes(dir)[0].copyBytes, null, 'invalid id guarded');
  console.log('PASS: PNG sizes, metadata exclusion, legacy/rebuilt history, original safety, formatting');
} finally { rmSync(dir, { recursive: true, force: true }); }

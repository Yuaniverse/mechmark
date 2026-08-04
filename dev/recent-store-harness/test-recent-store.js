// Node-side verification of electron/recent-store.js — the filesystem storage
// layer behind the "recent screenshot history" IPC surface in electron/main.js.
// Run: node dev/recent-store-harness/test-recent-store.js
//
// Uses a throwaway tmpdir (mkdtempSync) as `dir` so it never touches a real
// userData folder, and cleans up after itself (even on failure).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RECENT_ID_RE,
  loadRecentIndex,
  saveRecentEntry,
  readRecentFile,
  readRecentThumb,
  removeRecentEntry,
  setRecentPinned,
} from '../../electron/recent-store.js';

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) {
    passed++;
    console.log('  PASS - ' + msg);
  } else {
    failed++;
    console.log('  FAIL - ' + msg);
  }
}

function buf(bytes) {
  // Arbitrary content stand-in for a PNG — the storage layer never parses
  // pixel bytes, so any Uint8Array will do. saveRecentEntry() expects the
  // structured-clone shape (Uint8Array), not a Node Buffer.
  return new Uint8Array(bytes);
}

// Read index.json directly (bypassing loadRecentIndex's recovery path) so
// tests can inspect/mutate raw on-disk state.
function readIndexRaw(dir) {
  return JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
}
function writeIndexRaw(dir, idx) {
  writeFileSync(join(dir, 'index.json'), JSON.stringify(idx, null, 2));
}
// Test-only helper: rewrite one entry's createdAt (and updatedAt, so ordering
// by either stays consistent) directly in index.json, so tests can produce
// distinct timestamps without sleeping.
function stampEntry(dir, id, createdAt) {
  const idx = readIndexRaw(dir);
  const e = idx.entries.find((x) => x.id === id);
  assert.ok(e, `stampEntry: entry ${id} must exist`);
  e.createdAt = createdAt;
  e.updatedAt = createdAt;
  writeIndexRaw(dir, idx);
}

function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mechmark-recent-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- 1. Create ----------------------------------------------------------
console.log('1. create: saveRecentEntry writes a new entry + three files');
let scenario1Id = null;
withTmpDir((dir) => {
  const res = saveRecentEntry(dir, {
    id: null,
    png: buf([1, 2, 3]),
    thumb: buf([4, 5]),
    orig: buf([9, 9, 9, 9]),
    name: 'shot.png',
    w: 100, h: 200, objectCount: 3,
  }, 20);

  ok(res.ok === true, 'saveRecentEntry returns ok:true');
  ok(!!res.entry && RECENT_ID_RE.test(res.entry.id), 'returned entry has a valid id');
  scenario1Id = res.entry && res.entry.id;

  const id = res.entry.id;
  ok(existsSync(join(dir, `${id}.png`)), '<id>.png exists on disk');
  ok(existsSync(join(dir, `${id}.thumb.png`)), '<id>.thumb.png exists on disk');
  ok(existsSync(join(dir, `${id}.orig.png`)), '<id>.orig.png exists on disk');

  const idx = readIndexRaw(dir);
  ok(idx.entries.length === 1, 'index.json has exactly one entry');
  const e = idx.entries[0];
  ok(e.id === id && e.name === 'shot.png' && e.w === 100 && e.h === 200 && e.objectCount === 3,
    'index.json entry metadata matches the save payload');
  ok(e.pinned === false, 'new entry defaults to pinned:false');
  ok(typeof e.createdAt === 'number' && typeof e.updatedAt === 'number', 'createdAt/updatedAt are numbers');
});

// ---- 2. Update -----------------------------------------------------------
console.log('2. update: re-saving the same id updates png/thumb but never touches orig');
withTmpDir((dir) => {
  const first = saveRecentEntry(dir, {
    id: null, png: buf([1, 1, 1]), thumb: buf([2, 2]), orig: buf([7, 7, 7]),
    name: 'a.png', w: 10, h: 20, objectCount: 1,
  }, 20);
  const id = first.entry.id;
  const origBytesBefore = readFileSync(join(dir, `${id}.orig.png`));
  const createdAtBefore = readIndexRaw(dir).entries[0].createdAt;

  // Force a different updatedAt so the "updatedAt changed" assertion below is
  // meaningful even on a very fast filesystem/clock.
  stampEntry(dir, id, createdAtBefore - 5000);
  const updatedAtBefore = readIndexRaw(dir).entries[0].updatedAt;

  const second = saveRecentEntry(dir, {
    id, png: buf([9, 9, 9, 9, 9]), thumb: buf([8, 8, 8]), orig: null,
    name: 'a-edited.png', w: 11, h: 21, objectCount: 5,
  }, 20);

  ok(second.ok === true && second.entry.id === id, 'update re-uses the same id');
  const pngAfter = readFileSync(join(dir, `${id}.png`));
  const thumbAfter = readFileSync(join(dir, `${id}.thumb.png`));
  const origBytesAfter = readFileSync(join(dir, `${id}.orig.png`));
  ok(pngAfter.equals(Buffer.from([9, 9, 9, 9, 9])), '<id>.png content changed to the new bytes');
  ok(thumbAfter.equals(Buffer.from([8, 8, 8])), '<id>.thumb.png content changed to the new bytes');
  ok(origBytesAfter.equals(origBytesBefore), '<id>.orig.png bytes are completely unchanged (never overwritten)');

  const idxAfter = readIndexRaw(dir);
  ok(idxAfter.entries.length === 1, 'still exactly one index entry after update');
  const e = idxAfter.entries[0];
  ok(e.createdAt === createdAtBefore - 5000, 'createdAt is preserved across an update');
  ok(e.updatedAt > updatedAtBefore, 'updatedAt advances on an update');
  ok(e.name === 'a-edited.png' && e.w === 11 && e.h === 21 && e.objectCount === 5,
    'metadata (name/w/h/objectCount) reflects the update payload');
});

// ---- 3. Prune (count cap) -------------------------------------------------
console.log('3. prune: creating 25 entries with limit=20 keeps only the newest 20');
withTmpDir((dir) => {
  const ids = [];
  const LIMIT = 20;
  for (let i = 0; i < 25; i++) {
    const res = saveRecentEntry(dir, {
      id: null, png: buf([i]), thumb: buf([i]), orig: buf([i]),
      name: `shot-${i}.png`, w: 1, h: 1, objectCount: 0,
    }, LIMIT);
    ok(res.ok === true, `create #${i} succeeds`);
    ids.push(res.entry.id);
    // Space out createdAt deterministically (newest = highest index) so the
    // "keep the newest 20" assertion below is unambiguous even though all 25
    // entries could otherwise share the same wall-clock second.
    stampEntry(dir, res.entry.id, 1000 + i);
  }

  const idxRaw = readIndexRaw(dir);
  // pruneRecent only re-sorts/re-persists on the NEXT save, so re-run one
  // more no-op-ish save to force a final prune pass over the stamped data,
  // matching how the real app would settle after enough saves land.
  // (Re-saving entry ids[24] is a benign update, not a new create.)
  const settle = saveRecentEntry(dir, {
    id: ids[24], png: buf([99]), thumb: buf([99]), orig: null,
    name: 'shot-24.png', w: 1, h: 1, objectCount: 0,
  }, LIMIT);
  ok(settle.ok === true, 'settling update after stamping succeeds');
  stampEntry(dir, ids[24], 1000 + 24);

  const idxFinal = readIndexRaw(dir);
  ok(idxFinal.entries.length === LIMIT, `index has exactly ${LIMIT} entries after pruning (got ${idxFinal.entries.length})`);

  const keptIds = new Set(idxFinal.entries.map((e) => e.id));
  const expectedKept = ids.slice(5); // the 20 newest = indices 5..24
  const expectedDropped = ids.slice(0, 5); // the 5 oldest

  const allKeptPresent = expectedKept.every((id) => keptIds.has(id));
  ok(allKeptPresent, 'the 20 newest entries are all still present in the index');

  let droppedFilesGone = true;
  for (const id of expectedDropped) {
    for (const suffix of ['.png', '.thumb.png', '.orig.png']) {
      if (existsSync(join(dir, `${id}${suffix}`))) droppedFilesGone = false;
    }
    if (keptIds.has(id)) droppedFilesGone = false;
  }
  ok(droppedFilesGone, 'the 5 oldest entries are gone from both the index and disk');
});

// ---- 4. Pinned exemption ---------------------------------------------------
console.log('4. pinned exemption: pinning the oldest entry keeps it past the count cap');
withTmpDir((dir) => {
  const LIMIT = 20;
  const ids = [];
  for (let i = 0; i < 20; i++) {
    const res = saveRecentEntry(dir, {
      id: null, png: buf([i]), thumb: buf([i]), orig: buf([i]),
      name: `shot-${i}.png`, w: 1, h: 1, objectCount: 0,
    }, LIMIT);
    ids.push(res.entry.id);
    stampEntry(dir, res.entry.id, 2000 + i);
  }
  const oldestId = ids[0];
  const pinRes = setRecentPinned(dir, oldestId, true);
  ok(pinRes.ok === true, 'setRecentPinned succeeds on an existing id');
  ok(readIndexRaw(dir).entries.find((e) => e.id === oldestId).pinned === true, 'index reflects pinned:true');

  // Push 5 more new entries past the limit; without pinning, oldestId would
  // be the very first one evicted (lowest createdAt).
  let lastNewId = null;
  for (let i = 20; i < 25; i++) {
    const res = saveRecentEntry(dir, {
      id: null, png: buf([i]), thumb: buf([i]), orig: buf([i]),
      name: `shot-${i}.png`, w: 1, h: 1, objectCount: 0,
    }, LIMIT);
    lastNewId = res.entry.id;
    stampEntry(dir, res.entry.id, 2000 + i);
  }
  // One more settling update so the last stamped createdAt is actually
  // reflected in a prune pass.
  saveRecentEntry(dir, { id: lastNewId, png: buf([1]), thumb: buf([1]), orig: null, name: 'x', w: 1, h: 1, objectCount: 0 }, LIMIT);
  stampEntry(dir, lastNewId, 2024);

  const idxFinal = readIndexRaw(dir);
  const stillThere = idxFinal.entries.some((e) => e.id === oldestId);
  ok(stillThere, 'the pinned (oldest) entry survives pruning past the count cap');
  ok(existsSync(join(dir, `${oldestId}.png`)), 'the pinned entry\'s files are still on disk');
});

// ---- 5. Corrupt index recovery ---------------------------------------------
console.log('5. corrupt index: loadRecentIndex rebuilds from disk instead of throwing');
withTmpDir((dir) => {
  const N = 4;
  const ids = [];
  for (let i = 0; i < N; i++) {
    const res = saveRecentEntry(dir, {
      id: null, png: buf([i]), thumb: buf([i]), orig: buf([i]),
      name: `s${i}.png`, w: 1, h: 1, objectCount: 0,
    }, 20);
    ids.push(res.entry.id);
  }
  writeFileSync(join(dir, 'index.json'), 'not json at all');

  let idx;
  let threw = false;
  try {
    idx = loadRecentIndex(dir);
  } catch {
    threw = true;
  }
  ok(!threw, 'loadRecentIndex does not throw on a corrupt index.json');
  ok(!!idx && Array.isArray(idx.entries), 'loadRecentIndex returns a well-formed {entries:[]} shape');
  ok(idx.entries.length === N, `rebuilt index has the same entry count as before corruption (${N})`);
  const rebuiltIds = new Set(idx.entries.map((e) => e.id));
  ok(ids.every((id) => rebuiltIds.has(id)), 'rebuilt entries cover all the original ids');
});

// ---- 6. Path traversal guard ------------------------------------------------
console.log('6. path traversal: malformed/traversal ids are rejected by RECENT_ID_RE');
withTmpDir((dir) => {
  // Plant a sentinel file OUTSIDE `dir` (one level up) that a traversal bug
  // could read/delete if the id guard were broken.
  const outsideDir = mkdtempSync(join(tmpdir(), 'mechmark-recent-outside-'));
  const sentinelPath = join(outsideDir, 'settings.png');
  writeFileSync(sentinelPath, 'sentinel-should-survive');
  try {
    const readResult = readRecentFile(dir, '../../settings', 'orig');
    ok(readResult === null, 'readRecentFile rejects a traversal id (returns null)');

    const readResult2 = readRecentFile(dir, '../../settings', 'scene');
    ok(readResult2 === null, 'readRecentFile rejects a traversal id for which:"scene" too (returns null)');

    const thumbResult = readRecentThumb(dir, '../../settings');
    ok(thumbResult === null, 'readRecentThumb rejects a traversal id (returns null)');

    const removeResult = removeRecentEntry(dir, '../../settings');
    ok(removeResult.ok === false, 'removeRecentEntry rejects a traversal id ({ok:false})');

    const pinResult = setRecentPinned(dir, '../../settings', true);
    ok(pinResult.ok === false, 'setRecentPinned rejects a traversal id ({ok:false})');

    ok(readFileSync(sentinelPath, 'utf8') === 'sentinel-should-survive', 'the file outside `dir` was never touched');
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

// ---- Summary ----------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

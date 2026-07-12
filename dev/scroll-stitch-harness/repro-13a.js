// Standalone repro of Scenario 13a (fine-step continuous scroll over a
// sparse antialiased text page) against whichever scroll-stitch.js path is
// given as argv[2] -- used to demonstrate the bug on the pre-fix file and
// the fix on the post-fix file with the exact same test logic.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = path.resolve(process.argv[2]);
const code = fs.readFileSync(SRC, 'utf8');
global.window = {};
vm.runInThisContext(code, { filename: SRC });
const ScrollStitcher = global.window.ScrollStitcher;
assert.ok(typeof ScrollStitcher === 'function', 'window.ScrollStitcher must be exported');

function hash32(n) {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519);
  x = Math.imul(x ^ (x >>> 13), 3266489917);
  x ^= x >>> 16;
  return x >>> 0;
}

// ---- Sparse antialiased text-page generator (final calibration -- see
// test-scroll-stitch.js's textPageSlice() for the full rationale) ----
const TEXT_LINE_H = 23, TEXT_GLYPH_H = 15, TEXT_INK_ROWS_PER_LINE = 3, TEXT_GLYPH_COL_PCT = 8,
  TEXT_PARA_EVERY = 15, TEXT_PARA_GAP_LINES = 3, TEXT_BIGGAP_EVERY = 40, TEXT_BIGGAP_H = 200,
  TEXT_INK_FRAC_WIDTH = 0.55;

function buildTextLayout(totalHeight) {
  const rows = new Array(totalHeight);
  let y = 0, lineIndex = 0;
  while (y < totalHeight) {
    for (let r = 0; r < TEXT_LINE_H && y < totalHeight; r++, y++) rows[y] = (r < TEXT_GLYPH_H) ? (1 + lineIndex) * 100 + r : 0;
    lineIndex++;
    if (lineIndex % TEXT_PARA_EVERY === 0) {
      const gapRows = TEXT_PARA_GAP_LINES * TEXT_LINE_H;
      for (let r = 0; r < gapRows && y < totalHeight; r++, y++) rows[y] = 0;
    }
    if (lineIndex % TEXT_BIGGAP_EVERY === 0) {
      for (let r = 0; r < TEXT_BIGGAP_H && y < totalHeight; r++, y++) rows[y] = 0;
    }
  }
  return rows;
}
let _textLayoutCache = [];
function _ensureTextLayout(minLen) {
  if (_textLayoutCache.length >= minLen) _textLayoutCache = _textLayoutCache;
  else _textLayoutCache = buildTextLayout(minLen);
}
function isInkRow(line, r) {
  const base = hash32((line * 97531) | 0) % TEXT_GLYPH_H;
  for (let i = 0; i < TEXT_INK_ROWS_PER_LINE; i++) if (r === (base + i * 5) % TEXT_GLYPH_H) return true;
  return false;
}
function inkAt(line, x) { return (hash32((line * 733 + x * 92821) | 0) % 100) < TEXT_GLYPH_COL_PCT; }
function inkValue(line, x) { return 30 + (hash32((line * 15485867 + x * 2654435761) | 0) % 61); }
function edgeGray(line, x) { return 140 + (hash32((line * 40503 + x * 97) | 0) % 61); }
function isInk(line, r, x) { return isInkRow(line, r) && inkAt(line, x); }
function textPageRowInto(dst, offsetBytes, y, width, layout) {
  const codeVal = layout[y] || 0;
  if (codeVal === 0) {
    for (let x = 0; x < width; x++) { const p = offsetBytes + x * 4; dst[p] = 255; dst[p + 1] = 255; dst[p + 2] = 255; dst[p + 3] = 255; }
    return;
  }
  const line = Math.floor(codeVal / 100), r = codeVal % 100;
  const leftLimit = Math.floor(width * TEXT_INK_FRAC_WIDTH);
  for (let x = 0; x < width; x++) {
    let v = 255;
    if (x < leftLimit) {
      if (isInk(line, r, x)) {
        v = inkValue(line, x);
      } else {
        const leftInk = x > 0 && isInk(line, r, x - 1);
        const rightInk = x < leftLimit - 1 && isInk(line, r, x + 1);
        if (leftInk || rightInk) v = edgeGray(line, x);
      }
    }
    const p = offsetBytes + x * 4;
    dst[p] = v; dst[p + 1] = v; dst[p + 2] = v; dst[p + 3] = 255;
  }
}
function textPageSlice(y0, height, width) {
  _ensureTextLayout(y0 + height);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) textPageRowInto(data, y * width * 4, y0 + y, width, _textLayoutCache);
  return { data, width, height };
}
function textExpectedRow(absY, width) {
  _ensureTextLayout(absY + 1);
  const row = new Uint8ClampedArray(width * 4);
  textPageRowInto(row, 0, absY, width, _textLayoutCache);
  return row;
}
function stitchedRow(stitcher, absY, width) {
  let y = absY;
  for (const chunk of stitcher._chunks) {
    if (y < chunk.height) return chunk.data.subarray(y * width * 4, y * width * 4 + width * 4);
    y -= chunk.height;
  }
  return null;
}
function rowsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

console.log('=== Repro target:', SRC, '===');
const WIDTH = 1200, WIN_H = 800, PAGE_H = 4600;
const STEPS = [40, 80, 120, 250];
const stitcher = new ScrollStitcher(WIDTH);

const positions = [0];
let y = 0, i = 0;
while (true) {
  const step = STEPS[i % STEPS.length]; i++;
  const ny = y + step;
  if (ny + WIN_H > PAGE_H) break;
  y = ny;
  positions.push(y);
}
console.log('scroll steps:', positions.length, 'last position:', positions[positions.length - 1]);

const statuses = positions.map((sy) => stitcher.push(textPageSlice(sy, WIN_H, WIDTH)));
console.log('statuses:', statuses.join(', '));

const idleCount = statuses.slice(1).filter((s) => s === 'idle').length;
console.log('idle count among non-first pushes (should be 0):', idleCount);
console.log('totalHeight:', stitcher.totalHeight, 'expected:', positions[positions.length - 1] + WIN_H);

let mismatches = 0, checkedRows = 0;
for (let absY = 0; absY < stitcher.totalHeight; absY += 53) {
  const got = stitchedRow(stitcher, absY, WIDTH);
  const want = textExpectedRow(absY, WIDTH);
  checkedRows++;
  if (!rowsEqual(got, want)) mismatches++;
}
console.log('spot-checked rows:', checkedRows, 'mismatching rows:', mismatches);

const pass = idleCount === 0 && stitcher.totalHeight === positions[positions.length - 1] + WIN_H && mismatches === 0;
console.log(pass ? 'RESULT: PASS (no false-idle content loss)' : 'RESULT: FAIL (false-idle content loss reproduced)');

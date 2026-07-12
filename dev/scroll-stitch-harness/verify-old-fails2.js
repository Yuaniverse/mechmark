'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.resolve(__dirname, 'scroll-stitch-old.js');
const code = fs.readFileSync(SRC, 'utf8');
global.window = {};
vm.runInThisContext(code, { filename: SRC });
const ScrollStitcher = global.window.ScrollStitcher;

function hash32(n) {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519);
  x = Math.imul(x ^ (x >>> 13), 3266489917);
  x ^= x >>> 16;
  return x >>> 0;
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

const WIDTH = 1200, PAGE_H = 6000, WIN_H = 800, STEP = 300;
const TEXT_PERIOD = 120, TEXT_H = 2;

// Variant: text row content is IDENTICAL every period (depends only on x,
// not y) -- models a repeated quote-marker/bullet/horizontal-rule pattern
// scattered through a mostly-blank page, which is genuinely periodic/
// ambiguous content, unlike Scenario 11's per-row-unique hash.
function sparseRowInto(dst, offsetBytes, y, width) {
  const inText = (((y % TEXT_PERIOD) + TEXT_PERIOD) % TEXT_PERIOD) < TEXT_H;
  for (let x = 0; x < width; x++) {
    const p = offsetBytes + x * 4;
    if (inText) {
      const h = hash32((x * 2654435761) | 0); // no y dependence -- identical every band
      dst[p] = h & 0xff; dst[p + 1] = (h >>> 8) & 0xff; dst[p + 2] = (h >>> 16) & 0xff; dst[p + 3] = 255;
    } else {
      dst[p] = 255; dst[p + 1] = 255; dst[p + 2] = 255; dst[p + 3] = 255;
    }
  }
}
function sparseSlice(y0, height, width) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) sparseRowInto(data, y * width * 4, y0 + y, width);
  return { data, width, height };
}
function sparseExpectedRow(absY, width) {
  const row = new Uint8ClampedArray(width * 4);
  sparseRowInto(row, 0, absY, width);
  return row;
}

const stitcher = new ScrollStitcher(WIDTH);
const positions = [];
let y = 0;
positions.push(y);
while (y + WIN_H < PAGE_H) {
  y = Math.min(y + STEP, PAGE_H - WIN_H);
  positions.push(y);
}
const statuses = positions.map((sy) => stitcher.push(sparseSlice(sy, WIN_H, WIDTH)));
console.log('statuses:', statuses.join(', '));
console.log('totalHeight:', stitcher.totalHeight, 'expected:', PAGE_H);

let mismatches = 0, checked = 0;
for (let bandStart = 0; bandStart < PAGE_H; bandStart += TEXT_PERIOD) {
  for (let r = 0; r < TEXT_H; r++) {
    const absY = bandStart + r;
    if (absY >= stitcher.totalHeight) continue;
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = sparseExpectedRow(absY, WIDTH);
    checked++;
    if (!rowsEqual(got, want)) mismatches++;
  }
}
console.log(`checked=${checked} mismatches=${mismatches}`);
if (mismatches > 0 || Math.abs(stitcher.totalHeight - PAGE_H) > 2) {
  console.log('CONFIRMED: old code misbehaves on the periodic-sparse page (as expected).');
  process.exit(0);
} else {
  console.log('UNEXPECTED: old code passed the periodic-sparse-page check too.');
  process.exit(1);
}

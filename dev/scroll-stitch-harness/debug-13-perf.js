'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SRC = process.argv[2] || path.resolve(__dirname, '../../electron/scroll-stitch.js');
const code = fs.readFileSync(SRC, 'utf8');
global.window = { __SCROLL_DEBUG__: true };
vm.runInThisContext(code, { filename: SRC });
const ScrollStitcher = global.window.ScrollStitcher;

function hash32(n) {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519);
  x = Math.imul(x ^ (x >>> 13), 3266489917);
  x ^= x >>> 16;
  return x >>> 0;
}
const TEXT_LINE_H = 23, TEXT_GLYPH_H = 15, TEXT_INK_ROW_COUNT = 3, TEXT_GLYPH_COL_PCT = 8,
  TEXT_PARA_EVERY = 15, TEXT_PARA_GAP_LINES = 3, TEXT_BIGGAP_EVERY = 40, TEXT_BIGGAP_H = 200,
  TEXT_INK_FRAC_WIDTH = 0.55;
let _textLayoutCache = [];
function buildTextLayout(totalHeight) {
  const rows = new Array(totalHeight);
  let y = 0, lineIndex = 0;
  while (y < totalHeight) {
    for (let r = 0; r < TEXT_LINE_H && y < totalHeight; r++, y++) rows[y] = (r < TEXT_GLYPH_H) ? (1 + lineIndex) * 100 + r : 0;
    lineIndex++;
    if (lineIndex % TEXT_PARA_EVERY === 0) { const g = TEXT_PARA_GAP_LINES * TEXT_LINE_H; for (let r = 0; r < g && y < totalHeight; r++, y++) rows[y] = 0; }
    if (lineIndex % TEXT_BIGGAP_EVERY === 0) { for (let r = 0; r < TEXT_BIGGAP_H && y < totalHeight; r++, y++) rows[y] = 0; }
  }
  return rows;
}
function _ensureTextLayout(minLen) { if (_textLayoutCache.length < minLen) _textLayoutCache = buildTextLayout(minLen); }
function inkRowBase(line) { return hash32((line * 97531) | 0) % TEXT_GLYPH_H; }
function isInkRow(line, r) {
  const base = inkRowBase(line);
  for (let i = 0; i < TEXT_INK_ROW_COUNT; i++) if (r === (base + i * 5) % TEXT_GLYPH_H) return true;
  return false;
}
function inkAt(line, x) { return (hash32((line * 733 + x * 92821) | 0) % 100) < TEXT_GLYPH_COL_PCT; }
function inkValue(line, x) { return 30 + (hash32((line * 15485867 + x * 2654435761) | 0) % 61); }
function edgeGray(line, x) { return 140 + (hash32((line * 40503 + x * 97) | 0) % 61); }
function isInk(line, r, x) { return isInkRow(line, r) && inkAt(line, x); }
function textPageRowInto(dst, offsetBytes, y, width) {
  const codeVal = _textLayoutCache[y] || 0;
  if (codeVal === 0) { for (let x = 0; x < width; x++) { const p = offsetBytes + x*4; dst[p]=255;dst[p+1]=255;dst[p+2]=255;dst[p+3]=255; } return; }
  const line = Math.floor(codeVal / 100), r = codeVal % 100;
  const leftLimit = Math.floor(width * TEXT_INK_FRAC_WIDTH);
  for (let x = 0; x < width; x++) {
    let v = 255;
    if (x < leftLimit) {
      if (isInk(line, r, x)) v = inkValue(line, x);
      else { const li = x>0 && isInk(line,r,x-1); const ri = x<leftLimit-1 && isInk(line,r,x+1); if (li||ri) v = edgeGray(line,x); }
    }
    const p = offsetBytes + x*4; dst[p]=v;dst[p+1]=v;dst[p+2]=v;dst[p+3]=255;
  }
}
function textPageSlice(y0, height, width) {
  _ensureTextLayout(y0 + height);
  const data = new Uint8ClampedArray(width*height*4);
  for (let y=0;y<height;y++) textPageRowInto(data, y*width*4, y0+y, width);
  return { data, width, height };
}

// --- perf test (300px steps, matches the deliverable's Scenario 13-perf) ---
const WIDTH = 1200, WIN_H = 800, STEP = 300;
const stitcher = new ScrollStitcher(WIDTH);
stitcher.push(textPageSlice(0, WIN_H, WIDTH));
const frames = [];
for (let i = 1; i <= 20; i++) frames.push(textPageSlice(i * STEP, WIN_H, WIDTH));
const times = [];
for (const f of frames) {
  const t0 = process.hrtime.bigint();
  const status = stitcher.push(f);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;
  times.push(ms);
  console.log(`push status=${status} path=${stitcher.lastDebug.path} anchorRows=${stitcher.lastDebug.anchor ? stitcher.lastDebug.anchor.rows : null} ms=${ms.toFixed(2)}`);
}
const avg = times.reduce((a,b)=>a+b,0)/times.length;
console.log('avg=', avg.toFixed(2), 'max=', Math.max(...times).toFixed(2));

// --- bug-repro test (fine steps, matches Scenario 13a) ---
const stitcher2 = new ScrollStitcher(WIDTH);
const PAGE_H = 4600;
const STEPS = [40, 80, 120, 250];
const positions = [0];
let y = 0, i = 0;
while (true) {
  const step = STEPS[i % STEPS.length]; i++;
  const ny = y + step;
  if (ny + WIN_H > PAGE_H) break;
  y = ny;
  positions.push(y);
}
const statuses2 = positions.map((sy) => stitcher2.push(textPageSlice(sy, WIN_H, WIDTH)));
console.log('fine-step statuses:', statuses2.join(', '));
console.log('idle count (excl first):', statuses2.slice(1).filter(s=>s==='idle').length);
console.log('totalHeight:', stitcher2.totalHeight, 'expected:', positions[positions.length-1]+WIN_H);

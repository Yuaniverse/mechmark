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
const TEXT_LINE_H = 23, TEXT_GLYPH_H = 15, TEXT_STROKE_H = 3, TEXT_GLYPH_COL_PCT = 12,
  TEXT_PARA_EVERY = 15, TEXT_PARA_GAP_LINES = 3, TEXT_BIGGAP_EVERY = 40, TEXT_BIGGAP_H = 200,
  TEXT_INK_FRAC_WIDTH = 0.55;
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
const layout = buildTextLayout(6000);
function colHasGlyph(line, x) { return (hash32((line * 733 + x * 92821) | 0) % 100) < TEXT_GLYPH_COL_PCT; }
function strokeStart(line, x) { return hash32((line * 8191 + x * 131) | 0) % (TEXT_GLYPH_H - TEXT_STROKE_H + 1); }
function inkValue(line, x) { return 30 + (hash32((line * 15485867 + x * 2654435761) | 0) % 61); }
function edgeGray(line, x) { return 140 + (hash32((line * 40503 + x * 97) | 0) % 61); }
function isInk(line, r, x) { if (!colHasGlyph(line, x)) return false; const s = strokeStart(line, x); return r >= s && r < s + TEXT_STROKE_H; }
function textPageRowInto(dst, offsetBytes, y, width) {
  const codeVal = layout[y] || 0;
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
  const data = new Uint8ClampedArray(width*height*4);
  for (let y=0;y<height;y++) textPageRowInto(data, y*width*4, y0+y, width);
  return { data, width, height };
}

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
for (let idx = 0; idx < positions.length; idx++) {
  const sy = positions[idx];
  global.__TRACE__ = (idx === 2);
  const status = stitcher.push(textPageSlice(sy, WIN_H, WIDTH));
  global.__TRACE__ = false;
  const dbg = stitcher.lastDebug;
  console.log(`push ${idx} y=${sy} status=${status} path=${dbg.path} idleAvg=${dbg.idleAvg} anchor=${JSON.stringify(dbg.anchor)} candidates=${JSON.stringify(dbg.candidates)} denseVerify=${JSON.stringify(dbg.denseVerify)} ambiguous=${dbg.ambiguous} totalHeight=${stitcher.totalHeight}`);
}

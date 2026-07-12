'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SRC = path.resolve(process.argv[2]);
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
const TEXT_LINE_H = 23, TEXT_GLYPH_H = 15, TEXT_PARA_EVERY = 15, TEXT_PARA_GAP_LINES = 3,
  TEXT_BIGGAP_EVERY = 40, TEXT_BIGGAP_H = 200, TEXT_INK_FRAC_WIDTH = 0.55, TEXT_INK_COVERAGE_PCT = 30;
function buildTextLayout(totalHeight) {
  const rows = new Array(totalHeight);
  let y = 0, lineIndex = 0;
  while (y < totalHeight) {
    for (let r = 0; r < TEXT_LINE_H && y < totalHeight; r++, y++) rows[y] = (r < TEXT_GLYPH_H) ? (1 + lineIndex) : 0;
    lineIndex++;
    if (lineIndex % TEXT_PARA_EVERY === 0) { const g = TEXT_PARA_GAP_LINES * TEXT_LINE_H; for (let r = 0; r < g && y < totalHeight; r++, y++) rows[y] = 0; }
    if (lineIndex % TEXT_BIGGAP_EVERY === 0) { for (let r = 0; r < TEXT_BIGGAP_H && y < totalHeight; r++, y++) rows[y] = 0; }
  }
  return rows;
}
function inkAt(line, x) { return (hash32((line * 733 + x * 92821) | 0) % 100) < TEXT_INK_COVERAGE_PCT; }
function inkValue(line, x) { return 30 + (hash32((line * 15485867 + x * 2654435761) | 0) % 61); }
function edgeGray(line, x) { return 140 + (hash32((line * 40503 + x * 97) | 0) % 61); }
function textPageRowInto(dst, offsetBytes, y, width, layout) {
  const codeVal = layout[y] || 0;
  if (codeVal === 0) { for (let x = 0; x < width; x++) { const p = offsetBytes + x * 4; dst[p]=255;dst[p+1]=255;dst[p+2]=255;dst[p+3]=255; } return; }
  const line = codeVal - 1;
  const leftLimit = Math.floor(width * TEXT_INK_FRAC_WIDTH);
  for (let x = 0; x < width; x++) {
    let v = 255;
    if (x < leftLimit) {
      if (inkAt(line, x)) v = inkValue(line, x);
      else { const li = x>0 && inkAt(line,x-1); const ri = x<leftLimit-1 && inkAt(line,x+1); if (li||ri) v = edgeGray(line,x); }
    }
    const p = offsetBytes + x*4; dst[p]=v;dst[p+1]=v;dst[p+2]=v;dst[p+3]=255;
  }
}
const layout = buildTextLayout(6000);
function textPageSlice(y0, height, width) {
  const data = new Uint8ClampedArray(width*height*4);
  for (let y=0;y<height;y++) textPageRowInto(data, y*width*4, y0+y, width, layout);
  return { data, width, height };
}

const WIDTH = 1200, WIN_H = 800;
const stitcher = new ScrollStitcher(WIDTH);
const f0 = textPageSlice(0, WIN_H, WIDTH);
const sig0 = stitcher._computeRowSignatures(f0.data, WIN_H);
for (const step of [40, 80, 120, 250]) {
  const f1 = textPageSlice(step, WIN_H, WIDTH);
  const sig1 = stitcher._computeRowSignatures(f1.data, WIN_H);
  let total = 0;
  const n = Math.min(sig0.length, sig1.length);
  for (let y = 0; y < n; y++) total += stitcher._trimmedSigSAD(sig0[y], sig1[y]);
  console.log(`step=${step}: avg trimmed row SAD = ${(total/n).toFixed(2)}  (idleRowSad=${stitcher._idleRowSad})`);
}

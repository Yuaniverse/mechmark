'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SRC = path.resolve(process.argv[2] || path.resolve(__dirname, '../../electron/scroll-stitch.js'));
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
function pageRowInto(dst, offsetBytes, y, width) {
  for (let x = 0; x < width; x++) {
    const h = hash32((x * 2654435761 + y * 2246822519) | 0);
    const p = offsetBytes + x * 4;
    dst[p] = h & 0xff;
    dst[p + 1] = (h >>> 8) & 0xff;
    dst[p + 2] = (h >>> 16) & 0xff;
    dst[p + 3] = 255;
  }
}

const WIDTH = 1200, WIN_H = 800;
const BAND_LO = 450, BAND_HI = 726;
function bandSlice(y0, height, width, frameSeed) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    pageRowInto(data, y * width * 4, y0 + y, width);
    const rowBase = y * width * 4;
    for (let x = BAND_LO; x < BAND_HI; x++) {
      const h = hash32((x * 96821 + frameSeed * 999983) | 0);
      const p = rowBase + x * 4;
      data[p] = h & 0xff;
      data[p + 1] = (h >>> 8) & 0xff;
      data[p + 2] = (h >>> 16) & 0xff;
      data[p + 3] = 255;
    }
  }
  return { data, width, height };
}

const stitcher = new ScrollStitcher(WIDTH);
let seed = 0;
for (let i = 0; i < 4; i++) {
  const status = stitcher.push(bandSlice(0, WIN_H, WIDTH, seed++));
  console.log(`push ${i}: status=${status} path=${stitcher.lastDebug.path} idleAvg=${stitcher.lastDebug.idleAvg} idleThresh=${stitcher._idleRowSad * stitcher._volScale} volMaskedCols=${stitcher.lastDebug.volMaskedCols}`);
  console.log('  vol sample (first 10):', Array.from(stitcher._volatility.slice(0,64)).map(v=>v.toFixed(1)).join(','));
}

// Focused regression for CAD viewport gradients. Run with:
//   node dev/matte-gradient-test.mjs
import assert from 'node:assert/strict';
import { sampleBorderSeeds, sampleRowBackground, computeReach, applyMatte } from '../src/matte.js';

const w = 80, h = 80;
const rgba = new Uint8ClampedArray(w * h * 4);
const background = (y) => [160 + Math.round(y * 0.8), 180 + Math.round(y * 0.6), 210 + Math.round(y * 0.4)];

for (let y = 0; y < h; y++) {
  const bg = background(y);
  for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    rgba.set([...bg, 255], o);
  }
}

// This part matches the background near the top, but is clearly different
// from the background at its own row. The old global-color matte erodes it.
const palePart = background(5);
for (let y = 48; y < 70; y++) {
  for (let x = 20; x < 60; x++) rgba.set([...palePart, 255], (y * w + x) * 4);
}
// A second bright part checks that the row model preserves separate colors.
for (let y = 30; y < 45; y++) {
  for (let x = 30; x < 50; x++) rgba.set([248, 255, 240, 255], (y * w + x) * 4);
}

const rows = sampleRowBackground(rgba, w, h);
assert.ok(rows, 'smooth vertical gradient should be recognized');
assert.deepEqual([...rows.slice(55 * 3, 55 * 3 + 3)], background(55));

const border = [];
for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
for (let y = 1; y < h - 1; y++) border.push(y * w, y * w + w - 1);
const reach = computeReach(rgba, w, h, [], border, 60, rows);
const output = new Uint8ClampedArray(rgba.length);
applyMatte(rgba, output, reach, 28 * 0.45, [], rows);
const alpha = (x, y) => output[(y * w + x) * 4 + 3];
assert.equal(alpha(10, 55), 0, 'gradient background should become transparent');
assert.equal(alpha(40, 55), 255, 'part matching a different row should remain opaque');
assert.equal(alpha(40, 35), 255, 'bright part should remain opaque');

// A horizontal gradient does not fit the row model and must use the original
// seed-based path. The same is true when a part occupies a side border.
const horizontal = rgba.slice();
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) horizontal[(y * w + x) * 4] = 100 + x;
}
assert.equal(sampleRowBackground(horizontal, w, h), null);

const edgePart = rgba.slice();
for (let y = 20; y < 60; y++) {
  for (let x = 0; x < 8; x++) edgePart.set([60, 70, 80, 255], (y * w + x) * 4);
}
assert.equal(sampleRowBackground(edgePart, w, h), null);
const seeds = sampleBorderSeeds(edgePart, w, h);
assert.ok(seeds.length > 0, 'original seed-based path stays available');

console.log('matte gradient regression passed');

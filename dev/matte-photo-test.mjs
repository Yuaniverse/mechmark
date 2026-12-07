// Regression for the photo background refinement (src/grabcut.js). Run with:
//   node dev/matte-photo-test.mjs
// Synthetic scene modelled on a real failure: a pale 3D-printed part with a
// dark pocket and a dark cable, photographed on a striped dark carpet.
import assert from 'node:assert/strict';
import { sampleBorderSeeds, computeReach } from '../src/matte.js';
import { isTexturedBorder, refineMatte } from '../src/grabcut.js';

let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

function photo(w, h) {
  const k = w / 360; // feature scale, so the large variant is the same scene
  const rgba = new Uint8ClampedArray(w * h * 4);
  const kind = new Uint8Array(w * h); // 0 carpet, 1 part, 2 pocket, 3 cable on part, 4 cable on carpet
  const px = 90 * k, py = 80 * k, pw = 180 * k, ph = 200 * k;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, o = i * 4;
    let c;
    // diagonal red stripes on dark grey + grain noise
    const stripe = ((x + y) / k) % 14 < 3;
    const n = (rand() - 0.5) * 40;
    c = stripe ? [120 + n, 50 + n / 2, 55 + n / 2] : [55 + n, 50 + n, 48 + n];
    const inPart = x >= px && x < px + pw && y >= py && y < py + ph;
    if (inPart) {
      const pn = (rand() - 0.5) * 12;
      c = [235 + pn, 215 + pn, 140 + pn]; kind[i] = 1;
      // dark shadowed pocket, carpet-like colour, well inside the part
      if (x >= px + 50 * k && x < px + 130 * k && y >= py + 50 * k && y < py + 120 * k) {
        c = [70 + pn, 55 + pn, 40 + pn]; kind[i] = 2;
      }
    }
    // dark cable: runs down the part's lower half and off onto the carpet
    const cx = px + 150 * k + (y - py) * 0.25;
    if (y > py + 100 * k && Math.abs(x - cx) < 4 * k) {
      c = [25, 25, 25];
      kind[i] = inPart ? 3 : 4;
    }
    rgba[o] = c[0]; rgba[o + 1] = c[1]; rgba[o + 2] = c[2]; rgba[o + 3] = 255;
  }
  return { rgba, kind, w, h };
}

function run({ rgba, w, h }) {
  const border = [];
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
  for (let y = 1; y < h - 1; y++) border.push(y * w, y * w + w - 1);
  const reach = computeReach(rgba, w, h, sampleBorderSeeds(rgba, w, h), border, Math.ceil(1.35 * 96), null);
  return refineMatte(rgba, w, h, reach, 28);
}

function score(img, alpha) {
  const { kind, w, h } = img;
  const tally = {};
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x;
    // skip the 1-2 px soft edge: only judge pixels whose 5x5 block is one kind
    let pure = true;
    for (let dy = -2; dy <= 2 && pure; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (kind[i + dy * w + dx] !== kind[i]) { pure = false; break; }
    }
    if (!pure) continue;
    const t = (tally[kind[i]] ??= { n: 0, opaque: 0, clear: 0 });
    t.n++;
    if (alpha[i] >= 250) t.opaque++;
    if (alpha[i] <= 5) t.clear++;
  }
  return tally;
}

for (const [w, h] of [[360, 360], [900, 900]]) {
  seed = 12345;
  const img = photo(w, h);
  assert.ok(isTexturedBorder(img.rgba, w, h), `${w}px carpet should be detected as a photo background`);
  const t = score(img, run(img));
  const pct = (a, b) => (100 * a / b).toFixed(1) + '%';
  console.log(`${w}x${h}`,
    'carpet clear', pct(t[0].clear, t[0].n),
    '| part opaque', pct(t[1].opaque, t[1].n),
    '| pocket opaque', pct(t[2].opaque, t[2].n),
    '| cable-on-part opaque', pct(t[3].opaque, t[3].n));
  assert.ok(t[0].clear / t[0].n > 0.99, 'carpet must be removed');
  assert.ok(t[1].opaque / t[1].n > 0.99, 'part body must stay');
  assert.ok(t[2].opaque / t[2].n > 0.99, 'dark pocket inside the part must stay');
  assert.ok(t[3].opaque / t[3].n > 0.95, 'cable lying across the part must stay');
}

// CAD-style backgrounds must keep the original flood matte (detector says no)
{
  const w = 400, h = 300, flat = new Uint8ClampedArray(w * h * 4), grad = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    const part = x > 300 && y < 120; // part touching the top-right corner
    flat.set(part ? [40, 120, 130, 255] : [230, 232, 236, 255], o);
    grad.set(part ? [40, 120, 130, 255] : [150 + y * 0.3, 170 + y * 0.25, 200 + y * 0.15, 255], o);
  }
  assert.equal(isTexturedBorder(flat, w, h), false, 'flat CAD background is not a photo');
  assert.equal(isTexturedBorder(grad, w, h), false, 'gradient CAD background is not a photo');
}

console.log('matte photo refinement ok');

// ===== Background matting core (bottleneck-distance flood fill) =====
// Pure pixel algorithms operating directly on ImageData buffers — no DOM,
// no canvas access, no dependencies.
//
// Key property: a pixel belongs to the background under tolerance t iff
// reach[i] <= t, where reach[i] is the *bottleneck* (minimax) distance from
// that pixel to the nearest seed pixel — the smallest possible value of the
// largest single-step color jump along any 4-connected path between them.
// Because the tolerance slider only ever compares against this precomputed
// reach map, dragging it just re-runs applyMatte(); the flood (computeReach)
// never needs to be redone.

// Weighted RGB distance: green weighted heaviest, matching how CAD viewport
// grays/whites separate from near-white model surfaces better than a plain
// Euclidean RGB distance would.
function rgbDist(r1, g1, b1, r2, g2, b2) {
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt((2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9);
}

const CLUSTER_THRESHOLD = 20;
const MAX_SEEDS = 8;
const BORDER_STEP = 4;

/**
 * Recognize a background that is nearly constant across each row but changes
 * smoothly from top to bottom (common in CAD viewport screenshots). The color
 * at the same y coordinate is a much better reference than a handful of
 * whole-image border colors: a pale part may match the background at a
 * different y while remaining distinct from the background beside it.
 *
 * Return null unless the side borders agree and the top/bottom borders fit
 * the model. This keeps the existing seed-based matte for other images and
 * for screenshots where the part occupies an image edge.
 */
export function sampleRowBackground(data, w, h) {
  if (w < 16 || h < 16) return null;
  const strip = Math.min(4, Math.floor(w / 8));
  const colors = new Uint8Array(h * 3);
  let sideMismatch = 0, roughRows = 0;

  for (let y = 0; y < h; y++) {
    const left = [0, 0, 0], right = [0, 0, 0];
    for (let x = 0; x < strip; x++) {
      const lo = (y * w + x) * 4;
      const ro = (y * w + (w - 1 - x)) * 4;
      for (let c = 0; c < 3; c++) {
        left[c] += data[lo + c];
        right[c] += data[ro + c];
      }
    }
    const k = y * 3;
    for (let c = 0; c < 3; c++) {
      left[c] /= strip;
      right[c] /= strip;
      colors[k + c] = Math.round((left[c] + right[c]) / 2);
    }
    if (rgbDist(...left, ...right) > 8) sideMismatch++;
    if (y && rgbDist(colors[k], colors[k + 1], colors[k + 2],
      colors[k - 3], colors[k - 2], colors[k - 1]) > 5) roughRows++;
  }

  if (sideMismatch > h * 0.03 || roughRows > h * 0.03) return null;

  // A left/right match alone can be misleading when the interior has a
  // horizontal gradient. Check unobstructed stretches along both end rows.
  const step = Math.max(1, Math.floor(w / 64));
  let edgeSamples = 0, edgeMismatch = 0;
  for (const y of [0, h - 1]) {
    const k = y * 3;
    for (let x = 0; x < w; x += step) {
      const o = (y * w + x) * 4;
      edgeSamples++;
      if (rgbDist(data[o], data[o + 1], data[o + 2],
        colors[k], colors[k + 1], colors[k + 2]) > 8) edgeMismatch++;
    }
  }
  if (edgeMismatch > edgeSamples * 0.08) return null;
  return colors;
}

/**
 * Sample RGB colors along the 4 image borders (every BORDER_STEP px) and
 * greedily cluster them into up to MAX_SEEDS representative background
 * colors (moving average per cluster). Multiple seeds let a single flood
 * cover a whole gradient sweep (e.g. a CAD viewport fading light-gray to
 * white) instead of just one border color.
 * @param {Uint8ClampedArray} data - ImageData.data (RGBA)
 * @param {number} w
 * @param {number} h
 * @returns {number[][]} up to MAX_SEEDS colors, each [r, g, b] (ints)
 */
export function sampleBorderSeeds(data, w, h) {
  const sumR = [], sumG = [], sumB = [], count = [];

  function visit(x, y) {
    const o = (y * w + x) * 4;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    let bestK = -1, bestD = Infinity;
    for (let k = 0; k < sumR.length; k++) {
      const cr = sumR[k] / count[k], cg = sumG[k] / count[k], cb = sumB[k] / count[k];
      const d = rgbDist(r, g, b, cr, cg, cb);
      if (d < bestD) { bestD = d; bestK = k; }
    }
    if (bestK === -1 || (bestD > CLUSTER_THRESHOLD && sumR.length < MAX_SEEDS)) {
      sumR.push(r); sumG.push(g); sumB.push(b); count.push(1);
    } else {
      sumR[bestK] += r; sumG[bestK] += g; sumB[bestK] += b; count[bestK]++;
    }
  }

  for (let x = 0; x < w; x += BORDER_STEP) { visit(x, 0); visit(x, h - 1); }
  for (let y = 0; y < h; y += BORDER_STEP) { visit(0, y); visit(w - 1, y); }

  // Drop tiny clusters: a model edge touching the image border would otherwise
  // register its own color as a "background" seed and let the flood eat into
  // the model. Anything under 5% of the border samples is treated as foreground
  // noise, not background. The largest cluster always survives.
  let total = 0, maxCount = 0;
  for (let k = 0; k < count.length; k++) { total += count[k]; if (count[k] > maxCount) maxCount = count[k]; }
  const minCount = Math.min(maxCount, Math.max(2, total * 0.05));

  const seeds = [];
  for (let k = 0; k < sumR.length; k++) {
    if (count[k] < minCount) continue;
    seeds.push([
      Math.round(sumR[k] / count[k]),
      Math.round(sumG[k] / count[k]),
      Math.round(sumB[k] / count[k]),
    ]);
  }
  return seeds;
}

/**
 * Bottleneck-distance (minimax) Dijkstra via Dial's algorithm: 256 integer
 * buckets keyed by the quantized weighted-RGB distance. Multi-source — reach
 * expands simultaneously from every index in seedIdxs. Auto background matte
 * passes every border pixel as seedIdxs; magic-wand passes a single clicked
 * pixel.
 * @param {Uint8ClampedArray} data - ImageData.data (RGBA) of the source image
 * @param {number} w
 * @param {number} h
 * @param {number[][]} seeds - reference colors, each [r, g, b]
 * @param {number[]|Uint32Array} seedIdxs - pixel indices (y*w+x) to flood from
 * @param {number} capQ - max distance to explore (0..255). Beyond this reach
 *   stays 255 (treated as opaque foreground); this also bounds the flood's work.
 * @param {Uint8Array|null} rowBackground - optional RGB reference per row,
 *   from sampleRowBackground(); takes precedence over global seeds
 * @returns {Uint8Array} reach[i] = bottleneck distance from the nearest seed idx
 */
export function computeReach(data, w, h, seeds, seedIdxs, capQ, rowBackground = null) {
  const n = w * h;
  const nSeeds = seeds.length;
  const seedR = new Int32Array(nSeeds), seedG = new Int32Array(nSeeds), seedB = new Int32Array(nSeeds);
  for (let k = 0; k < nSeeds; k++) { seedR[k] = seeds[k][0]; seedG[k] = seeds[k][1]; seedB[k] = seeds[k][2]; }

  const costCache = new Int16Array(n).fill(-1);
  function cost(i) {
    const cached = costCache[i];
    if (cached !== -1) return cached;
    const o = i * 4;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    let best;
    if (rowBackground) {
      const row = ((i / w) | 0) * 3;
      best = rgbDist(r, g, b,
        rowBackground[row], rowBackground[row + 1], rowBackground[row + 2]);
    } else {
      best = Infinity;
      for (let k = 0; k < nSeeds; k++) {
        const d = rgbDist(r, g, b, seedR[k], seedG[k], seedB[k]);
        if (d < best) best = d;
      }
    }
    const q = Math.min(255, Math.round(best));
    costCache[i] = q;
    return q;
  }

  const reach = new Uint8Array(n).fill(255);
  const buckets = Array.from({ length: 256 }, () => []);

  for (let s = 0; s < seedIdxs.length; s++) {
    const i = seedIdxs[s];
    const c = cost(i);
    reach[i] = c;
    if (c <= capQ) buckets[c].push(i);
  }

  for (let r = 0; r <= capQ; r++) {
    const bucket = buckets[r];
    while (bucket.length) {
      const i = bucket.pop();
      if (reach[i] !== r) continue; // stale entry — already improved since pushed
      const x = i % w, y = (i / w) | 0;
      if (x > 0) {
        const ni = i - 1;
        const nr = Math.max(r, cost(ni));
        if (nr < reach[ni] && nr <= capQ) { reach[ni] = nr; buckets[nr].push(ni); }
      }
      if (x < w - 1) {
        const ni = i + 1;
        const nr = Math.max(r, cost(ni));
        if (nr < reach[ni] && nr <= capQ) { reach[ni] = nr; buckets[nr].push(ni); }
      }
      if (y > 0) {
        const ni = i - w;
        const nr = Math.max(r, cost(ni));
        if (nr < reach[ni] && nr <= capQ) { reach[ni] = nr; buckets[nr].push(ni); }
      }
      if (y < h - 1) {
        const ni = i + w;
        const nr = Math.max(r, cost(ni));
        if (nr < reach[ni] && nr <= capQ) { reach[ni] = nr; buckets[nr].push(ni); }
      }
    }
  }

  return reach;
}

/**
 * Turn a precomputed reach map into RGBA alpha + defringed color, written in
 * place into outData. Does no flood work, so it's cheap enough to call on
 * every tolerance-slider tick.
 * @param {Uint8ClampedArray} srcData - original image RGBA
 * @param {Uint8ClampedArray} outData - output buffer, same length as srcData
 *   (caller reuses this buffer across calls)
 * @param {Uint8Array} reach - from computeReach
 * @param {number} tol - tolerance (0..255-ish range)
 * @param {number[][]} seeds - reference colors used to defringe edge pixels
 * @param {Uint8Array|null} rowBackground - optional RGB reference per row
 */
export function applyMatte(srcData, outData, reach, tol, seeds, rowBackground = null) {
  const tolLo = 0.65 * tol;
  const tolHi = Math.min(255, 1.35 * tol);
  const span = tolHi - tolLo;
  const nSeeds = seeds.length;
  const n = reach.length;
  const rowWidth = rowBackground ? n / (rowBackground.length / 3) : 0;

  for (let p = 0; p < n; p++) {
    const o = p * 4;
    const r = reach[p];

    let rampA;
    if (r <= tolLo) rampA = 0;
    else if (r >= tolHi) rampA = 255;
    else {
      const u = (r - tolLo) / span;
      const s = u * u * (3 - 2 * u); // smoothstep
      rampA = Math.round(255 * s);
    }

    const srcA = srcData[o + 3];
    const outA = Math.min(srcA, rampA);

    if (outA === 0 || outA === 255 || (!rowBackground && nSeeds === 0)) {
      outData[o] = srcData[o];
      outData[o + 1] = srcData[o + 1];
      outData[o + 2] = srcData[o + 2];
      outData[o + 3] = outA;
      continue;
    }

    // Defringe: partially-transparent edge pixels carry a blend of
    // foreground and background color; undo that blend so copy/paste
    // targets don't show a gray halo.
    const cr = srcData[o], cg = srcData[o + 1], cb = srcData[o + 2];
    let br, bg, bb;
    if (rowBackground) {
      const row = ((p / rowWidth) | 0) * 3;
      br = rowBackground[row];
      bg = rowBackground[row + 1];
      bb = rowBackground[row + 2];
    } else {
      let bestK = 0, bestD = Infinity;
      for (let k = 0; k < nSeeds; k++) {
        const d = rgbDist(cr, cg, cb, seeds[k][0], seeds[k][1], seeds[k][2]);
        if (d < bestD) { bestD = d; bestK = k; }
      }
      br = seeds[bestK][0];
      bg = seeds[bestK][1];
      bb = seeds[bestK][2];
    }

    const a = outA / 255;
    const inv = 1 - a;
    outData[o] = Math.max(0, Math.min(255, (cr - inv * br) / a));
    outData[o + 1] = Math.max(0, Math.min(255, (cg - inv * bg) / a));
    outData[o + 2] = Math.max(0, Math.min(255, (cb - inv * bb) / a));
    outData[o + 3] = outA;
  }
}

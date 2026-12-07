// ===== Photo background refinement (GrabCut on top of the flood matte) =====
// The bottleneck flood in matte.js is ideal for CAD screenshots, whose
// background is flat or a smooth gradient. On a photo of a part lying on a
// textured surface (carpet, wood, fabric) the texture's own edges stop the
// flood, leaving dark specks and a halo of shadowed background around the part.
//
// refineMatte() fixes that with GrabCut: two colour models (Gaussian mixtures)
// learnt from "surely background" and "probably part" pixels, and a min-cut
// that labels every pixel while preferring cuts along strong image edges.
// Safeguards learnt from real photos:
//  - the flood's confident result is a hard constraint (never part)
//  - pixels deeper than a band from the background are hard "part", so dark
//    shadows inside a pocket cannot be cut out just because they resemble
//    dark background
//  - the flood's reach map adds part evidence where it saw a real edge
//  - small islands are dropped, enclosed holes filled, and a closing pass
//    refills narrow notches (a dark cable lying across the part)
// Pure pixel code: no DOM, no dependencies. Large images run at a reduced
// working resolution and the mask is scaled back up.

import { sampleBorderSeeds, computeReach } from './matte.js';

const MAX_WORK_PX = 320000; // working resolution cap — keeps a run near 1 s
const GMM_K_BG = 5, GMM_K_FG = 8;
const GAMMA = 50;           // edge-smoothness weight
const REACH_PRIOR = 10;     // weight of the flood's own edge evidence
const ITERATIONS = 3;
const SAMPLE_CAP = 20000;   // pixels per colour model fit

function rgbDist(a, o, p) {
  const dr = a[o] - a[p], dg = a[o + 1] - a[p + 1], db = a[o + 2] - a[p + 2];
  return Math.sqrt((2 * dr * dr + 4 * dg * dg + 3 * db * db) / 9);
}

/**
 * True when the image border looks like a textured photo background rather
 * than a CAD viewport. Measures the mean colour step between pixels `step`
 * apart along 8 lines (each side at two insets). The step grows with image
 * size so a high-resolution photo, whose texture spans more pixels, scores
 * like a small one. CAD backgrounds score 0-4; carpet/fabric photos ~10-20.
 * A part touching one or two sides raises only those lines, so at least 6 of
 * 8 must be rough.
 */
export function isTexturedBorder(data, w, h) {
  if (w < 32 || h < 32) return false;
  const step = Math.max(1, Math.round(Math.min(w, h) / 420));
  const scores = [];
  for (const inset of [step, 3 * step]) {
    const lines = [
      [(i) => (inset * w + i) * 4, w],
      [(i) => ((h - 1 - inset) * w + i) * 4, w],
      [(i) => (i * w + inset) * 4, h],
      [(i) => (i * w + w - 1 - inset) * 4, h],
    ];
    for (const [at, len] of lines) {
      let s = 0, c = 0;
      for (let i = 0; i + step < len; i += step) { s += rgbDist(data, at(i), at(i + step)); c++; }
      scores.push(c ? s / c : 0);
    }
  }
  scores.sort((a, b) => a - b);
  return scores[2] >= 6;
}

// ---------- Boykov–Kolmogorov max-flow on a fixed grid graph ----------
const NONE = -1, TERMINAL = -2, ORPHAN = -3;

// Arc topology (8-neighbourhood) is identical for every iteration, so it is
// built once; each iteration only refills capacities.
function buildGrid(w, h) {
  const n = w * h;
  const NB = [[1, 0, 1], [0, 1, 1], [1, 1, Math.SQRT2], [-1, 1, Math.SQRT2]];
  let m = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (const [dx, dy] of NB) {
    const X = x + dx, Y = y + dy;
    if (X >= 0 && X < w && Y < h) m += 2;
  }
  const first = new Int32Array(n).fill(-1), next = new Int32Array(m), to = new Int32Array(m);
  const pairI = new Int32Array(m / 2), pairJ = new Int32Array(m / 2), pairD = new Float32Array(m / 2);
  let a = 0, p = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (const [dx, dy, dd] of NB) {
    const X = x + dx, Y = y + dy;
    if (X < 0 || X >= w || Y >= h) continue;
    const i = y * w + x, j = Y * w + X;
    to[a] = j; next[a] = first[i]; first[i] = a; a++;
    to[a] = i; next[a] = first[j]; first[j] = a; a++;
    pairI[p] = i; pairJ[p] = j; pairD[p] = dd; p++;
  }
  return { n, m, first, next, to, pairI, pairJ, pairD, rcap: new Float64Array(m), tr: new Float64Array(n) };
}

// Returns Uint8Array: 1 = source side (part), 0 = sink side (background).
function maxflow(g) {
  const { n, first, next, to, rcap, tr } = g;
  const parent = new Int32Array(n).fill(NONE), isSink = new Uint8Array(n);
  const ts = new Int32Array(n), dist = new Int32Array(n), inQ = new Uint8Array(n);
  let Q = [], qh = 0;
  const activate = (i) => { if (!inQ[i]) { inQ[i] = 1; Q.push(i); } };
  for (let i = 0; i < n; i++) {
    if (tr[i] !== 0) { isSink[i] = tr[i] < 0 ? 1 : 0; parent[i] = TERMINAL; dist[i] = 1; activate(i); }
  }
  let time = 0, cur = -1, orphans = [];
  for (;;) {
    let i = cur, a = -1;
    if (i < 0 || parent[i] === NONE) {
      i = -1;
      while (qh < Q.length) { const k = Q[qh++]; inQ[k] = 0; if (parent[k] !== NONE) { i = k; break; } }
      if (qh > 65536) { Q = Q.slice(qh); qh = 0; }
      if (i < 0) break;
    }
    // grow the search tree from i
    if (!isSink[i]) {
      for (let e = first[i]; e >= 0; e = next[e]) if (rcap[e] > 0) {
        const j = to[e];
        if (parent[j] === NONE) { isSink[j] = 0; parent[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; activate(j); }
        else if (isSink[j]) { a = e; break; }
        else if (ts[j] <= ts[i] && dist[j] > dist[i]) { parent[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; }
      }
    } else {
      for (let e = first[i]; e >= 0; e = next[e]) if (rcap[e ^ 1] > 0) {
        const j = to[e];
        if (parent[j] === NONE) { isSink[j] = 1; parent[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; activate(j); }
        else if (!isSink[j]) { a = e ^ 1; break; }
        else if (ts[j] <= ts[i] && dist[j] > dist[i]) { parent[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; }
      }
    }
    time++;
    if (a < 0) { cur = -1; continue; }
    cur = i;

    // augment along source tree → a → sink tree
    let b = rcap[a], k, p;
    for (k = to[a ^ 1]; (p = parent[k]) !== TERMINAL; k = to[p]) b = Math.min(b, rcap[p ^ 1]);
    b = Math.min(b, tr[k]);
    for (k = to[a]; (p = parent[k]) !== TERMINAL; k = to[p]) b = Math.min(b, rcap[p]);
    b = Math.min(b, -tr[k]);
    rcap[a ^ 1] += b; rcap[a] -= b;
    for (k = to[a ^ 1]; (p = parent[k]) !== TERMINAL; k = to[p]) {
      rcap[p] += b; rcap[p ^ 1] -= b;
      if (rcap[p ^ 1] <= 0) { parent[k] = ORPHAN; orphans.push(k); }
    }
    tr[k] -= b; if (tr[k] <= 0) { parent[k] = ORPHAN; orphans.push(k); }
    for (k = to[a]; (p = parent[k]) !== TERMINAL; k = to[p]) {
      rcap[p ^ 1] += b; rcap[p] -= b;
      if (rcap[p] <= 0) { parent[k] = ORPHAN; orphans.push(k); }
    }
    tr[k] += b; if (tr[k] >= 0) { parent[k] = ORPHAN; orphans.push(k); }

    // adopt orphans (or free them)
    for (let oi = 0; oi < orphans.length; oi++) {
      const o = orphans[oi], sink = isSink[o];
      let dMin = Infinity, aMin = NONE;
      for (let e = first[o]; e >= 0; e = next[e]) {
        if ((sink ? rcap[e] : rcap[e ^ 1]) <= 0) continue;
        let j = to[e];
        if (isSink[j] !== sink || parent[j] === NONE) continue;
        let d = 0;
        for (;;) {
          if (ts[j] === time) { d += dist[j]; break; }
          const pa = parent[j]; d++;
          if (pa === TERMINAL) { ts[j] = time; dist[j] = 1; break; }
          if (pa === ORPHAN || pa === NONE) { d = Infinity; break; }
          j = to[pa];
        }
        if (d < Infinity) {
          if (d < dMin) { aMin = e; dMin = d; }
          for (j = to[e]; ts[j] !== time; j = to[parent[j]]) { ts[j] = time; dist[j] = d--; }
        }
      }
      if (aMin !== NONE) { parent[o] = aMin; ts[o] = time; dist[o] = dMin + 1; continue; }
      parent[o] = NONE;
      for (let e = first[o]; e >= 0; e = next[e]) {
        const j = to[e], pa = parent[j];
        if (isSink[j] !== sink || pa === NONE) continue;
        if (sink ? rcap[e] > 0 : rcap[e ^ 1] > 0) activate(j);
        if (pa !== TERMINAL && pa !== ORPHAN && to[pa] === o) { parent[j] = ORPHAN; orphans.push(j); }
      }
    }
    orphans = [];
  }
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) fg[i] = parent[i] !== NONE && !isSink[i] ? 1 : 0;
  return fg;
}

// ---------- Gaussian mixture colour model ----------
function fitGMM(src, idxs, K) {
  const N = idxs.length, X = new Float64Array(N * 3);
  for (let t = 0; t < N; t++) { const o = idxs[t] * 4; X[t * 3] = src[o]; X[t * 3 + 1] = src[o + 1]; X[t * 3 + 2] = src[o + 2]; }
  if (N === 0) return [];
  // init centres at luminance quantiles, then a few k-means rounds
  const order = Array.from({ length: N }, (_, t) => t)
    .sort((u, v) => (X[u * 3] + X[u * 3 + 1] + X[u * 3 + 2]) - (X[v * 3] + X[v * 3 + 1] + X[v * 3 + 2]));
  const C = [];
  for (let k = 0; k < K; k++) { const t = order[Math.floor((k + 0.5) * N / K)]; C.push([X[t * 3], X[t * 3 + 1], X[t * 3 + 2]]); }
  const lab = new Int32Array(N);
  for (let it = 0; it < 6; it++) {
    const S = C.map(() => [0, 0, 0, 0]);
    for (let t = 0; t < N; t++) {
      let best = 0, bd = Infinity;
      for (let k = 0; k < K; k++) {
        const d = (X[t * 3] - C[k][0]) ** 2 + (X[t * 3 + 1] - C[k][1]) ** 2 + (X[t * 3 + 2] - C[k][2]) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      lab[t] = best;
      const s = S[best]; s[0] += X[t * 3]; s[1] += X[t * 3 + 1]; s[2] += X[t * 3 + 2]; s[3]++;
    }
    for (let k = 0; k < K; k++) if (S[k][3]) C[k] = [S[k][0] / S[k][3], S[k][1] / S[k][3], S[k][2] / S[k][3]];
  }
  const comps = [];
  for (let k = 0; k < K; k++) {
    let cnt = 0; const m = [0, 0, 0], c = new Float64Array(9);
    for (let t = 0; t < N; t++) if (lab[t] === k) { cnt++; m[0] += X[t * 3]; m[1] += X[t * 3 + 1]; m[2] += X[t * 3 + 2]; }
    if (cnt < 4) continue;
    m[0] /= cnt; m[1] /= cnt; m[2] /= cnt;
    for (let t = 0; t < N; t++) if (lab[t] === k) {
      const d0 = X[t * 3] - m[0], d1 = X[t * 3 + 1] - m[1], d2 = X[t * 3 + 2] - m[2];
      c[0] += d0 * d0; c[1] += d0 * d1; c[2] += d0 * d2; c[4] += d1 * d1; c[5] += d1 * d2; c[8] += d2 * d2;
    }
    c[3] = c[1]; c[6] = c[2]; c[7] = c[5];
    for (let r = 0; r < 9; r++) c[r] /= cnt;
    c[0] += 4; c[4] += 4; c[8] += 4; // floor for sensor noise / JPEG blocks
    const det = c[0] * (c[4] * c[8] - c[5] * c[7]) - c[1] * (c[3] * c[8] - c[5] * c[6]) + c[2] * (c[3] * c[7] - c[4] * c[6]);
    const inv = [
      (c[4] * c[8] - c[5] * c[7]) / det, (c[2] * c[7] - c[1] * c[8]) / det, (c[1] * c[5] - c[2] * c[4]) / det,
      (c[5] * c[6] - c[3] * c[8]) / det, (c[0] * c[8] - c[2] * c[6]) / det, (c[2] * c[3] - c[0] * c[5]) / det,
      (c[3] * c[7] - c[4] * c[6]) / det, (c[1] * c[6] - c[0] * c[7]) / det, (c[0] * c[4] - c[1] * c[3]) / det];
    comps.push({ m, inv, lognorm: Math.log(cnt / N) - 0.5 * Math.log(det) });
  }
  return comps;
}

// negative log-likelihood of a colour under a mixture
function nll(comps, r, g, b) {
  let best = -Infinity;
  const ls = new Float64Array(comps.length);
  for (let k = 0; k < comps.length; k++) {
    const q = comps[k], I = q.inv;
    const d0 = r - q.m[0], d1 = g - q.m[1], d2 = b - q.m[2];
    const md = d0 * (I[0] * d0 + I[1] * d1 + I[2] * d2) + d1 * (I[3] * d0 + I[4] * d1 + I[5] * d2) + d2 * (I[6] * d0 + I[7] * d1 + I[8] * d2);
    ls[k] = q.lognorm - 0.5 * md;
    if (ls[k] > best) best = ls[k];
  }
  let sum = 0;
  for (let k = 0; k < ls.length; k++) sum += Math.exp(ls[k] - best);
  return -(best + Math.log(sum));
}

// ---------- mask helpers ----------
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];

function components(mask, val, w, h) {
  const n = w * h, lab = new Int32Array(n).fill(-1), sizes = [], st = [];
  for (let s = 0; s < n; s++) {
    if (mask[s] !== val || lab[s] >= 0) continue;
    const id = sizes.length; let size = 0;
    lab[s] = id; st.push(s);
    while (st.length) {
      const p = st.pop(); size++;
      const x = p % w, y = (p / w) | 0;
      for (const [dx, dy] of N4) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const q = Y * w + X;
        if (mask[q] === val && lab[q] < 0) { lab[q] = id; st.push(q); }
      }
    }
    sizes.push(size);
  }
  return { lab, sizes };
}

// BFS distance (8-neighbour steps) from every pixel where seed(i) is true
function bfsDistance(w, h, seed, neighbours8) {
  const n = w * h, d = new Int32Array(n).fill(0x3fffffff), q = new Int32Array(n);
  let tail = 0;
  for (let i = 0; i < n; i++) if (seed(i)) { d[i] = 0; q[tail++] = i; }
  for (let head = 0; head < tail; head++) {
    const p = q[head], x = p % w, y = (p / w) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      if (!neighbours8 && dx && dy) continue;
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
      const r = Y * w + X;
      if (d[r] > d[p] + 1) { d[r] = d[p] + 1; q[tail++] = r; }
    }
  }
  return d;
}

function isBorder(i, w, n) { return i < w || i >= n - w || i % w === 0 || i % w === w - 1; }

// ---------- core: one resolution ----------
// src: RGBA, reach: flood bottleneck map at the same resolution, tol: flood tolerance.
// Returns Uint8Array 0/1 part mask.
function segment(src, w, h, reach, tol) {
  const n = w * h;
  const sureBG = (i) => reach[i] <= 0.65 * tol;   // the flood is certain
  const maybeBG = (i) => reach[i] <= 1.35 * tol;  // the flood would at least fade it

  const hardBG = new Uint8Array(n);
  for (let i = 0; i < n; i++) hardBG[i] = sureBG(i) ? 1 : 0;
  // deeper than BAND px from anything background-like → certainly part
  const band = Math.max(8, Math.round(0.035 * Math.min(w, h)));
  const depth = bfsDistance(w, h, maybeBG, false);

  let fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) fg[i] = hardBG[i] ? 0 : 1;

  const g = buildGrid(w, h);
  // edge weights depend only on the image: compute once
  let sumSq = 0;
  const P = g.pairI.length, diff = new Float32Array(P);
  for (let p = 0; p < P; p++) {
    const o = g.pairI[p] * 4, q = g.pairJ[p] * 4;
    diff[p] = (src[o] - src[q]) ** 2 + (src[o + 1] - src[q + 1]) ** 2 + (src[o + 2] - src[q + 2]) ** 2;
    sumSq += diff[p];
  }
  const beta = P ? 1 / (2 * Math.max(1e-6, sumSq / P)) : 0;
  const edgeW = new Float64Array(P);
  for (let p = 0; p < P; p++) edgeW[p] = Math.round(100 * GAMMA / g.pairD[p] * Math.exp(-beta * diff[p]));

  const sample = (want) => {
    let count = 0;
    for (let i = 0; i < n; i++) if (fg[i] === want) count++;
    const step = Math.max(1, Math.floor(count / SAMPLE_CAP)), out = [];
    for (let i = 0, c = 0; i < n; i++) if (fg[i] === want && (c++ % step) === 0) out.push(i);
    return out;
  };

  for (let iter = 0; iter < ITERATIONS; iter++) {
    const fgIdx = sample(1), bgIdx = sample(0);
    if (!fgIdx.length || !bgIdx.length) break;
    const gF = fitGMM(src, fgIdx, GMM_K_FG), gB = fitGMM(src, bgIdx, GMM_K_BG);
    for (let i = 0; i < n; i++) {
      if (hardBG[i]) { g.tr[i] = -1e9; continue; }
      if (depth[i] > band) { g.tr[i] = 1e9; continue; }
      const o = i * 4;
      const prior = REACH_PRIOR * Math.max(0, Math.min(2, (reach[i] - 1.35 * tol) / tol));
      g.tr[i] = Math.round(100 * (nll(gB, src[o], src[o + 1], src[o + 2]) - nll(gF, src[o], src[o + 1], src[o + 2]) + prior));
    }
    for (let p = 0; p < P; p++) { g.rcap[2 * p] = edgeW[p]; g.rcap[2 * p + 1] = edgeW[p]; }
    fg = maxflow(g);
  }

  // drop specks: part components smaller than 2% of the largest
  {
    const { lab, sizes } = components(fg, 1, w, h);
    const big = sizes.length ? Math.max(...sizes) : 0;
    for (let i = 0; i < n; i++) if (fg[i] && sizes[lab[i]] < 0.02 * big) fg[i] = 0;
  }
  // closing: refill narrow notches the cut tore into the part (a dark cable
  // lying across it). Outside the image counts as background so the part is
  // never welded to the frame.
  {
    const r = Math.max(6, Math.round(0.04 * Math.min(w, h)));
    const toPart = bfsDistance(w, h, (i) => fg[i] === 1, true);
    const toGap = bfsDistance(w, h, (i) => toPart[i] > r || isBorder(i, w, n), true);
    for (let i = 0; i < n; i++) if (!fg[i] && toGap[i] > r) fg[i] = 1;
  }
  // fill enclosed holes: background regions that never reach the image border
  {
    const { lab, sizes } = components(fg, 0, w, h);
    const open = new Uint8Array(sizes.length);
    for (let i = 0; i < n; i++) if (!fg[i] && isBorder(i, w, n)) open[lab[i]] = 1;
    for (let i = 0; i < n; i++) if (!fg[i] && !open[lab[i]]) fg[i] = 1;
  }
  return fg;
}

function downscale(src, w, h, f) {
  const sw = Math.max(1, Math.floor(w / f)), sh = Math.max(1, Math.floor(h / f));
  const out = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let r = 0, g = 0, b = 0, c = 0;
    for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
      const X = x * f + dx, Y = y * f + dy;
      if (X >= w || Y >= h) continue;
      const o = (Y * w + X) * 4; r += src[o]; g += src[o + 1]; b += src[o + 2]; c++;
    }
    const o = (y * sw + x) * 4;
    out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = 255;
  }
  return { data: out, w: sw, h: sh };
}

/**
 * Refine the auto background matte of a photo. Returns a full-resolution
 * alpha map (0 = background, 255 = part, soft 1-2 px edge).
 * @param {Uint8ClampedArray} src - RGBA of the source image
 * @param {number} w
 * @param {number} h
 * @param {Uint8Array} reach - full-resolution flood map from computeReach
 *   (border seeds, capQ ≥ 1.35 × the slider maximum)
 * @param {number} tol - current tolerance slider value
 */
export function refineMatte(src, w, h, reach, tol) {
  const n = w * h;
  const f = Math.max(1, Math.ceil(Math.sqrt(n / MAX_WORK_PX)));
  const alpha = new Uint8Array(n);

  if (f === 1) {
    const fg = segment(src, w, h, reach, tol);
    // 3×3 average → 1 px soft edge
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        s += fg[Y * w + X]; c++;
      }
      alpha[y * w + x] = Math.round(255 * s / c);
    }
    return alpha;
  }

  const small = downscale(src, w, h, f);
  const seeds = sampleBorderSeeds(small.data, small.w, small.h);
  const border = [];
  for (let x = 0; x < small.w; x++) border.push(x, (small.h - 1) * small.w + x);
  for (let y = 1; y < small.h - 1; y++) border.push(y * small.w, y * small.w + small.w - 1);
  const smallReach = computeReach(small.data, small.w, small.h, seeds, border, Math.ceil(1.35 * 96), null);
  const fg = segment(small.data, small.w, small.h, smallReach, tol);

  // bilinear upsample of the mask. Inside the blurred edge zone the
  // full-resolution flood still wins where it is certain, keeping the edge
  // crisp along clean background; fully-part pixels are left alone so the
  // flood cannot re-punch notches the closing pass refilled.
  const sw = small.w, sh = small.h;
  for (let y = 0; y < h; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) / f - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(sh - 1, y0 + 1), ay = fy - y0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) / f - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(sw - 1, x0 + 1), ax = fx - x0;
      const v = (fg[y0 * sw + x0] * (1 - ax) + fg[y0 * sw + x1] * ax) * (1 - ay)
              + (fg[y1 * sw + x0] * (1 - ax) + fg[y1 * sw + x1] * ax) * ay;
      alpha[i] = v < 1 && reach[i] <= 0.65 * tol ? 0 : Math.round(255 * v);
    }
  }
  return alpha;
}

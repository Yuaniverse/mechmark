// ===== Break-line shorten (折斷縮短) =====
// Drag a band across a long/tall image and that band is cut out for real —
// not a drawn line: the two remaining halves are clipped along a zigzag or
// wavy seam, slid together, and re-composited into a NEW (smaller) base
// image with a small transparent gap between the two cut edges (Snagit
// cut-out style). No scene object is created; the whole thing is one image
// mutation + one undo step. Structure mirrors crop.js (also image-mutating,
// no `type` handler).

import * as style from '../style.js';

const GAP = 12;         // world px of transparent gap left between the two cut edges
const AMP = 6;           // designed curve amplitude (world px); auto-shrinks for thin bands
const PERIOD = { zigzag: 24, wavy: 36 }; // world px per repeat, one style each
const MIN_SHRINK = 4;    // curve must still clear this much room inside the band after the gap

// 'h' band (dragged mostly vertically) removes a full-width horizontal strip
// and shortens the image's HEIGHT; 'v' band shortens the WIDTH. Every helper
// below is written once in terms of an abstract (u, v) curve — u runs along
// the cut (the long axis), v is the perpendicular wobble — and `toXY` is the
// only place that maps u/v back onto x/y for the chosen axis. This is the
// "small transpose helper" that lets one code path serve both axes.
function toXY(axis, u, v) { return axis === 'h' ? { x: u, y: v } : { x: v, y: u }; }

// Deterministic cut curve, sampled from one period before the image edge to
// one period past it (so the wobble is already "at rest" outside the visible
// band — no half-drawn tooth at the crop edge). `amp` is the actual (possibly
// auto-shrunk) amplitude to use, in world px.
function cutPath(mode, L, amp) {
  const period = PERIOD[mode] || PERIOD.zigzag;
  const M = period;
  const pts = [];
  if (mode === 'zigzag') {
    const half = period / 2;
    let sign = 1;
    for (let u = -M; u < L + M - 1e-6; u += half) { pts.push({ u, v: sign * amp }); sign = -sign; }
    pts.push({ u: L + M, v: sign * amp }); // final vertex, past the far margin
  } else {
    for (let u = -M; u < L + M - 1e-6; u += 2) pts.push({ u, v: amp * Math.sin((2 * Math.PI * u) / period) });
    pts.push({ u: L + M, v: amp * Math.sin((2 * Math.PI * (L + M)) / period) });
  }
  return pts;
}

// Map an abstract (u, v) point list onto world (x, y), offsetting v by `base`
// (the curve's centreline in the perpendicular axis).
function curvePoints(pts, axis, base) {
  return pts.map((pt) => toXY(axis, pt.u, base + pt.v));
}

function strokePath(ctx, pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.stroke();
}

// Clip to the region bounded by the cut curve on one side and a straight
// edge (`cornerNear`..`cornerFar`, one image-length past the real edge) on
// the other, then leave the clip active for the caller's drawImage.
function clipToCurve(ctx, curvePts, cornerFar, cornerNear) {
  ctx.beginPath();
  ctx.moveTo(curvePts[0].x, curvePts[0].y);
  for (let i = 1; i < curvePts.length; i++) ctx.lineTo(curvePts[i].x, curvePts[i].y);
  ctx.lineTo(cornerFar.x, cornerFar.y);
  ctx.lineTo(cornerNear.x, cornerNear.y);
  ctx.closePath();
  ctx.clip();
}

// Effective curve amplitude for a band of width R: shrinks below the design
// AMP so a thin band still leaves MIN_SHRINK px of straight room once the gap
// is carved out; never negative (caller checks the < 2 no-op case).
function ampFor(R) { return Math.min(AMP, Math.floor((R - GAP - MIN_SHRINK) / 2)); }

function doBreak(env, band, mode) {
  const scene = env.scene;
  if (!scene.baseImage) return; // nothing to break without a captured image
  const { w: iw, h: ih } = scene.imageSize;
  const axis = band.axis;
  const bandDim = axis === 'h' ? ih : iw; // extent along the band (perpendicular) axis
  const L = axis === 'h' ? iw : ih;       // extent along the cut curve
  const p1 = axis === 'h' ? band.a.y : band.a.x;
  const p2 = axis === 'h' ? band.b.y : band.b.x;
  const lo = Math.round(Math.max(0, Math.min(bandDim, Math.min(p1, p2))));
  const hi = Math.round(Math.max(0, Math.min(bandDim, Math.max(p1, p2))));
  const R = hi - lo;

  const A = ampFor(R);
  if (A < 2) return; // band too narrow for even a shrunk curve + gap

  const dShift = -(R - 2 * A - GAP); // how far the far side slides toward the near side
  const newBandDim = bandDim + dShift;
  if (newBandDim < 4) return; // degenerate result

  const period = PERIOD[mode] || PERIOD.zigzag;
  const M = period;
  // One shared point list feeds both clip passes AND the stroke pass below —
  // guarantees the seam lines up pixel-for-pixel with the clip edges.
  const pts = cutPath(mode, L, A);
  const curveT = curvePoints(pts, axis, lo + A); // near-side cut edge
  const curveB = curvePoints(pts, axis, hi - A); // far-side cut edge (pre-shift)

  const newW = axis === 'h' ? iw : newBandDim;
  const newH = axis === 'h' ? newBandDim : ih;
  const cv = document.createElement('canvas');
  cv.width = newW; cv.height = newH;
  const cctx = cv.getContext('2d');

  // Pass 1 (near side): keep everything up to the curve; unclipped area of
  // the canvas (the far side + the gap) is left fully transparent.
  cctx.save();
  clipToCurve(cctx, curveT, toXY(axis, L + M, -10), toXY(axis, -M, -10));
  cctx.drawImage(scene.baseImage, 0, 0);
  cctx.restore();

  // Pass 2 (far side): translate the whole draw (clip + image together) by
  // dShift so the far side slides toward the near side. After the shift,
  // curveB + dShift == curveT + GAP exactly (by construction of dShift) —
  // the two cut edges end up GAP world px apart, parallel and congruent.
  cctx.save();
  const shift = axis === 'h' ? { x: 0, y: dShift } : { x: dShift, y: 0 };
  cctx.translate(shift.x, shift.y);
  clipToCurve(cctx, curveB, toXY(axis, L + M, bandDim + 10), toXY(axis, -M, bandDim + 10));
  cctx.drawImage(scene.baseImage, 0, 0);
  cctx.restore();

  // Pass 3: fuse the seam with a thin stroke along both final cut edges
  // (current style colour, dimension line width — same convention as
  // revcloud/linear for anything drawn baked into the exported image).
  cctx.save();
  cctx.strokeStyle = style.current.color;
  cctx.lineWidth = Math.max(1, style.current.dimLineWidth);
  cctx.lineJoin = 'round';
  cctx.lineCap = 'round';
  strokePath(cctx, curvePoints(pts, axis, lo + A));
  strokePath(cctx, curvePoints(pts, axis, lo + A + GAP));
  cctx.restore();

  scene.commit(); // snapshot BEFORE any mutation — one undo step restores everything

  const dx = axis === 'h' ? 0 : dShift;
  const dy = axis === 'h' ? dShift : 0;
  const removeIds = [];
  for (const o of scene.objects) {
    const t = env.typeFor(o.kind);
    const b = t?.bounds?.(o);
    if (!b) continue; // unknown kind — leave untouched rather than guess
    const beyond = axis === 'h' ? b.minY >= hi : b.minX >= hi;
    const inside = axis === 'h' ? (b.minY >= lo && b.maxY <= hi) : (b.minX >= lo && b.maxX <= hi);
    if (inside) removeIds.push(o.id);      // fully inside the removed band
    else if (beyond) t.translate?.(o, dx, dy); // fully past the band — follows the far side
    // straddling the band edge, or entirely before it — left alone
  }
  if (removeIds.length) scene.remove(removeIds); // batched: avoid mutating scene.objects mid-loop

  scene.setImage(cv, newW, newH, true); // hasAlpha=true — the gap is real transparency
  // The near side didn't move, so unlike crop there's nothing to re-pan for.
  env.requestRender();
  env.setTool('select');
}

// ---- creation state machine ----
let st = null;
const reset = () => { st = null; };

export const tool = {
  reset,
  mode: 'zigzag', // 'zigzag' | 'wavy' — set from the crop combo's flyout in main.js
  onPointerDown(p) { st = { a: { ...p }, b: { ...p }, axis: null, axisLocked: false }; },
  onPointerMove(p) {
    if (!st) return;
    st.b = { ...p };
    if (!st.axisLocked) {
      const dx = Math.abs(st.b.x - st.a.x), dy = Math.abs(st.b.y - st.a.y);
      st.axis = dy >= dx ? 'h' : 'v'; // drag reads mostly vertical -> remove a horizontal band
    }
  },
  onPointerUp(p, env) {
    if (!st || !st.axis) { reset(); return; }
    const { a, axis } = st;
    st.b = { ...p };
    const b = st.b;
    reset();
    const dragAmt = axis === 'h' ? Math.abs(b.y - a.y) : Math.abs(b.x - a.x);
    if (dragAmt < env.px(8)) return; // too small to be an intentional break
    doBreak(env, { a, b, axis }, tool.mode);
  },
  onKeyDown(ev) {
    if (!st) return false;
    if (ev.key === 'Escape') { reset(); return true; }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      st.axis = st.axis === 'h' ? 'v' : 'h';
      st.axisLocked = true;
      return true;
    }
    return false;
  },
  drawPreview(ctx, env) {
    if (!st || !st.axis || !env.scene.baseImage) return;
    const { w: iw, h: ih } = env.scene.imageSize;
    const axis = st.axis;
    const bandDim = axis === 'h' ? ih : iw;
    const L = axis === 'h' ? iw : ih;
    const p1 = axis === 'h' ? st.a.y : st.a.x;
    const p2 = axis === 'h' ? st.b.y : st.b.x;
    const lo = Math.max(0, Math.min(bandDim, Math.min(p1, p2)));
    const hi = Math.max(0, Math.min(bandDim, Math.max(p1, p2)));
    if (hi - lo < 1) return; // nothing dragged yet

    ctx.save();
    // The band itself is the part that gets removed — dim it (crop dims the
    // opposite region, so no evenodd fill needed here).
    const rect = axis === 'h' ? { x: 0, y: lo, w: iw, h: hi - lo } : { x: lo, y: 0, w: hi - lo, h: ih };
    ctx.fillStyle = 'rgba(15,23,42,0.45)';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);

    const A = Math.max(1, Math.min(AMP, ampFor(hi - lo)));
    const pts = cutPath(tool.mode, L, A);
    ctx.strokeStyle = env.accent;
    ctx.lineWidth = env.px(1.5);
    ctx.setLineDash([env.px(5), env.px(4)]);
    strokePath(ctx, curvePoints(pts, axis, lo + A));
    strokePath(ctx, curvePoints(pts, axis, hi - A));
    ctx.restore();
  },
};

export default { id: 'breakline', icon: 'ic-breakline', label: '折斷縮短', group: 0, isDimension: false, tool };

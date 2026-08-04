// ===== Shared rendering primitives (ISO engineering drawing language) =====
// All drawing happens in WORLD space: the renderer installs a transform
// (dpr*zoom) before calling tool/type draw(). So sizes here are in world px
// and scale with zoom — which is the correct CAD behaviour. For constant
// SCREEN-size UI (handles, hit tolerance) use env.px(n) = n / zoom.
//
// This module is the single source of truth for arrows, labels, extension
// lines and the small-size two-stage degrade (PRD FR-DIM-SMALL). Every
// dimension tool MUST use these so output stays visually consistent.

import { sub, add, scale, norm, perp, dist, angleOf, fromAngle } from './geom.js';

export const FONT = "'IBM Plex Sans', system-ui, sans-serif";

// Arrow length derived from line width (README: "arrow size is derived from
// line width, not set independently"). 1.4px dim line → ~12.5px arrow.
export function arrowLen(lineWidth) {
  return 9 + lineWidth * 2.5;
}

// Layer spacing for stacked dimensions (ISO 129 baseline/parallel
// dimensioning): each successive dimension line steps outward by enough
// perpendicular clearance to keep its number clear of the previous line.
// Mirrors drawLabel's own lineH (fontSize*1.25) plus one extra GAP-sized
// (4px) margin so consecutive levels never crowd each other regardless of
// textSize. Callers pass their own fontSize — this module stays free of any
// dependency on style.js (draw.js only depends on geom.js).
export function dimStackStep(fontSize) {
  return fontSize * 1.25 + 8;
}

export function setFont(ctx, fontSize) {
  ctx.font = `${fontSize}px ${FONT}`;
}

export function measureLabel(ctx, text, fontSize) {
  setFont(ctx, fontSize);
  let w = 0;
  for (const line of String(text).split('\n')) w = Math.max(w, ctx.measureText(line).width);
  return w;
}

// Geometry-only counterparts of the drawing primitives below.  Export asks
// each object type for bounds before its final canvas exists, so these helpers
// keep the AABB calculations in step with the shapes that are actually drawn.
// A real 2D context is supplied by io.js for exact font metrics; the fallback
// is deliberately conservative for headless callers/tests.
export function labelMetrics(ctx, text, fontSize) {
  const lines = String(text).split('\n');
  let w = 0;
  if (ctx?.measureText) {
    setFont(ctx, fontSize);
    for (const line of lines) w = Math.max(w, ctx.measureText(line).width);
  } else {
    // One em per Unicode code point safely covers the engineering labels used
    // by the app (including CJK) without relying on a browser font engine.
    for (const line of lines) w = Math.max(w, Array.from(line).length * fontSize);
  }
  return { w, h: fontSize * 1.25 * lines.length };
}

export function boundsFromPoints(points, pad = 0) {
  const finite = points.filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y));
  if (!finite.length) return null;
  const xs = finite.map((p) => p.x), ys = finite.map((p) => p.y);
  return {
    minX: Math.min(...xs) - pad, minY: Math.min(...ys) - pad,
    maxX: Math.max(...xs) + pad, maxY: Math.max(...ys) + pad,
  };
}

export function unionBounds(...items) {
  const bs = items.flat(Infinity).filter(Boolean);
  if (!bs.length) return null;
  return {
    minX: Math.min(...bs.map((b) => b.minX)), minY: Math.min(...bs.map((b) => b.minY)),
    maxX: Math.max(...bs.map((b) => b.maxX)), maxY: Math.max(...bs.map((b) => b.maxY)),
  };
}

export function labelBounds(ctx, { pos, text, angle = 0, fontSize, padX = 4, padY = 2 }) {
  let a = angle;
  if (a > Math.PI / 2 || a < -Math.PI / 2) a += Math.PI;
  const m = labelMetrics(ctx, text, fontSize);
  const hw = m.w / 2 + padX, hh = m.h / 2 + padY;
  const ca = Math.abs(Math.cos(a)), sa = Math.abs(Math.sin(a));
  const ex = hw * ca + hh * sa, ey = hw * sa + hh * ca;
  return { minX: pos.x - ex, minY: pos.y - ey, maxX: pos.x + ex, maxY: pos.y + ey };
}

export function isoArrowBounds(tip, angle, size) {
  const w = size * 0.352, ca = Math.cos(angle), sa = Math.sin(angle);
  const localToWorld = (x, y) => ({ x: tip.x + x * ca - y * sa, y: tip.y + x * sa + y * ca });
  return boundsFromPoints([tip, localToWorld(-size, -w), localToWorld(-size, w)]);
}

// Exact AABB for a directed circular arc. delta may be positive or negative;
// endpoints plus every cardinal angle lying inside the sweep are considered.
export function circularArcBounds(center, radius, start, delta) {
  const tau = Math.PI * 2;
  const mod = (a) => ((a % tau) + tau) % tau;
  const inSweep = (a) => delta >= 0
    ? mod(a - start) <= delta + 1e-10
    : mod(start - a) <= -delta + 1e-10;
  const angles = [start, start + delta];
  for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) if (inSweep(a)) angles.push(a);
  return boundsFromPoints(angles.map((a) => add(center, fromAngle(a, radius))));
}

// Thin barbed ISO arrowhead. tip = point of the arrow, angle = direction the
// arrow points toward (radians). Proportions match the design marker.
export function drawIsoArrow(ctx, tip, angle, size, color) {
  const L = size, w = size * 0.352;
  ctx.save();
  ctx.translate(tip.x, tip.y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, 0);      // tip (the point)
  ctx.lineTo(-L, -w);    // tail top corner
  ctx.lineTo(-L, w);     // tail bottom corner (straight base -- no inward barb)
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

// Solid dot arrowhead — alternate arrow-tool head style. `size` is the same
// arrowLen(lineWidth) used for the ISO arrow so the two styles read as
// visually comparable weight.
export function drawDotHead(ctx, center, size, color) {
  ctx.beginPath();
  ctx.arc(center.x, center.y, size * 0.32, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

// The base (back centre) of an arrowhead whose tip is at `tip` and which points
// toward `angle`. Trim a shaft to this point so the line meets the flat base and
// never runs into — or stops short of — the sharp tip, at any line width.
export function arrowBase(tip, angle, size) {
  return add(tip, fromAngle(angle, -size));
}

export function strokePath(ctx, pts, { color, width, dash = null } = {}) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  ctx.setLineDash(dash || []);
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.stroke();
  ctx.restore();
}

// Extension/witness line: small gap off the measured point, overshoot past
// the dimension line (PRD FR-DIM-6). measured = the real geometry point,
// dimEnd = where the extension line meets the dimension line.
export function drawExtensionLine(ctx, measured, dimEnd, { color, width, gap = 4, overshoot = 7 } = {}) {
  const dir = norm(sub(dimEnd, measured));
  if (!isFinite(dir.x)) return;
  const start = add(measured, scale(dir, gap));
  const end = add(dimEnd, scale(dir, overshoot));
  strokePath(ctx, [start, end], { color, width });
}

// Upright, white-backed label. pos = center anchor point. angle = baseline
// rotation (radians); auto-flipped to stay upright/readable (FR-DIM-8).
// Supports multi-line. Returns the world-space oriented box for hit-testing.
export function drawLabel(ctx, { pos, text, angle = 0, fontSize, color, anchor = 'center', padX = 4, padY = 2 }) {
  let a = angle;
  if (a > Math.PI / 2 || a < -Math.PI / 2) a += Math.PI; // keep upright
  const lines = String(text).split('\n');
  setFont(ctx, fontSize);
  let w = 0;
  for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
  const lineH = fontSize * 1.25;
  const h = lineH * lines.length;
  ctx.save();
  ctx.translate(pos.x, pos.y);
  ctx.rotate(a);
  let ox = 0;
  if (anchor === 'start') ox = w / 2;
  else if (anchor === 'end') ox = -w / 2;
  ctx.translate(ox, 0);
  // white pad
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(-w / 2 - padX, -h / 2 - padY, w + padX * 2, h + padY * 2);
  // text
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], 0, -h / 2 + lineH * (i + 0.5));
  }
  ctx.restore();
  return { center: pos, w: w + padX * 2, h: h + padY * 2, angle: a };
}

// Selection handle: constant screen size (uses env.px). 8px white square,
// 1.5px accent stroke. Rotation handles (p.kind === 'rotate') render as circles.
export function drawHandle(ctx, env, p, { active = false } = {}) {
  const s = env.px(8);
  ctx.save();
  ctx.fillStyle = active ? env.accent : '#ffffff';
  ctx.strokeStyle = env.accent;
  ctx.lineWidth = env.px(1.5);
  if (p.kind === 'rotate') {
    ctx.beginPath();
    ctx.arc(p.x, p.y, s / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else {
    ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
    ctx.strokeRect(p.x - s / 2, p.y - s / 2, s, s);
  }
  ctx.restore();
}

// ===== Small-size two-stage degrade (PRD §7.3 / FR-DIM-SMALL) =====
// S = available span along the dim line between the two extension lines.
// need = textW + 2*arrowLen + padding.
//   'normal'   : arrows inside pointing outward, number centered.
//   'degrade1' : arrows flipped outside (point inward), number centered.
//   'degrade2' : arrows outside + number pulled out on a short leader.
export function computeDimStage(S, textW, aLen, pad = 6, nArrows = 2) {
  const need = textW + nArrows * aLen + pad;
  if (S >= need) return 'normal';
  if (S >= textW) return 'degrade1';
  return 'degrade2';
}

// Draw a complete linear dimension line between a and b (these are the two
// points ON the dimension line, i.e. already offset to the dim position).
// Handles all three degrade stages. labelT (offset along the axis from a) lets
// the caller place the number manually; the line extends collinearly to reach
// it. Returns { stage, labelPos } so callers can store/hit-test the number.
export function drawDimensionLine(ctx, env, { a, b, text, color, lineWidth, fontSize, dash = null, labelT = null, flip = false, ends = 'both' }) {
  const aLen = arrowLen(lineWidth);
  const S = dist(a, b);
  const dir = norm(sub(b, a));
  const ang = angleOf(dir);
  const textW = text ? measureLabel(ctx, text, fontSize) : 0;
  const center = scale(add(a, b), 0.5);
  // Single-arrow mode (ends: 'a' | 'b'): the dimension line still spans both
  // extension lines; only the chosen end carries an arrowhead.
  const atA = ends !== 'b', atB = ends !== 'a';

  // Manual label position — the number has been dragged. `labelT` is its offset
  // ALONG the dimension axis from end a; the number stays ON the dimension line,
  // and the line extends collinearly to reach it (t<0 / t>S extend past either
  // end). Arrows stay at the true ends a,b. The line follows the number ACROSS
  // the axis via `level` (changed while dragging), so no separate leader is ever
  // needed — the whole dimension travels with the number.
  if (labelT != null) {
    const t = labelT;
    const foot = add(a, scale(dir, t));
    const ext = aLen * 1.5;
    if (S >= 2 * aLen + 4) {
      // Arrows fit between the extension lines; line spans out to reach the
      // number. When flipped, the heads point inward from OUTSIDE, so run the
      // line past each end to carry them (a tail), just like the small case.
      const lo = flip && atA ? -ext : 0, hi = flip && atB ? S + ext : S;
      strokePath(ctx, [add(a, scale(dir, Math.min(lo, t))), add(a, scale(dir, Math.max(hi, t)))], { color, width: lineWidth, dash });
      if (flip) { // face-to-face: arrows point inward toward each other
        if (atA) drawIsoArrow(ctx, a, ang, aLen, color);
        if (atB) drawIsoArrow(ctx, b, angleOf(sub(a, b)), aLen, color);
      } else {    // back-to-back (default): arrows point outward toward the extension lines
        if (atA) drawIsoArrow(ctx, a, angleOf(sub(a, b)), aLen, color);
        if (atB) drawIsoArrow(ctx, b, ang, aLen, color);
      }
    } else {
      // Small dimension: arrows flip OUTSIDE the extension lines (pointing
      // inward), like the auto small-size degrade; line still runs out to the number.
      // Only extend past an end that actually carries an outside arrow.
      strokePath(ctx, [add(a, scale(dir, Math.min(atA ? -ext : 0, t))), add(a, scale(dir, Math.max(atB ? S + ext : S, t)))], { color, width: lineWidth, dash });
      if (atA) drawIsoArrow(ctx, a, ang, aLen, color);                // at a, pointing inward (+dir)
      if (atB) drawIsoArrow(ctx, b, angleOf(sub(a, b)), aLen, color); // at b, pointing inward (-dir)
    }
    if (text) drawLabel(ctx, { pos: foot, text, angle: ang, fontSize, color });
    return { stage: 'manual', labelPos: foot };
  }

  const stage = computeDimStage(S, textW, aLen, 6, ends === 'both' ? 2 : 1);

  const ext = aLen * 1.5;
  const numGap = aLen * 0.3 + 4; // gap between the b-arrow and the number
  // Arrows point OUTWARD from inside ONLY for a normal-size, un-flipped
  // dimension. Flipping the arrows — OR a dimension too small to hold inward
  // heads — puts them OUTSIDE the extension lines pointing in, and the
  // dimension line must then run PAST each end to carry them (otherwise the
  // heads float outside with no tail). Both share one rendering.
  if (stage === 'normal' && !flip) {
    strokePath(ctx, [a, b], { color, width: lineWidth, dash });
    if (atA) drawIsoArrow(ctx, a, angleOf(sub(a, b)), aLen, color); // point outward to the extension line
    if (atB) drawIsoArrow(ctx, b, ang, aLen, color);
  } else {
    const aOut = atA ? add(a, scale(dir, -ext)) : a;
    // In degrade-2 the number doesn't fit between the lines, so carry it beyond
    // the b end COLLINEAR with the dimension line (standard CAD) and run the
    // line just under the number so everything stays on one straight line.
    const bOut = stage === 'degrade2'
      ? add(b, scale(dir, ext + numGap + textW + 2))
      : (atB ? add(b, scale(dir, ext)) : b);
    strokePath(ctx, [aOut, bOut], { color, width: lineWidth, dash });
    if (atA) drawIsoArrow(ctx, a, ang, aLen, color);                // outside, pointing inward (+dir)
    if (atB) drawIsoArrow(ctx, b, angleOf(sub(a, b)), aLen, color); // outside, pointing inward (-dir)
  }

  let labelPos = center;
  if (stage === 'degrade2') {
    // number centred just past the b end, aligned with the dimension line
    labelPos = add(b, scale(dir, ext + numGap + textW / 2));
  }
  if (text) drawLabel(ctx, { pos: labelPos, text, angle: ang, fontSize, color });
  return { stage, labelPos };
}

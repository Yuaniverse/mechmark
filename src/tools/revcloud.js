// ===== Revision cloud mark (marks group) =====
// Drag a bounding box like rect.js; the outline is drawn as a chain of small
// outward-bulging arcs ("scalloped" cloud) around the box perimeter instead
// of a straight rectangle. Structure mirrors rect.js as closely as possible.

import { dist, distToSegment } from '../geom.js';
import { snapPoint, drawGuides } from '../snap.js';
import * as style from '../style.js';

// Normalized {x,y,w,h} with positive w/h.
function norm(o) {
  return { x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) };
}
function corners(o) {
  const n = norm(o);
  return [
    { id: 'nw', x: n.x, y: n.y },
    { id: 'ne', x: n.x + n.w, y: n.y },
    { id: 'se', x: n.x + n.w, y: n.y + n.h },
    { id: 'sw', x: n.x, y: n.y + n.h },
  ];
}
function edges(o) {
  const c = corners(o);
  return [[c[0], c[1]], [c[1], c[2]], [c[2], c[3]], [c[3], c[0]]];
}

// Build the scalloped cloud outline as a single Path2D-like sequence on ctx.
// Traversal order is clockwise (nw->ne->se->sw->nw). For a chord p0->p1 taken
// in this traversal order, drawing the arc with the *default* sweep
// direction (anticlockwise=false, from atan2(p0-mid) to atan2(p1-mid)) always
// bulges away from the rectangle's interior — this falls directly out of the
// fact that p0-mid = -(p1-mid) (opposite vectors, since mid is their
// midpoint), so the "increasing angle" arc from angle(p0-mid) sweeps through
// angle(p0-mid) + 90 deg, which — for every one of the four edges in this
// clockwise traversal — always points outward. (Verified by construction for
// all 4 edges; see accompanying self-check script.) No per-edge special
// casing or cross-product sign test is needed.
function cloudPath(ctx, o) {
  const n = norm(o);
  const arcLen = Math.max(1e-3, Math.abs(o.arc) || 22);
  const c = [
    { x: n.x, y: n.y },
    { x: n.x + n.w, y: n.y },
    { x: n.x + n.w, y: n.y + n.h },
    { x: n.x, y: n.y + n.h },
  ];
  const es = [[c[0], c[1]], [c[1], c[2]], [c[2], c[3]], [c[3], c[0]]];
  ctx.beginPath();
  let started = false;
  for (const [a, b] of es) {
    const L = dist(a, b);
    const segs = Math.max(1, Math.round(L / arcLen));
    for (let i = 0; i < segs; i++) {
      const t0 = i / segs, t1 = (i + 1) / segs;
      const p0 = { x: a.x + (b.x - a.x) * t0, y: a.y + (b.y - a.y) * t0 };
      const p1 = { x: a.x + (b.x - a.x) * t1, y: a.y + (b.y - a.y) * t1 };
      if (!started) { ctx.moveTo(p0.x, p0.y); started = true; }
      const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
      const r = dist(p0, p1) / 2;
      if (r < 1e-6) { ctx.lineTo(p1.x, p1.y); continue; }
      const a0 = Math.atan2(p0.y - my, p0.x - mx);
      const a1 = Math.atan2(p1.y - my, p1.x - mx);
      ctx.arc(mx, my, r, a0, a1, false);
    }
  }
  ctx.closePath();
}

function render(ctx, o) {
  const lw = o.style.lineWidth;
  ctx.save();
  cloudPath(ctx, o);
  const fill = style.fillStyleFor(o.style.fillColor, o.style.fillAlpha);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  ctx.strokeStyle = o.style.color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash(style.dashFor(o.style.lineStyle, lw) || []);
  ctx.stroke();
  ctx.restore();
}

export const type = {
  draw(ctx, o) { render(ctx, o); },
  bounds(o) {
    const n = norm(o);
    const pad = Math.abs(o.arc || 22) / 2;
    return { minX: n.x - pad, minY: n.y - pad, maxX: n.x + n.w + pad, maxY: n.y + n.h + pad };
  },
  hitTest(o, p, env) {
    for (const h of corners(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    const pad = env.px(7) + Math.abs(o.arc || 22) / 2;
    for (const [a, b] of edges(o)) if (distToSegment(p, a, b) <= pad) return { part: 'body' };
    const n = norm(o);
    if (p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h) return { part: 'body' };
    return null;
  },
  handles(o) { return corners(o); },
  // The fixed corner is picked once per drag (kept in select.js's per-drag
  // `drag` state), so dragging past the opposite corner flips the box instead
  // of letting the "fixed" corner drift with the pointer.
  moveHandle(o, id, p, env, drag) {
    let fixed = drag?.fixed;
    if (!fixed) {
      const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
      const c = corners(o).find((h) => h.id === opp);
      fixed = { x: c.x, y: c.y };
      if (drag) drag.fixed = fixed;
    }
    o.x = fixed.x; o.y = fixed.y; o.w = p.x - fixed.x; o.h = p.y - fixed.y;
  },
  // Magnetic edge snap while resizing a corner (called by select.js
  // before moveHandle, unless Alt is held) — same convention as rect.js.
  // `sticky` is the caller's hysteresis state (capture/release), round-tripped
  // through select.js's drag object; snapPoint already returns the updated
  // sticky, so just forward it.
  snapHandle(o, id, p, env, sticky) { return snapPoint(p, env, { excludeId: o.id, sticky }); },
  translate(o, dx, dy) { o.x += dx; o.y += dy; },
};

let st = null;
const reset = () => { st = null; };

function makeObj(a, b, shift) {
  let w = b.x - a.x, h = b.y - a.y;
  if (shift) { const s = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w) * s; h = Math.sign(h) * s; }
  return { kind: 'revcloud', style: style.snapshot(false), x: a.x, y: a.y, w, h, arc: 22 };
}

export const tool = {
  reset,
  onPointerDown(p) { st = { a: { ...p }, b: { ...p }, sticky: { x: null, y: null } }; },
  onPointerMove(p, env, ev) {
    if (!st) return;
    // Magnetic edge snap while dragging out the box (Alt held = off).
    // sticky round-trips through st.sticky for capture/release hysteresis.
    if (!ev?.altKey) { const r = snapPoint(p, env, { sticky: st.sticky }); st.b = r.p; st.guides = r.guides; st.sticky = r.sticky; }
    else { st.b = { ...p }; st.guides = null; st.sticky = { x: null, y: null }; }
  },
  onPointerUp(p, env, ev) {
    if (!st) return;
    // Re-snap the raw pointer point here (not st.b) using the SAME sticky
    // state built up during the drag — otherwise pointer-up would re-judge
    // capture radius from scratch and the box could visibly jump at release.
    if (!ev?.altKey) st.b = snapPoint(p, env, { sticky: st.sticky }).p; else st.b = { ...p };
    const o = makeObj(st.a, st.b, env.shiftDown);
    reset();
    if (Math.abs(o.w) >= env.px(3) && Math.abs(o.h) >= env.px(3)) env.addObject(o);
  },
  onKeyDown(ev) { if (ev.key === 'Escape' && st) { reset(); return true; } return false; },
  drawPreview(ctx, env) {
    if (!st) return;
    render(ctx, makeObj(st.a, st.b, env.shiftDown));
    drawGuides(ctx, env, st.guides);
  },
};

export default { id: 'revcloud', hotkey: 'y', icon: 'ic-revcloud', label: '雲狀修訂線', group: 3, isDimension: false, tool, type };

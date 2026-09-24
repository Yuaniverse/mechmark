// ===== Rectangle mark (PRD §9 FR-MARK-2) =====
// Drag a bounding box. Solid/dashed via style.dashFor. Outline only.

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

function render(ctx, o) {
  const n = norm(o), lw = o.style.lineWidth;
  ctx.save();
  const fill = style.fillStyleFor(o.style.fillColor, o.style.fillAlpha);
  if (fill) { ctx.fillStyle = fill; ctx.fillRect(n.x, n.y, n.w, n.h); }
  ctx.strokeStyle = o.style.color;
  ctx.lineWidth = lw;
  ctx.lineJoin = 'miter';
  ctx.setLineDash(style.dashFor(o.style.lineStyle, lw) || []);
  ctx.strokeRect(n.x, n.y, n.w, n.h);
  ctx.restore();
}

export const type = {
  draw(ctx, o) { render(ctx, o); },
  bounds(o) { const n = norm(o); return { minX: n.x, minY: n.y, maxX: n.x + n.w, maxY: n.y + n.h }; },
  hitTest(o, p, env) {
    for (const h of corners(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    for (const [a, b] of edges(o)) if (distToSegment(p, a, b) <= env.px(7)) return { part: 'body' };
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
  // before moveHandle, unless Alt is held) — same convention as linear.js.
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
  return { kind: 'rect', style: style.snapshot(false), x: a.x, y: a.y, w, h };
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

export default { id: 'rect', hotkey: 'r', icon: 'ic-rect', label: '矩形', group: 3, isDimension: false, tool, type };

// ===== Revision cloud mark (marks group) =====
// Drag a bounding box like rect.js; the outline is drawn as a chain of small
// outward-bulging arcs ("scalloped" cloud) around the box perimeter instead
// of a straight rectangle. Structure mirrors rect.js as closely as possible.
// Optional `o.angle` works as in rect.js (turned-box.js); it is only ever set by
// turning the whole image to a custom angle, so there is no rotate handle here.

import { dist, distToSegment } from '../geom.js';
import { snapPoint, drawGuides } from '../snap.js';
import { center, toLocal, corners, cornerBounds, applyTurn, dragCorner, cornerCursor, addAngle } from '../turned-box.js';
import * as style from '../style.js';

// Normalized {x,y,w,h} with positive w/h.
function norm(o) {
  return { x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) };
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
  applyTurn(ctx, o);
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
    const pad = Math.abs(o.arc || 22) / 2;
    if (o.angle) return cornerBounds(o, pad);
    const n = norm(o);
    return { minX: n.x - pad, minY: n.y - pad, maxX: n.x + n.w + pad, maxY: n.y + n.h + pad };
  },
  hitTest(o, p, env) {
    for (const h of corners(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    const pad = env.px(7) + Math.abs(o.arc || 22) / 2;
    for (const [a, b] of edges(o)) if (distToSegment(p, a, b) <= pad) return { part: 'body' };
    const l = toLocal(o, p);
    if (Math.abs(l.x) <= Math.abs(o.w) / 2 && Math.abs(l.y) <= Math.abs(o.h) / 2) return { part: 'body' };
    return null;
  },
  handles(o) { return corners(o); },
  handleCursor: cornerCursor,
  // Same corner-resize rule as rect.js (opposite corner stays fixed).
  moveHandle(o, id, p, env, drag) {
    const { w, h, cx, cy } = dragCorner(o, id, p, drag);
    o.w = w; o.h = h; o.x = cx - w / 2; o.y = cy - h / 2;
  },
  // Magnetic edge snap while resizing a corner (called by select.js
  // before moveHandle, unless Alt is held) — same convention as rect.js.
  // `sticky` is the caller's hysteresis state (capture/release), round-tripped
  // through select.js's drag object; snapPoint already returns the updated
  // sticky, so just forward it.
  // Edge snap is axis-aligned, so it is skipped for a turned cloud.
  snapHandle(o, id, p, env, sticky) { return o.angle ? { p } : snapPoint(p, env, { excludeId: o.id, sticky }); },
  translate(o, dx, dy) { o.x += dx; o.y += dy; },
  // Same corner/winding rule as rect.js — the cloud's bulges keep facing out.
  rotate90(o, R, dir) {
    // Turned clockwise the (x+w, y) corner becomes the new start, counter-
    // clockwise the (x, y+h) one; either way w' = -h, h' = -w. Right-then-left
    // therefore restores the exact original numbers.
    const s = R(dir > 0 ? { x: o.x + o.w, y: o.y } : { x: o.x, y: o.y + o.h });
    const w = o.w, h = o.h;
    o.x = s.x; o.y = s.y; o.w = -h; o.h = -w;
  },
  // Any-angle image turn (src/rotate.js): centre follows, the cloud turns along.
  rotateBy(o, R, theta) {
    const c = R(center(o));
    o.x = c.x - o.w / 2; o.y = c.y - o.h / 2;
    addAngle(o, theta);
  },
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

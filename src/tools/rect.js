// ===== Rectangle mark (PRD §9 FR-MARK-2) =====
// Drag a bounding box. Solid/dashed via style.dashFor. Outline only.
//
// Free rotation: an optional `o.angle` (radians, clockwise on screen) turns the
// box about its centre. x/y/w/h stay the UNROTATED box (signed w/h, as before),
// so objects without `angle` — every rect saved before this feature — draw and
// edit exactly as they always did. When selected, a round handle sits above the
// top edge (same look and gesture as text.js); drag it to turn, Shift = 15° steps.

import { dist, distToSegment } from '../geom.js';
import { snapPoint, drawGuides } from '../snap.js';
import { center, toWorld, toLocal, corners, cornerBounds, applyTurn, dragCorner, cornerCursor, addAngle } from '../turned-box.js';
import * as style from '../style.js';

const ROT_OFF = 24;              // rotation handle distance above the top edge (screen px)
const SNAP_STEP = 15 * Math.PI / 180;

// Normalized {x,y,w,h} with positive w/h.
function norm(o) {
  return { x: Math.min(o.x, o.x + o.w), y: Math.min(o.y, o.y + o.h), w: Math.abs(o.w), h: Math.abs(o.h) };
}
function edges(o) {
  const c = corners(o);
  return [[c[0], c[1]], [c[1], c[2]], [c[2], c[3]], [c[3], c[0]]];
}
function topMid(o) { return toWorld(o, 0, -Math.abs(o.h) / 2); }
function rotHandlePos(o, env) { return toWorld(o, 0, -Math.abs(o.h) / 2 - env.px(ROT_OFF)); }

function render(ctx, o) {
  const n = norm(o), lw = o.style.lineWidth;
  ctx.save();
  applyTurn(ctx, o);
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
  draw(ctx, o, env) {
    render(ctx, o);
    // Stem from the top edge to the rotation handle (handles themselves are
    // drawn by App for selected objects).
    if (env?.isSelected?.(o.id)) {
      const a = topMid(o), b = rotHandlePos(o, env);
      ctx.save();
      ctx.strokeStyle = env.accent; ctx.lineWidth = env.px(1);
      ctx.globalAlpha = 0.6; ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.restore();
    }
  },
  bounds(o) {
    if (!o.angle) { const n = norm(o); return { minX: n.x, minY: n.y, maxX: n.x + n.w, maxY: n.y + n.h }; }
    return cornerBounds(o);
  },
  hitTest(o, p, env) {
    // Rotation handle only once selected, so a first click never turns the box.
    if (env.isSelected?.(o.id) && dist(rotHandlePos(o, env), p) <= env.px(10)) return { part: 'handle', id: 'rotate' };
    for (const h of corners(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    for (const [a, b] of edges(o)) if (distToSegment(p, a, b) <= env.px(7)) return { part: 'body' };
    const l = toLocal(o, p);
    if (Math.abs(l.x) <= Math.abs(o.w) / 2 && Math.abs(l.y) <= Math.abs(o.h) / 2) return { part: 'body' };
    return null;
  },
  handles(o, env) {
    const hs = corners(o);
    if (env) hs.push({ id: 'rotate', kind: 'rotate', ...rotHandlePos(o, env) });
    return hs;
  },
  // Corner hover cursor; 'rotate' is handled by select.js itself.
  handleCursor: cornerCursor,
  // Corner resize keeps the opposite corner fixed and measures along the box's
  // own axes (turned-box.js); at angle 0 this gives exactly the old x/y/w/h.
  moveHandle(o, id, p, env, drag) {
    if (id === 'rotate') {
      const c = center(o);
      let a = Math.atan2(p.x - c.x, -(p.y - c.y));
      if (env?.shiftDown) a = Math.round(a / SNAP_STEP) * SNAP_STEP;
      if (Math.abs(a) < 1e-9) a = 0;
      if (a) o.angle = a; else delete o.angle;
      return;
    }
    const { w, h, cx, cy } = dragCorner(o, id, p, drag);
    o.w = w; o.h = h; o.x = cx - w / 2; o.y = cy - h / 2;
  },
  // Magnetic edge snap while resizing a corner (called by select.js
  // before moveHandle, unless Alt is held) — same convention as linear.js.
  // `sticky` is the caller's hysteresis state (capture/release), round-tripped
  // through select.js's drag object; snapPoint already returns the updated
  // sticky, so just forward it. Edge snap is axis-aligned, so it is skipped for
  // the rotation handle and for a turned box.
  snapHandle(o, id, p, env, sticky) {
    if (id === 'rotate' || o.angle) return { p };
    return snapPoint(p, env, { excludeId: o.id, sticky });
  },
  translate(o, dx, dy) { o.x += dx; o.y += dy; },
  // Start from the turned (x+w, y) corner so the signed w/h keep the same
  // winding (w*h sign) as before — see src/rotate.js.
  rotate90(o, R, dir) {
    // Turned clockwise the (x+w, y) corner becomes the new start, counter-
    // clockwise the (x, y+h) one; either way w' = -h, h' = -w. Right-then-left
    // therefore restores the exact original numbers. A free `angle` stays as
    // it is: swapping w/h already turns the unrotated box 90° about its
    // (mapped) centre, and 2D rotations about the same centre commute.
    const s = R(dir > 0 ? { x: o.x + o.w, y: o.y } : { x: o.x, y: o.y + o.h });
    const w = o.w, h = o.h;
    o.x = s.x; o.y = s.y; o.w = -h; o.h = -w;
  },
  // Any-angle image turn (src/rotate.js): centre follows, the box turns along.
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

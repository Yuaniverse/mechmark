// ===== Boxes turned about their centre (shared by rect / revcloud / ellipse) =====
// A box is {x, y, w, h, angle?}: x/y/w/h stay the UNROTATED box (w/h may be
// signed) and the optional `angle` (radians, clockwise on screen) turns it about
// its centre. Objects without `angle` behave exactly as a plain box.

export function center(o) { return { x: o.x + o.w / 2, y: o.y + o.h / 2 }; }
// Unit axes of the box's local frame: u = local +x, v = local +y (down).
export function axes(o) {
  const a = o.angle || 0, c = Math.cos(a), s = Math.sin(a);
  return { u: { x: c, y: s }, v: { x: -s, y: c } };
}
// Local offset (from the centre) → world point.
export function toWorld(o, lx, ly) {
  const c = center(o), { u, v } = axes(o);
  return { x: c.x + lx * u.x + ly * v.x, y: c.y + lx * u.y + ly * v.y };
}
// World point → local offset from the centre.
export function toLocal(o, p) {
  const c = center(o), { u, v } = axes(o);
  const dx = p.x - c.x, dy = p.y - c.y;
  return { x: dx * u.x + dy * u.y, y: dx * v.x + dy * v.y };
}
// The four corners, optionally grown outward by `pad`.
export function corners(o, pad = 0) {
  const hw = Math.abs(o.w) / 2 + pad, hh = Math.abs(o.h) / 2 + pad;
  return [
    { id: 'nw', ...toWorld(o, -hw, -hh) },
    { id: 'ne', ...toWorld(o, hw, -hh) },
    { id: 'se', ...toWorld(o, hw, hh) },
    { id: 'sw', ...toWorld(o, -hw, hh) },
  ];
}
export function cornerBounds(o, pad = 0) {
  const c = corners(o, pad);
  return {
    minX: Math.min(...c.map((p) => p.x)), minY: Math.min(...c.map((p) => p.y)),
    maxX: Math.max(...c.map((p) => p.x)), maxY: Math.max(...c.map((p) => p.y)),
  };
}
// Turn the canvas so the unrotated box can be drawn as-is (caller save/restores).
export function applyTurn(ctx, o) {
  if (!o.angle) return;
  const c = center(o);
  ctx.translate(c.x, c.y); ctx.rotate(o.angle); ctx.translate(-c.x, -c.y);
}

// Drag corner `id` to p with the opposite corner fixed, measured along the box's
// own axes. Returns the new (signed) size and centre. The fixed corner is picked
// once per drag (kept in select.js's per-drag `drag` state), so dragging past the
// opposite corner flips the box instead of letting the "fixed" corner drift.
export function dragCorner(o, id, p, drag) {
  let fixed = drag?.fixed;
  if (!fixed) {
    const opp = { nw: 'se', ne: 'sw', se: 'nw', sw: 'ne' }[id];
    const c = corners(o).find((h) => h.id === opp);
    fixed = { x: c.x, y: c.y };
    if (drag) drag.fixed = fixed;
  }
  const { u, v } = axes(o);
  const dx = p.x - fixed.x, dy = p.y - fixed.y;
  const w = dx * u.x + dy * u.y, h = dx * v.x + dy * v.y;
  return {
    w, h,
    cx: fixed.x + (w / 2) * u.x + (h / 2) * v.x,
    cy: fixed.y + (w / 2) * u.y + (h / 2) * v.y,
  };
}

// Hover cursor for a corner (select.js): the usual diagonal resize arrow,
// turned by the box's angle. Uses the nominal 45° diagonal, not the real
// one, so a long thin box still shows a diagonal arrow at angle 0.
export function cornerCursor(o, id) {
  const base = { se: 45, sw: 135, nw: 225, ne: 315 }[id];
  if (base === undefined) return null;
  const deg = (((base + (o.angle || 0) * 180 / Math.PI) % 180) + 180) % 180;
  const i = Math.round(deg / 45) % 4; // 0 = ↔, 1 = ↘↖, 2 = ↕, 3 = ↙↗ (screen y points down)
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][i];
}

// Angle in (-π, π], with float dust around 0 removed.
export function normAngle(a) {
  const r = Math.atan2(Math.sin(a), Math.cos(a));
  return Math.abs(r) < 1e-9 ? 0 : r;
}
// Add `theta` to o.angle, dropping the field again when it comes back to 0.
export function addAngle(o, theta) {
  const a = normAngle((o.angle || 0) + theta);
  if (a) o.angle = a; else delete o.angle;
}

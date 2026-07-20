// ===== Generic edge/point magnetic snap (against any object's bounds()) =====
// Shared by shape tools (rect …) for both drawing a new box and dragging an
// existing one. Snaps independently per axis to the nearest EDGE line of
// every other object (via the registry's generic `bounds()` contract) plus
// the base screenshot's own edges, within a screen-px tolerance. No center
// lines — edge-to-edge only, per user preference. Callers are responsible
// for skipping this when Alt is held (see linear.js's snapHandle for the
// established convention).

export const SNAP_TOL = 3; // screen px

// Every object's bounds() contributes 2 lines per axis: near edge, far edge.
function collectTargets(env, excludeIds) {
  const targets = [];
  for (const o of env.scene.objects) {
    if (excludeIds && excludeIds.has(o.id)) continue;
    const b = env.typeFor(o.kind)?.bounds?.(o);
    if (b) targets.push(b);
  }
  if (env.scene.imageSize) {
    const { w, h } = env.scene.imageSize;
    targets.push({ minX: 0, minY: 0, maxX: w, maxY: h });
  }
  return targets;
}

// Snap a single dragged point (e.g. a box corner) to the closest x/y target
// line. Returns { p, guides } — p is the snapped point (== input when nothing
// snapped); guides are world segments to highlight the alignment.
export function snapPoint(p, env, { excludeId } = {}) {
  const tol = env.px(SNAP_TOL);
  const targets = collectTargets(env, excludeId ? new Set([excludeId]) : null);
  const out = { x: p.x, y: p.y };
  const guides = [];
  const m = env.px(12);

  let bx = null, bxD = tol, bxB = null;
  let by = null, byD = tol, byB = null;
  for (const b of targets) {
    for (const x of [b.minX, b.maxX]) {
      const d = Math.abs(x - p.x);
      if (d <= bxD) { bxD = d; bx = x; bxB = b; }
    }
    for (const y of [b.minY, b.maxY]) {
      const d = Math.abs(y - p.y);
      if (d <= byD) { byD = d; by = y; byB = b; }
    }
  }
  if (bx != null) {
    out.x = bx;
    const y0 = Math.min(bxB.minY, p.y) - m, y1 = Math.max(bxB.maxY, p.y) + m;
    guides.push({ a: { x: bx, y: y0 }, b: { x: bx, y: y1 } });
  }
  if (by != null) {
    out.y = by;
    const x0 = Math.min(byB.minX, p.x) - m, x1 = Math.max(byB.maxX, p.x) + m;
    guides.push({ a: { x: x0, y: by }, b: { x: x1, y: by } });
  }
  return { p: out, guides };
}

// Snap a whole-object translate (dx, dy) so that a moving bounding box's edge
// lands on a target edge. `bounds` is the mover's CURRENT box (pre-this-step);
// excludeIds should include every object moving with it (so a multi-select
// drag doesn't try to snap to its own siblings).
export function snapTranslate(bounds, dx, dy, env, { excludeIds } = {}) {
  const tol = env.px(SNAP_TOL);
  const targets = collectTargets(env, excludeIds);
  const m = env.px(12);
  const movedX = [bounds.minX + dx, bounds.maxX + dx];
  const movedY = [bounds.minY + dy, bounds.maxY + dy];

  let bestDx = null, bestDxD = tol, bestDxB = null, bestDxLine = null;
  let bestDy = null, bestDyD = tol, bestDyB = null, bestDyLine = null;
  for (const b of targets) {
    for (const line of [b.minX, b.maxX]) {
      for (const mx of movedX) {
        const d = Math.abs(line - mx);
        if (d <= bestDxD) { bestDxD = d; bestDx = dx + (line - mx); bestDxB = b; bestDxLine = line; }
      }
    }
    for (const line of [b.minY, b.maxY]) {
      for (const my of movedY) {
        const d = Math.abs(line - my);
        if (d <= bestDyD) { bestDyD = d; bestDy = dy + (line - my); bestDyB = b; bestDyLine = line; }
      }
    }
  }
  const outDx = bestDx != null ? bestDx : dx;
  const outDy = bestDy != null ? bestDy : dy;
  const guides = [];
  if (bestDx != null) {
    const y0 = Math.min(bestDxB.minY, bounds.minY + outDy) - m, y1 = Math.max(bestDxB.maxY, bounds.maxY + outDy) + m;
    guides.push({ a: { x: bestDxLine, y: y0 }, b: { x: bestDxLine, y: y1 } });
  }
  if (bestDy != null) {
    const x0 = Math.min(bestDyB.minX, bounds.minX + outDx) - m, x1 = Math.max(bestDyB.maxX, bounds.maxX + outDx) + m;
    guides.push({ a: { x: x0, y: bestDyLine }, b: { x: x1, y: bestDyLine } });
  }
  return { dx: outDx, dy: outDy, guides };
}

// Shared renderer for the dashed alignment guides produced above.
export function drawGuides(ctx, env, guides) {
  if (!guides?.length) return;
  ctx.save();
  ctx.strokeStyle = env.accent; ctx.lineWidth = env.px(1);
  ctx.setLineDash([env.px(5), env.px(3)]);
  ctx.beginPath();
  for (const g of guides) { ctx.moveTo(g.a.x, g.a.y); ctx.lineTo(g.b.x, g.b.y); }
  ctx.stroke();
  ctx.restore();
}

// ===== Generic edge/point magnetic snap (against any object's bounds()) =====
// Shared by shape tools (rect …) for both drawing a new box and dragging an
// existing one. Snaps independently per axis to the nearest EDGE line of
// every other object (via the registry's generic `bounds()` contract) plus
// the base screenshot's own edges, within a screen-px tolerance. No center
// lines — edge-to-edge only, per user preference. Callers are responsible
// for skipping this when Alt is held (see linear.js's snapHandle for the
// established convention).

// Capture and release use different thresholds (hysteresis) so a magnet is
// easy to fall into but doesn't require pixel-perfect cursor control to stay
// locked. SNAP_CAPTURE_TOL only applies while an axis is NOT currently
// snapped — it is the radius within which a fresh line is allowed to grab
// the drag. SNAP_RELEASE_TOL is the distance an already-snapped axis is
// allowed to drift, measured from the snap LINE itself (a fixed reference),
// before it lets go — the same "measure from a fixed origin, never a
// per-frame delta" discipline as the whole-object translate fix that killed
// the "magnet pins the object forever" bug (translate now accumulates from
// drag.startWorld/startBounds instead of per-frame deltas). Because release
// is a bounded distance from a fixed line, an axis can always be pulled free
// by moving far enough — it can never get stuck the way the old bug did.
// The ratio release/capture is the snap's "stickiness".
export const SNAP_CAPTURE_TOL = 7;  // screen px
export const SNAP_RELEASE_TOL = 12; // screen px — must be > SNAP_CAPTURE_TOL

// Candidate edges are only worth snapping to if they're actually near the
// drag on the OTHER axis too — otherwise every object's bounds() contributes
// two infinite-looking lines that can be picked up from anywhere on the
// canvas just because a coordinate happens to line up. This is the margin
// (screen px) used for that "is this edge actually nearby" check; it's
// deliberately generous compared to SNAP_CAPTURE_TOL since it's a coarse
// relevance filter, not the snap tolerance itself. Exported because it's
// part of the axis-candidate contract other callers may want to reason
// about (e.g. when pre-filtering targets before calling axisSnap).
export const SNAP_SPAN_MARGIN = 64; // screen px

// True when target span [bMin,bMax] overlaps the dragged span [lo,hi], or is
// within `margin` of it. Used to reject candidate edges that only share a
// coordinate by coincidence but sit far away on the other axis.
function spanNear(bMin, bMax, lo, hi, margin) {
  return bMax + margin >= lo && bMin - margin <= hi;
}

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
    // The screenshot's own frame always frames the whole drawing, so it must
    // never be filtered out by the span-proximity check below.
    targets.push({ minX: 0, minY: 0, maxX: w, maxY: h, isCanvasBounds: true });
  }
  return targets;
}

// Shared single-axis hysteresis decision, used independently for X and Y by
// both snapPoint and snapTranslate.
//
//   cands  — [{ line, edge, ref, spanOk }], every candidate line worth
//            considering on this axis (edge identifies which of OUR edges
//            this candidate would pin: 'min' | 'max' | 'pt').
//   curOf(edge) — returns the current world coordinate of our own `edge`.
//   held   — the axis's current sticky cell ({ line, edge, ref } or null).
//   capture / release — already-converted WORLD-px thresholds (callers do
//            the env.px() conversion; this function never touches env).
//
// Returns the new sticky cell for this axis ({ line, edge, ref } or null).
//
// held-period behaviour deliberately bypasses spanOk on the currently-held
// line/edge: hysteresis is meant to be a pure distance test once snapped, so
// re-applying the coarse span-relevance filter mid-hold would let the snap
// pop off with no warning the moment a drag crosses the other axis's span
// (e.g. dragging a box up past a target's Y range while still on-line in X).
// Release remains the only way to unstick, and it's always a bounded
// distance from a fixed line — so this can never reproduce the "pinned
// forever" bug.
export function axisSnap(cands, curOf, held, capture, release) {
  const nearestWithinCapture = () => {
    let best = null, bestD = capture;
    for (const c of cands) {
      if (!c.spanOk) continue;
      const d = Math.abs(c.line - curOf(c.edge));
      if (d <= bestD) { bestD = d; best = c; }
    }
    return best ? { d: bestD, cand: best } : null;
  };

  if (held) {
    const d = Math.abs(held.line - curOf(held.edge));
    if (d <= release) {
      // Still within the release band — stay snapped, unless a strictly
      // closer candidate wants to take over (ties keep the current line, so
      // near-equidistant lines don't flicker between each other).
      const found = nearestWithinCapture();
      if (found && found.d < d) {
        return { line: found.cand.line, edge: found.cand.edge, ref: found.cand.ref };
      }
      return held;
    }
    // Distance from the held line exceeded release: unstick. Fall through
    // to a fresh capture-radius search below, exactly like the unsnapped
    // case (held = null).
  }
  const found = nearestWithinCapture();
  return found ? { line: found.cand.line, edge: found.cand.edge, ref: found.cand.ref } : null;
}

// Snap a single dragged point (e.g. a box corner) to the closest x/y target
// line. Returns { p, guides, sticky } — p is the snapped point (== input
// when nothing snapped on that axis); guides are world segments to
// highlight the alignment; sticky is the new hysteresis state to pass back
// in on the next call (pass the previous return value's `sticky` in via the
// options bag; omitting it is treated as { x: null, y: null }).
export function snapPoint(p, env, { excludeId, sticky } = {}) {
  const capture = env.px(SNAP_CAPTURE_TOL);
  const release = env.px(SNAP_RELEASE_TOL);
  const spanM = env.px(SNAP_SPAN_MARGIN);
  const targets = collectTargets(env, excludeId ? new Set([excludeId]) : null);
  const held = sticky || { x: null, y: null };
  const m = env.px(12);

  const xCands = [];
  const yCands = [];
  for (const b of targets) {
    // X-edges (vertical lines) are only relevant if this edge's Y-span is
    // near the dragged point's Y — else it's a coincidental X match far away.
    const spanOkX = b.isCanvasBounds || spanNear(b.minY, b.maxY, p.y, p.y, spanM);
    for (const x of [b.minX, b.maxX]) xCands.push({ line: x, edge: 'pt', ref: b, spanOk: spanOkX });
    const spanOkY = b.isCanvasBounds || spanNear(b.minX, b.maxX, p.x, p.x, spanM);
    for (const y of [b.minY, b.maxY]) yCands.push({ line: y, edge: 'pt', ref: b, spanOk: spanOkY });
  }

  const curX = () => p.x;
  const curY = () => p.y;
  const nx = axisSnap(xCands, curX, held.x, capture, release);
  const ny = axisSnap(yCands, curY, held.y, capture, release);

  const out = { x: nx ? nx.line : p.x, y: ny ? ny.line : p.y };
  const guides = [];
  if (nx) {
    const b = nx.ref;
    const y0 = Math.min(b.minY, p.y) - m, y1 = Math.max(b.maxY, p.y) + m;
    guides.push({ a: { x: nx.line, y: y0 }, b: { x: nx.line, y: y1 } });
  }
  if (ny) {
    const b = ny.ref;
    const x0 = Math.min(b.minX, p.x) - m, x1 = Math.max(b.maxX, p.x) + m;
    guides.push({ a: { x: x0, y: ny.line }, b: { x: x1, y: ny.line } });
  }
  return { p: out, guides, sticky: { x: nx, y: ny } };
}

// Snap a whole-object translate (dx, dy) so that a moving bounding box's edge
// lands on a target edge. `bounds` is the mover's CURRENT box (pre-this-step);
// excludeIds should include every object moving with it (so a multi-select
// drag doesn't try to snap to its own siblings). Returns
// { dx, dy, guides, sticky } — see snapPoint for the sticky contract; pass
// the previous return value's `sticky` back in via the options bag.
export function snapTranslate(bounds, dx, dy, env, { excludeIds, sticky } = {}) {
  const capture = env.px(SNAP_CAPTURE_TOL);
  const release = env.px(SNAP_RELEASE_TOL);
  const spanM = env.px(SNAP_SPAN_MARGIN);
  const targets = collectTargets(env, excludeIds);
  const held = sticky || { x: null, y: null };
  const m = env.px(12);
  const movedX = [bounds.minX + dx, bounds.maxX + dx];
  const movedY = [bounds.minY + dy, bounds.maxY + dy];

  const xCands = [];
  const yCands = [];
  for (const b of targets) {
    // Same other-axis relevance filter as snapPoint, but against the moved
    // box's full span rather than a single point.
    const spanOkX = b.isCanvasBounds || spanNear(b.minY, b.maxY, movedY[0], movedY[1], spanM);
    for (const line of [b.minX, b.maxX]) {
      xCands.push({ line, edge: 'min', ref: b, spanOk: spanOkX });
      xCands.push({ line, edge: 'max', ref: b, spanOk: spanOkX });
    }
    const spanOkY = b.isCanvasBounds || spanNear(b.minX, b.maxX, movedX[0], movedX[1], spanM);
    for (const line of [b.minY, b.maxY]) {
      yCands.push({ line, edge: 'min', ref: b, spanOk: spanOkY });
      yCands.push({ line, edge: 'max', ref: b, spanOk: spanOkY });
    }
  }

  // held comparisons must read the SAME moved edge that's held ('min' or
  // 'max') — never both — otherwise a line held by the min edge would look
  // "released" purely because the max edge (a different edge entirely) has
  // drifted away from it.
  const curOfX = (edge) => (edge === 'min' ? bounds.minX + dx : bounds.maxX + dx);
  const curOfY = (edge) => (edge === 'min' ? bounds.minY + dy : bounds.maxY + dy);

  const nx = axisSnap(xCands, curOfX, held.x, capture, release);
  const ny = axisSnap(yCands, curOfY, held.y, capture, release);

  const outDx = nx ? dx + (nx.line - curOfX(nx.edge)) : dx;
  const outDy = ny ? dy + (ny.line - curOfY(ny.edge)) : dy;

  const guides = [];
  if (nx) {
    const b = nx.ref;
    const y0 = Math.min(b.minY, bounds.minY + outDy) - m, y1 = Math.max(b.maxY, bounds.maxY + outDy) + m;
    guides.push({ a: { x: nx.line, y: y0 }, b: { x: nx.line, y: y1 } });
  }
  if (ny) {
    const b = ny.ref;
    const x0 = Math.min(b.minX, bounds.minX + outDx) - m, x1 = Math.max(b.maxX, bounds.maxX + outDx) + m;
    guides.push({ a: { x: x0, y: ny.line }, b: { x: x1, y: ny.line } });
  }
  return { dx: outDx, dy: outDy, guides, sticky: { x: nx, y: ny } };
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

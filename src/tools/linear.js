// ===== Linear dimension — THE core engine (PRD §7 / FR-DIM) =====
// Reference implementation that every other dimension tool mirrors.
// Acceptance red line (FR-DIM-1): 3 clicks + type → finished dimension.
//   click A → click B → move to set offset → click to lock → type → Enter.
//
// Ortho lock (FR-DIM-2) chooses the dimension AXIS (horizontal/vertical),
// keeping the real measured-point positions, so extension lines come out
// unequal when the points differ in the cross-axis (FR-DIM-4) — correct CAD.

import { sub, add, scale, norm, perp, dot, dist, angleOf, distToSegment, mid } from '../geom.js';
import {
  drawDimensionLine, drawExtensionLine, arrowLen, computeDimStage,
  boundsFromPoints, unionBounds, labelBounds, labelMetrics, isoArrowBounds,
} from '../draw.js';
import { normAngle } from '../turned-box.js';
import * as style from '../style.js';
import { axisSnap, dimSnap, drawSnapMarker, SNAP_CAPTURE_TOL, SNAP_RELEASE_TOL } from '../snap.js';

const GAP = 4, OVER = 7;

function alignedNormal(angle) {
  return { x: -Math.sin(angle), y: Math.cos(angle) };
}

// Resolve the two endpoints that sit ON the dimension line.  New aligned
// dimensions freeze their creation angle and store `level` as the absolute
// normal coordinate of the line.  Objects saved before that schema have no
// alignedAngle; keep rendering those with the old relative-offset geometry so
// merely opening an old document never changes its appearance.
export function resolveLinearEnds(o) {
  const { a, b, axis, level } = o;
  if (axis === 'horizontal') return { A: { x: a.x, y: level }, B: { x: b.x, y: level } };
  if (axis === 'vertical') return { A: { x: level, y: a.y }, B: { x: level, y: b.y } };
  if (Number.isFinite(o.alignedAngle)) {
    const n = alignedNormal(o.alignedAngle);
    const project = (p) => add(p, scale(n, level - dot(p, n)));
    return { A: project(a), B: project(b) };
  }
  const n = perp(norm(sub(b, a)));
  return { A: add(a, scale(n, level)), B: add(b, scale(n, level)) };
}

const ends = resolveLinearEnds;

// First geometry edit of a legacy aligned object upgrades it without moving
// the rendered line.  From then on endpoint edits cannot rotate the dimension.
function freezeAlignedGeometry(o) {
  if (o.axis !== 'aligned' || Number.isFinite(o.alignedAngle)) return;
  const d = sub(o.b, o.a);
  const angle = angleOf(d);
  const n = alignedNormal(angle);
  o.alignedAngle = angle;
  // The legacy normal is zero for a degenerate a==b object.  Preserve its old
  // (point) geometry by putting the new line through that point.
  o.level = Math.hypot(d.x, d.y) < 1e-9 ? dot(o.a, n) : dot(o.a, n) + o.level;
}

// Level (offset) from a cursor position, given the chosen axis.
function levelFrom(a, b, axis, cur, alignedAngle) {
  if (axis === 'horizontal') return cur.y;
  if (axis === 'vertical') return cur.x;
  if (Number.isFinite(alignedAngle)) return dot(cur, alignedNormal(alignedAngle));
  const n = perp(norm(sub(b, a)));
  return (cur.x - a.x) * n.x + (cur.y - a.y) * n.y; // signed perp distance
}

function chooseAxis(a, b, ortho) {
  if (!ortho) return 'aligned';
  return Math.abs(b.x - a.x) >= Math.abs(b.y - a.y) ? 'horizontal' : 'vertical';
}

// Shared renderer used by both committed objects and the live preview.
function render(ctx, o, env, { selected = false } = {}) {
  const { A, B } = ends(o);
  const col = o.style.color, lw = o.style.lineWidth, fs = o.style.textSize;
  // witness/extension lines
  drawExtensionLine(ctx, o.a, A, { color: col, width: lw, gap: GAP, overshoot: o.extOver?.a ?? OVER });
  drawExtensionLine(ctx, o.b, B, { color: col, width: lw, gap: GAP, overshoot: o.extOver?.b ?? OVER });
  // dimension line + arrows + number + degrade (drawDimensionLine handles the
  // collinear line extension when the number has been dragged — see labelT)
  const r = drawDimensionLine(ctx, env, {
    a: A, b: B, text: o.text, color: col, lineWidth: lw, fontSize: fs,
    labelT: o.labelT ?? null, flip: !!o.arrowsInside,
    ends: o.style.dimArrowEnds === 'one' ? (o.arrowEnd || 'b') : 'both',
  });
  o._labelPos = r.labelPos; // cache for hit-testing
}

export const type = {
  draw(ctx, o, env) { render(ctx, o, env, { selected: env.isSelected(o.id) }); },

  bounds(o, env = {}) {
    const { A, B } = ends(o);
    const lw = o.style.lineWidth || 1, fs = o.style.textSize || 14;
    const aLen = arrowLen(lw), S = dist(A, B), dir = norm(sub(B, A)), ang = angleOf(dir);
    const text = o.text || '', textW = text ? labelMetrics(env.ctx, text, fs).w : 0;
    const atA = o.style.dimArrowEnds !== 'one' || (o.arrowEnd || 'b') === 'a';
    const atB = o.style.dimArrowEnds !== 'one' || (o.arrowEnd || 'b') === 'b';
    const ext = aLen * 1.5, parts = [];

    // Witness lines include their individual user-adjustable overshoots.
    for (const [measured, end, over] of [
      [o.a, A, o.extOver?.a ?? OVER], [o.b, B, o.extOver?.b ?? OVER],
    ]) {
      const d = norm(sub(end, measured));
      parts.push(boundsFromPoints([
        add(measured, scale(d, GAP)), add(end, scale(d, over)),
      ], lw / 2));
    }

    let lineStart, lineEnd, labelPos;
    const arrowParts = [];
    if (o.labelT != null) {
      const t = o.labelT;
      labelPos = add(A, scale(dir, t));
      if (S >= 2 * aLen + 4) {
        const flip = !!o.arrowsInside;
        const lo = flip && atA ? -ext : 0, hi = flip && atB ? S + ext : S;
        lineStart = add(A, scale(dir, Math.min(lo, t)));
        lineEnd = add(A, scale(dir, Math.max(hi, t)));
        if (flip) {
          if (atA) arrowParts.push(isoArrowBounds(A, ang, aLen));
          if (atB) arrowParts.push(isoArrowBounds(B, angleOf(sub(A, B)), aLen));
        } else {
          if (atA) arrowParts.push(isoArrowBounds(A, angleOf(sub(A, B)), aLen));
          if (atB) arrowParts.push(isoArrowBounds(B, ang, aLen));
        }
      } else {
        lineStart = add(A, scale(dir, Math.min(atA ? -ext : 0, t)));
        lineEnd = add(A, scale(dir, Math.max(atB ? S + ext : S, t)));
        if (atA) arrowParts.push(isoArrowBounds(A, ang, aLen));
        if (atB) arrowParts.push(isoArrowBounds(B, angleOf(sub(A, B)), aLen));
      }
    } else {
      const stage = computeDimStage(S, textW, aLen, 6, atA && atB ? 2 : 1);
      if (stage === 'normal' && !o.arrowsInside) {
        lineStart = A; lineEnd = B;
        if (atA) arrowParts.push(isoArrowBounds(A, angleOf(sub(A, B)), aLen));
        if (atB) arrowParts.push(isoArrowBounds(B, ang, aLen));
      } else {
        lineStart = atA ? add(A, scale(dir, -ext)) : A;
        const numGap = aLen * 0.3 + 4;
        lineEnd = stage === 'degrade2'
          ? add(B, scale(dir, ext + numGap + textW + 2))
          : (atB ? add(B, scale(dir, ext)) : B);
        if (atA) arrowParts.push(isoArrowBounds(A, ang, aLen));
        if (atB) arrowParts.push(isoArrowBounds(B, angleOf(sub(A, B)), aLen));
      }
      labelPos = stage === 'degrade2'
        ? add(B, scale(dir, ext + aLen * 0.3 + 4 + textW / 2))
        : scale(add(A, B), 0.5);
    }

    parts.push(boundsFromPoints([lineStart, lineEnd], lw / 2), arrowParts);
    if (text) parts.push(labelBounds(env.ctx, { pos: labelPos, text, angle: ang, fontSize: fs }));
    // Measured points are retained as a conservative document-content bound,
    // matching the previous behaviour even when a witness gap hides the point.
    parts.push(boundsFromPoints([o.a, o.b]));
    return unionBounds(parts);
  },

  hitTest(o, p, env) {
    const tol = env.px(7);
    for (const h of type.handles(o, env)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    const { A, B } = ends(o);
    if (o._labelPos && dist(o._labelPos, p) <= env.px(14)) return { part: 'handle', id: 'label' };
    if (distToSegment(p, A, B) <= tol) return { part: 'handle', id: 'mid' };
    if (distToSegment(p, o.a, A) <= tol || distToSegment(p, o.b, B) <= tol) return { part: 'body' };
    return null;
  },

  handles(o, env) {
    const { A, B } = ends(o);
    const eA = add(A, scale(norm(sub(A, o.a)), o.extOver?.a ?? OVER));
    const eB = add(B, scale(norm(sub(B, o.b)), o.extOver?.b ?? OVER));
    // No 'mid' square: the dimension line itself is the lift target (hitTest),
    // and a center square would shadow the number, blocking the pull-out drag.
    return [
      { id: 'a', x: o.a.x, y: o.a.y },
      { id: 'b', x: o.b.x, y: o.b.y },
      { id: 'extA', x: eA.x, y: eA.y },
      { id: 'extB', x: eB.x, y: eB.y },
      ...(o._labelPos ? [{ id: 'label', x: o._labelPos.x, y: o._labelPos.y }] : []),
    ];
  },

  moveHandle(o, id, p, env) {
    freezeAlignedGeometry(o);
    // Keep the axis the dimension was created with — dragging an endpoint moves
    // the measured point but must NOT re-pick horizontal/vertical (that made the
    // dimension line flip axes mid-drag). Axis is only chosen at creation time.
    if (id === 'a') { o.a = { ...p }; }
    else if (id === 'b') { o.b = { ...p }; }
    else if (id === 'mid') { o.level = levelFrom(o.a, o.b, o.axis, p, o.alignedAngle); }
    else if (id === 'label') {
      // Drag the number → the whole dimension follows it: across the axis moves
      // the dimension line (level), along the axis sets where the number sits on
      // it (labelT). The number therefore stays ON the line — no separate leader.
      o.level = levelFrom(o.a, o.b, o.axis, p, o.alignedAngle);
      const { A, B } = ends(o);
      o.labelT = dot(sub(p, A), norm(sub(B, A)));
    }
    else if (id === 'extA' || id === 'extB') {
      const { A, B } = ends(o);
      const base = id === 'extA' ? A : B, m = id === 'extA' ? o.a : o.b;
      // Overshoot = projection of the drag onto the outward witness direction
      // (base - measured point). Degenerate (dim line through the point) → 0.
      const dir = norm(sub(base, m));
      const over = dot(sub(p, base), dir);
      (o.extOver = o.extOver || {})[id === 'extA' ? 'a' : 'b'] = Math.max(0, over);
    }
  },

  // Targets a new dimension's points can snap to (see snap.js dimSnap): both
  // measured points and arrow tips, plus the dimension and extension lines.
  snapGeometry(o) {
    const { A, B } = ends(o);
    const tip = (end, m, over) => add(end, scale(norm(sub(end, m)), over ?? OVER));
    return {
      points: [o.a, o.b, A, B],
      segs: [[A, B], [o.a, tip(A, o.a, o.extOver?.a)], [o.b, tip(B, o.b, o.extOver?.b)]],
    };
  },

  // Magnetic snap while dragging (called by select.js before moveHandle, unless
  // Alt is held). Returns { p, guides, sticky }: p is the snapped world point
  // (== input when nothing snaps); guides are world segments to highlight the
  // alignment; sticky is the new hysteresis state, round-tripped by the caller
  // via the 5th argument on the next call (undefined/null == { x: null, y:
  // null }, i.e. nothing currently snapped). Capture/release use the shared
  // asymmetric thresholds from snap.js (easy to fall into, harder to fall out
  // of — see snap.js's own comment) rather than a single symmetric radius.
  //  - mid / label → snap the dimension-line LEVEL to another same-axis dim, so
  //    the lines stay collinear (chain alignment).
  //  - a / b       → snap the measured point's x/y to another dim's endpoint, so
  //    extension lines line up.
  snapHandle(o, id, p, env, sticky) {
    const capture = env.px(SNAP_CAPTURE_TOL);
    const release = env.px(SNAP_RELEASE_TOL);
    const held = sticky || { x: null, y: null };
    const others = env.scene.objects.filter((o2) => o2.kind === 'linear' && o2.id !== o.id);
    const out = { x: p.x, y: p.y };
    const guides = [];
    let outSticky = { x: null, y: null };

    if ((id === 'mid' || id === 'label') && (o.axis === 'horizontal' || o.axis === 'vertical')) {
      const cur = levelFrom(o.a, o.b, o.axis, p);
      const cands = others
        .filter((o2) => o2.axis === o.axis)
        .map((o2) => ({ line: o2.level, edge: 'pt', ref: o2, spanOk: true }));
      const heldAxis = o.axis === 'horizontal' ? held.y : held.x;
      const snapped = axisSnap(cands, () => cur, heldAxis, capture, release);
      if (o.axis === 'horizontal') outSticky.y = snapped; else outSticky.x = snapped;
      if (snapped) {
        const best = snapped.ref;
        if (o.axis === 'horizontal') out.y = snapped.line; else out.x = snapped.line;
        // Guide spans the along-axis extent of both dims (+ margin).
        const eThis = ends({ ...o, level: snapped.line }), eBest = ends(best);
        const m = env.px(12);
        if (o.axis === 'horizontal') {
          const xs = [eThis.A.x, eThis.B.x, eBest.A.x, eBest.B.x];
          guides.push({ a: { x: Math.min(...xs) - m, y: snapped.line }, b: { x: Math.max(...xs) + m, y: snapped.line } });
        } else {
          const ys = [eThis.A.y, eThis.B.y, eBest.A.y, eBest.B.y];
          guides.push({ a: { x: snapped.line, y: Math.min(...ys) - m }, b: { x: snapped.line, y: Math.max(...ys) + m } });
        }
      }
    } else if (id === 'a' || id === 'b') {
      const cands = [];
      for (const o2 of others) { cands.push(o2.a, o2.b); }
      const xCands = cands.map((c) => ({ line: c.x, edge: 'pt', ref: c, spanOk: true }));
      const yCands = cands.map((c) => ({ line: c.y, edge: 'pt', ref: c, spanOk: true }));
      const m = env.px(12);
      const nx = axisSnap(xCands, () => p.x, held.x, capture, release);
      const ny = axisSnap(yCands, () => p.y, held.y, capture, release);
      outSticky.x = nx; outSticky.y = ny;
      if (nx) {
        const bx = nx.ref;
        out.x = nx.line;
        guides.push({ a: { x: nx.line, y: Math.min(bx.y, p.y) - m }, b: { x: nx.line, y: Math.max(bx.y, p.y) + m } });
      }
      if (ny) {
        const by = ny.ref;
        out.y = ny.line;
        guides.push({ a: { x: Math.min(by.x, p.x) - m, y: ny.line }, b: { x: Math.max(by.x, p.x) + m, y: ny.line } });
      }
    }
    return { p: out, guides, sticky: outSticky };
  },

  // double-click a witness handle resets it to auto (FR-DIM-5)
  doubleClickHandle(o, id) {
    if (id === 'extA' && o.extOver) { o.extOver.a = null; return true; }
    if (id === 'extB' && o.extOver) { o.extOver.b = null; return true; }
    if (id === 'label' && o.labelT != null) { o.labelT = null; return true; } // recenter the number
    return false; // 'mid' (line) / centered number → let select.js fall through to text edit
  },

  translate(o, dx, dy) {
    freezeAlignedGeometry(o);
    o.a = { x: o.a.x + dx, y: o.a.y + dy };
    o.b = { x: o.b.x + dx, y: o.b.y + dy };
    if (o.axis === 'horizontal') o.level += dy;
    else if (o.axis === 'vertical') o.level += dx;
    else if (Number.isFinite(o.alignedAngle)) {
      const n = alignedNormal(o.alignedAngle);
      o.level += dx * n.x + dy * n.y;
    }
    // labelT is an offset ALONG the axis from end a; a (and the line) translate
    // together, so it needs no adjustment here.
  },

  // Quarter turn with the image: horizontal <-> vertical, aligned angle turns
  // by 90°. The dimension line keeps passing through the turned end A, so
  // labelT (offset along A->B) and extOver need no change.
  rotate90(o, R, dir) {
    freezeAlignedGeometry(o);
    const A2 = R(ends(o).A);
    o.a = R(o.a); o.b = R(o.b);
    if (o.axis === 'horizontal') o.axis = 'vertical';
    else if (o.axis === 'vertical') o.axis = 'horizontal';
    else if (Number.isFinite(o.alignedAngle)) o.alignedAngle += dir * Math.PI / 2;
    o.level = levelFrom(o.a, o.b, o.axis, A2, o.alignedAngle);
  },
  // Any-angle image turn: a horizontal/vertical dimension becomes an aligned one
  // with a frozen angle (and turns back into horizontal/vertical if it lands
  // exactly there), so witness lines and the measured length stay as drawn.
  rotateBy(o, R, theta) {
    freezeAlignedGeometry(o);
    const A2 = R(ends(o).A);
    const base = o.axis === 'horizontal' ? 0 : o.axis === 'vertical' ? Math.PI / 2 : o.alignedAngle;
    const angle = normAngle(base + theta);
    o.a = R(o.a); o.b = R(o.b);
    delete o.alignedAngle;
    if (Math.abs(Math.sin(angle)) < 1e-9) o.axis = 'horizontal';
    else if (Math.abs(Math.cos(angle)) < 1e-9) o.axis = 'vertical';
    else { o.axis = 'aligned'; o.alignedAngle = angle; }
    o.level = levelFrom(o.a, o.b, o.axis, A2, o.alignedAngle);
  },

  editText(o) { return { get: () => o.text, set: (t) => { o.text = t; }, pos: () => o._labelPos }; },
  // R key: single-arrow mode moves the head to the other end; double-arrow mode
  // toggles back-to-back (outward) ↔ face-to-face (inward)
  flipArrows(o) {
    if (o.style.dimArrowEnds === 'one') o.arrowEnd = (o.arrowEnd || 'b') === 'b' ? 'a' : 'b';
    else o.arrowsInside = !o.arrowsInside;
  },
};

// ---- creation state machine ----
let st = null;
let snapHit = null; // current dimSnap hit while picking a point (also drives the marker)
const reset = () => { st = null; snapHit = null; };

// Pull a picked point onto a nearby existing dimension (Alt held = off). Only
// for the measured points: placing the dimension line (stage 2) stays free.
const picking = () => !st || st.stage === 1 || st.stage === 'chain';
function pickPoint(p, env, ev) {
  if (!picking() || ev?.altKey) { snapHit = null; return p; }
  const r = dimSnap(p, env, { held: snapHit?.key, from: st?.a });
  snapHit = r.hit;
  return r.p;
}

// Continue from a finished segment in chain mode (#4): next dimension starts
// at prevB, sharing axis & level. (Baseline/parallel dimensioning — stepping
// outward from a shared origin — now lives entirely in tools/baseline.js as
// its own tool; it no longer shares this state machine.)
const seedChain = (obj) => {
  st = {
    stage: 'chain', a: { ...obj.b }, axis: obj.axis, level: obj.level,
    ...(Number.isFinite(obj.alignedAngle) ? { alignedAngle: obj.alignedAngle } : {}),
  };
};

function openInput(env, obj, onDone) {
  const { A, B } = ends(obj);
  env.beginTextInput({
    worldPos: mid(A, B), fontSize: obj.style.textSize, color: obj.style.color, multiline: false, initial: '',
    onCommit: (text) => { env.addObject({ ...obj, text }); onDone(); },
    onCancel: () => { env.addObject({ ...obj, text: '' }); onDone(); }, // S4 Esc = empty (FR-DIM-3)
  });
}

export const tool = {
  reset,
  mode: 'single', // 'single' | 'chain' — picked from the linear combo's flyout ('基準標尺' is the separate baseline.js tool)
  onPointerDown(raw, env, ev) {
    const p = pickPoint(raw, env, ev);
    snapHit = null; // the next point starts its own snap
    if (!st) { st = { stage: 1, a: { ...p } }; return; }
    if (st.stage === 'chain') {
      st.b = { ...p };
      const obj = makeObj(st);
      st.stage = 3;
      openInput(env, obj, () => seedChain(obj)); // keep chaining/stepping until Esc
      return;
    }
    if (st.stage === 1) {
      st.b = { ...p };
      st.axis = chooseAxis(st.a, st.b, env.orthoLock);
      if (st.axis === 'aligned') st.alignedAngle = angleOf(sub(st.b, st.a));
      st.level = levelFrom(st.a, st.b, st.axis, p, st.alignedAngle);
      st._cur = { ...p }; // fallback cursor for Tab-cycling before any pointer move
      st.stage = 2;
      return;
    }
    if (st.stage === 2) {
      st.level = levelFrom(st.a, st.b, st.axis, p, st.alignedAngle);
      const obj = makeObj(st); // lock → open inline number input (FR-DIM-1)
      st.stage = 3;
      openInput(env, obj, () => { tool.mode !== 'single' ? seedChain(obj) : reset(); });
    }
  },
  onPointerMove(raw, env, ev) {
    const p = pickPoint(raw, env, ev); // also on idle hover: shows the marker before click 1
    if (!st) return;
    if (st.stage === 1) st._preview = { ...p };
    else if (st.stage === 2) { st._cur = { ...p }; st.level = levelFrom(st.a, st.b, st.axis, p, st.alignedAngle); }
    else if (st.stage === 'chain') st.b = { ...p };
  },
  onKeyDown(ev) {
    if (ev.key === 'Escape' && st) { reset(); return true; } // cancel / break the chain
    // Tab toggles the dimension axis horizontal <-> vertical while dragging the
    // offset (stage 2), so the preview re-snaps without re-clicking A/B. Starting
    // from 'aligned' (ortho off), indexOf is -1 so the first Tab lands on
    // 'horizontal' ((-1+1)%2 === 0), then alternates normally from there.
    if (ev.key === 'Tab' && st && st.stage === 2) {
      ev.preventDefault();
      const order = ['horizontal', 'vertical'];
      st.axis = order[(order.indexOf(st.axis) + 1) % order.length];
      delete st.alignedAngle;
      st.level = levelFrom(st.a, st.b, st.axis, st._cur || st.b);
      return true;
    }
    return false;
  },
  drawPreview(ctx, env) {
    if (!st) return;
    if (st.stage === 1 && st._preview) {
      const b = st._preview;
      ctx.save();
      ctx.strokeStyle = style.current.color; ctx.globalAlpha = 0.6;
      ctx.lineWidth = env.px(1); ctx.setLineDash([env.px(4), env.px(4)]);
      ctx.beginPath(); ctx.moveTo(st.a.x, st.a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.restore();
    } else if ((st.stage === 2 || st.stage === 'chain') && st.b) {
      render(ctx, makeObj(st), env);
    }
  },
  // Only drawn while the pointer is over the canvas. The object check hides the
  // marker at once when its dimension was undone/deleted under a still cursor.
  drawCursor(ctx, pos, env) {
    if (snapHit && picking() && env.scene.byId(snapHit.objId)) drawSnapMarker(ctx, env, snapHit);
  },
};

function makeObj(st) {
  return {
    kind: 'linear', style: style.snapshot(true),
    a: { ...st.a }, b: { ...st.b }, axis: st.axis, level: st.level,
    ...(st.axis === 'aligned' && Number.isFinite(st.alignedAngle) ? { alignedAngle: st.alignedAngle } : {}),
    text: '', extOver: null, labelT: null, arrowEnd: 'b',
  };
}

export default {
  id: 'linear', hotkey: 'd', icon: 'ic-linear', label: '線性標尺', group: 2, isDimension: true,
  tool, type,
};

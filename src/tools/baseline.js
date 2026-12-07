// ===== Baseline ruler (基準標尺 — ISO 129 baseline/parallel dimensioning) =====
//
// RED LINE (do not violate): io.js's renderToCanvas builds its own env that
// has NO `scene`, and every type.bounds(o)/type.translate(o,dx,dy) call site
// (both live canvas and export) never passes an env either. Any draw/bounds/
// translate logic in this file that looks up ANOTHER object (via env.scene,
// or any cross-object reference) will render fine on the live canvas and then
// silently break — or throw — on export. Every object this tool creates (the
// baseline edge AND each per-target dimension segment) carries its OWN
// complete geometry and never queries anything outside itself. The only link
// between the edge and its segments is a plain string tag (`groupId`), never
// an object reference.
//
// Flow (user-confirmed design): click 1 → click 2 draws a visible baseline
// edge and commits it immediately (env.addObject — so Ctrl+Z cleanly undoes
// just the edge). From then on, every further click drops ONE dimension,
// measured from the perpendicular foot on the (infinite) baseline edge out to
// the clicked point, stacked one layer further out past the edge's far end,
// and immediately opens the inline number input. Escape ends the run (twice,
// per the existing FR-DIM-3 "Esc submits empty text and continues" chaining
// convention — see openInput below).
//
// Each dimension segment is a plain kind:'linear' object so it inherits
// linear.js's draw/hitTest/handles/moveHandle/translate/snapHandle/
// flipArrows/editText wholesale via the registry — this file only needs to
// build the object's geometry, not re-implement any of that behaviour.

import { sub, add, scale, norm, perp, dot, dist, mid, angleOf, projectToLine, orthoSnap, distToSegment } from '../geom.js';
import { dimStackStep } from '../draw.js';
import * as style from '../style.js';

let seq = 0;
// Purely a string tag shared by one run's edge + segments — never resolved
// back to an object, so collisions across runs/pastes only matter for the
// (harmless) "select whole group" gesture, not for any geometry.
const nextGroupId = () => `bl${Date.now().toString(36)}${(seq++).toString(36)}`;

// Axis is derived from the edge direction, not chosen by the user (Tab no
// longer cycles it — see tool.onKeyDown), and NOT from env.orthoLock — a
// hand-drawn edge that happens to land close to pure H/V should still get the
// H/V axis even with ortho lock off. Instead we look at the edge's own angle:
// within ±AXIS_SNAP_DEG of pure vertical/horizontal it's treated as
// orthogonal (so hand-drawn edges also get H/V snapping + integer rounding);
// beyond that tolerance it keeps its true angle via 'aligned'. (When ortho
// lock IS on, orthoSnap() has already forced e to exactly H/V before this
// runs, so it always falls inside the tolerance — same end result as before.)
const AXIS_SNAP_DEG = 2;
const AXIS_SNAP_SIN = Math.sin((AXIS_SNAP_DEG * Math.PI) / 180);
function chooseAxis(e) {
  if (Math.abs(e.x) < AXIS_SNAP_SIN) return 'horizontal';
  if (Math.abs(e.y) < AXIS_SNAP_SIN) return 'vertical';
  return 'aligned';
}

// Level (offset) for the k-th stacked layer (k = 0, 1, 2…), stepping outward
// past the edge's far end (d2) by (k+1)*step, away from d1.
//  - horizontal/vertical: 'level' is the literal y/x the dimension line sits
//    on (same meaning as linear.js's own `level`), so we just walk it past
//    d2.y / d2.x in the direction the edge already runs.
//  - aligned: new linear objects store the dimension line's absolute normal
//    coordinate.  The frozen direction is foot->target (perpendicular to the
//    baseline), and the line is placed past d2 at edge-arclength
//    q = len(d1,d2) + (k+1)*step.
function levelForLayer(d1, d2, axis, step, k, foot, alignedAngle) {
  if (axis === 'horizontal') {
    const sign = Math.sign(d2.y - d1.y) || 1;
    return d2.y + sign * (k + 1) * step;
  }
  if (axis === 'vertical') {
    const sign = Math.sign(d2.x - d1.x) || 1;
    return d2.x + sign * (k + 1) * step;
  }
  const e = norm(sub(d2, d1));
  const q = dist(d1, d2) + (k + 1) * step;
  const n = { x: -Math.sin(alignedAngle), y: Math.cos(alignedAngle) };
  return dot(foot, n) + (q - dot(sub(foot, d1), e)) * dot(n, e);
}

// Local mirror of linear.js's endpoint resolver — pure geometry, no object
// reference, kept here rather than imported so baseline.js has zero runtime
// coupling to linear.js beyond "produce a kind:'linear' object" (per the red
// line above).
function dimEnds(a, b, axis, level, alignedAngle) {
  if (axis === 'horizontal') return { A: { x: a.x, y: level }, B: { x: b.x, y: level } };
  if (axis === 'vertical') return { A: { x: level, y: a.y }, B: { x: level, y: b.y } };
  if (Number.isFinite(alignedAngle)) {
    const n = { x: -Math.sin(alignedAngle), y: Math.cos(alignedAngle) };
    const project = (p) => add(p, scale(n, level - dot(p, n)));
    return { A: project(a), B: project(b) };
  }
  const n = perp(norm(sub(b, a)));
  return { A: add(a, scale(n, level)), B: add(b, scale(n, level)) };
}

function makeEdgeObj(d1, d2, groupId) {
  return { kind: 'baseline', groupId, style: style.snapshot(true), a: { ...d1 }, b: { ...d2 } };
}

function makeSegObj(foot, p, axis, level, groupId, alignedAngle) {
  return {
    kind: 'linear', groupId, style: { ...style.snapshot(true), dimArrowEnds: 'one' },
    a: { ...foot }, b: { ...p }, axis, level,
    ...(axis === 'aligned' && Number.isFinite(alignedAngle) ? { alignedAngle } : {}),
    text: '', extOver: null, labelT: null, arrowEnd: 'b',
  };
}

// ===== the baseline edge itself — a plain visible line, ~line.js skeleton =====
function renderEdge(ctx, o) {
  const dash = style.dashFor(o.style.lineStyle, o.style.lineWidth);
  ctx.save();
  ctx.strokeStyle = o.style.color;
  ctx.lineWidth = o.style.lineWidth;
  ctx.lineCap = 'butt';
  ctx.setLineDash(dash || []);
  ctx.beginPath();
  ctx.moveTo(o.a.x, o.a.y);
  ctx.lineTo(o.b.x, o.b.y);
  ctx.stroke();
  ctx.restore();
}

export const type = {
  draw(ctx, o) { renderEdge(ctx, o); },
  bounds(o) {
    return { minX: Math.min(o.a.x, o.b.x), minY: Math.min(o.a.y, o.b.y), maxX: Math.max(o.a.x, o.b.x), maxY: Math.max(o.a.y, o.b.y) };
  },
  hitTest(o, p, env) {
    for (const h of type.handles(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    if (distToSegment(p, o.a, o.b) <= env.px(7)) return { part: 'body' };
    return null;
  },
  snapGeometry(o) { return { points: [o.a, o.b], segs: [[o.a, o.b]] }; },
  handles(o) { return [{ id: 'a', x: o.a.x, y: o.a.y }, { id: 'b', x: o.b.x, y: o.b.y }]; },
  moveHandle(o, id, p) { o[id] = { x: p.x, y: p.y }; },
  translate(o, dx, dy) { o.a = { x: o.a.x + dx, y: o.a.y + dy }; o.b = { x: o.b.x + dx, y: o.b.y + dy }; },
  rotate90(o, R) { o.a = R(o.a); o.b = R(o.b); },
};

// ---- creation state machine ----
// null → 'edge' (d1 placed) → 'target' (edge committed, axis+step frozen) →
// 'wait' (input box open — pointerdown fires before the input's blur commits
// its value, so a click while typing must be swallowed here, not let fall
// through into starting a new layer on top of the one still being typed).
let st = null;
const reset = () => { st = null; };

function openInput(env, obj, onDone) {
  const { A, B } = dimEnds(obj.a, obj.b, obj.axis, obj.level, obj.alignedAngle);
  env.beginTextInput({
    worldPos: mid(A, B), fontSize: obj.style.textSize, color: obj.style.color, multiline: false, initial: '',
    onCommit: (text) => { env.addObject({ ...obj, text }); onDone(); },
    onCancel: () => { env.addObject({ ...obj, text: '' }); onDone(); }, // Esc = empty, keep chaining (FR-DIM-3 convention)
  });
}

export const tool = {
  reset,
  onPointerDown(p, env) {
    if (!st) { st = { stage: 'edge', d1: { ...p } }; return; }
    if (st.stage === 'wait') return; // swallow the click that opened the input — see comment above
    if (st.stage === 'edge') {
      const d2 = env.orthoLock ? orthoSnap(st.d1, p) : { ...p };
      if (dist(st.d1, d2) < env.px(4)) return; // degenerate edge (double-click same spot) — ignore, try again
      const groupId = nextGroupId();
      env.addObject(makeEdgeObj(st.d1, d2, groupId));
      const e = norm(sub(d2, st.d1));
      const axis = chooseAxis(e);
      const step = dimStackStep(style.current.textSize); // frozen for the whole run
      st = { stage: 'target', d1: { ...st.d1 }, d2: { ...d2 }, axis, step, k: 0, groupId, _cur: { ...d2 } };
      return;
    }
    if (st.stage === 'target') {
      const foot = projectToLine(p, st.d1, st.d2);
      const v = sub(p, foot);
      const alignedAngle = st.axis === 'aligned'
        ? (Math.hypot(v.x, v.y) < 1e-9 ? angleOf(perp(norm(sub(st.d2, st.d1)))) : angleOf(v))
        : undefined;
      const level = levelForLayer(st.d1, st.d2, st.axis, st.step, st.k, foot, alignedAngle);
      const obj = makeSegObj(foot, p, st.axis, level, st.groupId, alignedAngle);
      st.stage = 'wait';
      openInput(env, obj, () => { st.stage = 'target'; st.k += 1; }); // next click continues, one layer further out
      return;
    }
  },
  onPointerMove(p, env) {
    if (!st) return;
    if (st.stage === 'edge') st._preview = env.orthoLock ? orthoSnap(st.d1, p) : { ...p };
    else if (st.stage === 'target') st._cur = { ...p };
  },
  onKeyDown(ev) {
    if (ev.key === 'Escape' && st) { reset(); return true; } // cancel / end the run (2nd Esc after an input's own Esc)
    if (ev.key === 'Tab' && st && (st.stage === 'edge' || st.stage === 'target')) {
      ev.preventDefault();
      // Flip which side of the edge the stack grows from. Every formula above
      // already keys off "outward past d2, away from d1" — so flipping the
      // side is just swapping which end is which; no other state changes.
      // At 'edge' stage there is no d2 yet (only the first click is placed),
      // so there is nothing to swap — consumed as a harmless no-op so Tab
      // never leaks through to something else while a baseline run is live.
      if (st.stage === 'target') { const d1 = st.d2, d2 = st.d1; st.d1 = d1; st.d2 = d2; }
      return true;
    }
    return false;
  },
  drawPreview(ctx, env) {
    if (!st) return;
    if (st.stage === 'edge' && st._preview) {
      ctx.save();
      ctx.strokeStyle = style.current.color; ctx.globalAlpha = 0.6;
      ctx.lineWidth = env.px(1); ctx.setLineDash([env.px(4), env.px(4)]);
      ctx.beginPath(); ctx.moveTo(st.d1.x, st.d1.y); ctx.lineTo(st._preview.x, st._preview.y); ctx.stroke();
      ctx.restore();
    } else if (st.stage === 'target' && st._cur) {
      const foot = projectToLine(st._cur, st.d1, st.d2);
      const v = sub(st._cur, foot);
      const alignedAngle = st.axis === 'aligned'
        ? (Math.hypot(v.x, v.y) < 1e-9 ? angleOf(perp(norm(sub(st.d2, st.d1)))) : angleOf(v))
        : undefined;
      const level = levelForLayer(st.d1, st.d2, st.axis, st.step, st.k, foot, alignedAngle);
      const ghost = makeSegObj(foot, st._cur, st.axis, level, st.groupId, alignedAngle);
      env.typeFor('linear').draw(ctx, ghost, env); // reuse linear's full renderer via the registry
    }
  },
};

export default {
  id: 'baseline', icon: 'ic-baseline', label: '基準標尺', group: 2, isDimension: true,
  tool, type,
};

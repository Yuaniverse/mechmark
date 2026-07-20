// ===== Linear dimension — THE core engine (PRD §7 / FR-DIM) =====
// Reference implementation that every other dimension tool mirrors.
// Acceptance red line (FR-DIM-1): 3 clicks + type → finished dimension.
//   click A → click B → move to set offset → click to lock → type → Enter.
//
// Ortho lock (FR-DIM-2) chooses the dimension AXIS (horizontal/vertical),
// keeping the real measured-point positions, so extension lines come out
// unequal when the points differ in the cross-axis (FR-DIM-4) — correct CAD.

import { sub, add, scale, norm, perp, dot, dist, angleOf, distToSegment, mid } from '../geom.js';
import { drawDimensionLine, drawExtensionLine, measureLabel, arrowLen } from '../draw.js';
import * as style from '../style.js';

const GAP = 4, OVER = 7;
const SNAP = 3; // magnetic snap threshold, in screen px (see type.snapHandle)

// Resolve the two endpoints that sit ON the dimension line.
function ends(o) {
  const { a, b, axis, level } = o;
  if (axis === 'horizontal') return { A: { x: a.x, y: level }, B: { x: b.x, y: level } };
  if (axis === 'vertical') return { A: { x: level, y: a.y }, B: { x: level, y: b.y } };
  const n = perp(norm(sub(b, a)));
  return { A: add(a, scale(n, level)), B: add(b, scale(n, level)) };
}

// Level (offset) from a cursor position, given the chosen axis.
function levelFrom(a, b, axis, cur) {
  if (axis === 'horizontal') return cur.y;
  if (axis === 'vertical') return cur.x;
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

  bounds(o) {
    const { A, B } = ends(o);
    const xs = [o.a.x, o.b.x, A.x, B.x], ys = [o.a.y, o.b.y, A.y, B.y];
    // Include the number's box where it actually sits on the (extended) line, so
    // a number dragged past an end isn't cropped on export.
    if (o.labelT != null) {
      const foot = add(A, scale(norm(sub(B, A)), o.labelT));
      const fs = o.style.textSize || 14;
      const hw = (String(o.text || '').length * fs * 0.6) / 2 + fs * 0.5;
      xs.push(foot.x - hw, foot.x + hw); ys.push(foot.y - fs, foot.y + fs);
    }
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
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
    // Keep the axis the dimension was created with — dragging an endpoint moves
    // the measured point but must NOT re-pick horizontal/vertical (that made the
    // dimension line flip axes mid-drag). Axis is only chosen at creation time.
    if (id === 'a') { o.a = { ...p }; }
    else if (id === 'b') { o.b = { ...p }; }
    else if (id === 'mid') { o.level = levelFrom(o.a, o.b, o.axis, p); }
    else if (id === 'label') {
      // Drag the number → the whole dimension follows it: across the axis moves
      // the dimension line (level), along the axis sets where the number sits on
      // it (labelT). The number therefore stays ON the line — no separate leader.
      o.level = levelFrom(o.a, o.b, o.axis, p);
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

  // Magnetic snap while dragging (called by select.js before moveHandle, unless
  // Alt is held). Returns { p, guides }: p is the snapped world point (== input
  // when nothing snaps); guides are world segments to highlight the alignment.
  //  - mid / label → snap the dimension-line LEVEL to another same-axis dim, so
  //    the lines stay collinear (chain alignment).
  //  - a / b       → snap the measured point's x/y to another dim's endpoint, so
  //    extension lines line up.
  snapHandle(o, id, p, env) {
    const tol = env.px(SNAP);
    const others = env.scene.objects.filter((o2) => o2.kind === 'linear' && o2.id !== o.id);
    const out = { x: p.x, y: p.y };
    const guides = [];

    if ((id === 'mid' || id === 'label') && (o.axis === 'horizontal' || o.axis === 'vertical')) {
      const cur = levelFrom(o.a, o.b, o.axis, p);
      let best = null, bestD = tol;
      for (const o2 of others) {
        if (o2.axis !== o.axis) continue;
        const d = Math.abs(o2.level - cur);
        if (d <= bestD) { bestD = d; best = o2; }
      }
      if (best) {
        if (o.axis === 'horizontal') out.y = best.level; else out.x = best.level;
        // Guide spans the along-axis extent of both dims (+ margin).
        const eThis = ends({ ...o, level: best.level }), eBest = ends(best);
        const m = env.px(12);
        if (o.axis === 'horizontal') {
          const xs = [eThis.A.x, eThis.B.x, eBest.A.x, eBest.B.x];
          guides.push({ a: { x: Math.min(...xs) - m, y: best.level }, b: { x: Math.max(...xs) + m, y: best.level } });
        } else {
          const ys = [eThis.A.y, eThis.B.y, eBest.A.y, eBest.B.y];
          guides.push({ a: { x: best.level, y: Math.min(...ys) - m }, b: { x: best.level, y: Math.max(...ys) + m } });
        }
      }
    } else if (id === 'a' || id === 'b') {
      const cands = [];
      for (const o2 of others) { cands.push(o2.a, o2.b); }
      const m = env.px(12);
      let bx = null, bxD = tol, by = null, byD = tol;
      for (const c of cands) {
        const dx = Math.abs(c.x - p.x); if (dx <= bxD) { bxD = dx; bx = c; }
        const dy = Math.abs(c.y - p.y); if (dy <= byD) { byD = dy; by = c; }
      }
      if (bx) {
        out.x = bx.x;
        guides.push({ a: { x: bx.x, y: Math.min(bx.y, p.y) - m }, b: { x: bx.x, y: Math.max(bx.y, p.y) + m } });
      }
      if (by) {
        out.y = by.y;
        guides.push({ a: { x: Math.min(by.x, p.x) - m, y: by.y }, b: { x: Math.max(by.x, p.x) + m, y: by.y } });
      }
    }
    return { p: out, guides };
  },

  // double-click a witness handle resets it to auto (FR-DIM-5)
  doubleClickHandle(o, id) {
    if (id === 'extA' && o.extOver) { o.extOver.a = null; return true; }
    if (id === 'extB' && o.extOver) { o.extOver.b = null; return true; }
    if (id === 'label' && o.labelT != null) { o.labelT = null; return true; } // recenter the number
    return false; // 'mid' (line) / centered number → let select.js fall through to text edit
  },

  translate(o, dx, dy) {
    o.a = { x: o.a.x + dx, y: o.a.y + dy };
    o.b = { x: o.b.x + dx, y: o.b.y + dy };
    if (o.axis === 'horizontal') o.level += dy;
    else if (o.axis === 'vertical') o.level += dx;
    // labelT is an offset ALONG the axis from end a; a (and the line) translate
    // together, so it needs no adjustment here.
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
const reset = () => { st = null; };

// Continue from a finished segment in chain mode (#4): next dimension starts
// at prevB, sharing axis & level. (Baseline/parallel dimensioning — stepping
// outward from a shared origin — now lives entirely in tools/baseline.js as
// its own tool; it no longer shares this state machine.)
const seedChain = (obj) => {
  st = { stage: 'chain', a: { ...obj.b }, axis: obj.axis, level: obj.level };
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
  onPointerDown(p, env) {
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
      st.level = levelFrom(st.a, st.b, st.axis, p);
      st._cur = { ...p }; // fallback cursor for Tab-cycling before any pointer move
      st.stage = 2;
      return;
    }
    if (st.stage === 2) {
      st.level = levelFrom(st.a, st.b, st.axis, p);
      const obj = makeObj(st); // lock → open inline number input (FR-DIM-1)
      st.stage = 3;
      openInput(env, obj, () => { tool.mode !== 'single' ? seedChain(obj) : reset(); });
    }
  },
  onPointerMove(p, env) {
    if (!st) return;
    if (st.stage === 1) st._preview = { ...p };
    else if (st.stage === 2) { st._cur = { ...p }; st.level = levelFrom(st.a, st.b, st.axis, p); }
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
};

function makeObj(st) {
  return {
    kind: 'linear', style: style.snapshot(true),
    a: { ...st.a }, b: { ...st.b }, axis: st.axis, level: st.level,
    text: '', extOver: null, labelT: null, arrowEnd: 'b',
  };
}

export default {
  id: 'linear', hotkey: 'd', icon: 'ic-linear', label: '線性標尺', group: 2, isDimension: true,
  tool, type,
};

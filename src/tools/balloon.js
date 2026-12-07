// ===== Balloon / item callout (球標 — BOM ballooning) =====
// A circle with an item number, optionally with a leader arrow to the part.
// Create by DRAGGING from the part to where the balloon sits → balloon WITH an
// arrow; or a plain CLICK (no drag) → a bare numbered balloon, no arrow.
// Press R on a selected balloon to toggle its arrow.
//
// Numbers and uppercase letters have independent sequences. Each balloon
// remembers its mode, so copying/deleting it never depends on the active tool.
// Delete frees a gap for later refill; Shift+Delete closes gaps in that mode.
// Sequence state lives on Scene, alongside its undo/redo and editable PNG data.

import { sub, add, scale, norm, dist, angleOf, distToSegment, bboxOf } from '../geom.js';
import { drawIsoArrow, arrowBase, arrowLen, measureLabel, setFont, strokePath } from '../draw.js';
import * as style from '../style.js';

// Balloon radius hugs the number (min keeps single digits round).
function radiusFor(ctx, o) {
  const fs = o.style.textSize;
  const tw = o.text ? measureLabel(ctx, String(o.text), fs) : 0;
  return Math.max(fs * 0.95, tw / 2 + fs * 0.5);
}
// ctx-free estimate, kept as the minimum hit/bounds radius (and the fallback
// when no canvas is available, e.g. headless tests).
const radiusEstimate = (o) => o.style.textSize * 1.25 + (String(o.text || '').length > 2 ? o.style.textSize * 0.4 : 0);

// Radius used for bounds/hit-test: never smaller than the drawn ring, so a long
// part code is fully included in export and selection. Uses a private
// measuring canvas so it never touches the live canvas's font state.
let measureCtx = null;
function extentRadius(o) {
  if (!measureCtx && typeof document !== 'undefined') measureCtx = document.createElement('canvas')?.getContext?.('2d') || null;
  const drawn = measureCtx?.measureText ? radiusFor(measureCtx, o) : 0;
  return Math.max(radiusEstimate(o), drawn) + (o.style.lineWidth || 0) / 2;
}

function parseIndex(txt, mode) {
  const t = String(txt ?? '').trim();
  if (t === '') return null;
  if (mode === 'number') {
    const n = Number(t);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  if (mode !== 'alpha' || !/^[a-z]+$/i.test(t)) return null;
  let n = 0;
  for (const c of t.toUpperCase()) {
    n = n * 26 + c.charCodeAt(0) - 64;
    if (!Number.isSafeInteger(n)) return null;
  }
  return n;
}

function formatIndex(n, mode) {
  if (mode === 'number') return String(n);
  let text = '';
  while (n > 0) {
    n--;
    text = String.fromCharCode(65 + n % 26) + text;
    n = Math.floor(n / 26);
  }
  return text;
}

function modeFor(o) {
  if (o?.kind !== 'balloon') return null;
  if (o.numberingMode === 'number' || o.numberingMode === 'alpha') return o.numberingMode;
  // Legacy numeric balloons join the numeric sequence. Legacy letter/part
  // codes remain free text: their meaning cannot be inferred from spelling.
  return o.numberingMode == null && parseIndex(o.text, 'number') !== null ? 'number' : null;
}

function sequenceFor(o) {
  const mode = modeFor(o);
  const index = parseIndex(o?.text, mode);
  return index === null ? null : { mode, index };
}

function normalizeText(o, text) {
  const t = String(text ?? '').trim();
  const mode = modeFor(o);
  return mode === 'alpha' && parseIndex(t, mode) !== null ? t.toUpperCase() : t;
}

function usedIndices(scene, mode) {
  return new Set(scene.objects.map(sequenceFor).filter((s) => s?.mode === mode).map((s) => s.index));
}

// Free-text labels do not drive a sequence, but still reserve their spelling
// so an automatically generated label cannot visually duplicate an old code.
function occupiedIndices(scene, mode) {
  return new Set(scene.objects.filter((o) => o.kind === 'balloon')
    .map((o) => parseIndex(o.text, mode)).filter((n) => n !== null));
}

function stateFor(scene, mode, create = false) {
  const saved = scene.balloonNumbering?.[mode];
  // Editable PNG metadata is optional, and old files have no sequence state.
  const state = {
    lastPlaced: Number.isSafeInteger(saved?.lastPlaced) && saved.lastPlaced >= 0 ? saved.lastPlaced : 0,
    freed: Array.isArray(saved?.freed) ? saved.freed.filter((n) => Number.isSafeInteger(n) && n > 0) : [],
  };
  if (create) {
    scene.balloonNumbering ??= {};
    scene.balloonNumbering[mode] = state;
  }
  return state;
}

function nextLabel(scene, mode) {
  const used = usedIndices(scene, mode), occupied = occupiedIndices(scene, mode), state = stateFor(scene, mode);
  let refill = null;
  for (const n of state.freed) {
    if (occupied.has(n)) continue;
    if (refill === null || n < refill) refill = n;
  }
  if (refill !== null) return formatIndex(refill, mode);
  const base = used.has(state.lastPlaced) ? state.lastPlaced : Math.max(0, ...used);
  let n = base + 1;
  // No unsafe integer may enter the sequence (or produce an infinite loop).
  if (!Number.isSafeInteger(n)) n = 1;
  while (occupied.has(n)) {
    n++;
    if (!Number.isSafeInteger(n)) n = 1;
  }
  return formatIndex(n, mode);
}

function render(ctx, o, env, { ghost = false } = {}) {
  const col = o.style.color, lw = o.style.lineWidth, fs = o.style.textSize;
  const c = o.center;
  const r = radiusFor(ctx, o);
  ctx.save();
  if (ghost) ctx.globalAlpha = 0.55;
  // Leader from the balloon edge to the target, arrow at the target.
  if (o.arrow && o.target) {
    const d = norm(sub(o.target, c));
    if (isFinite(d.x) && dist(o.target, c) > r + 1) {
      const ang = angleOf(sub(o.target, c)), aL = arrowLen(lw);
      // Stop the leader at the arrowhead base — the plain-triangle head has no
      // barb notch to hide a shaft driven into the sharp tip. Skip the shaft
      // entirely when the target is too close to leave room for it.
      if (dist(o.target, c) > r + aL) strokePath(ctx, [add(c, scale(d, r)), arrowBase(o.target, ang, aL)], { color: col, width: lw });
      drawIsoArrow(ctx, o.target, ang, aL, col);
    }
  }
  // Balloon: white fill so the number reads over the screenshot, coloured ring.
  ctx.beginPath();
  ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = lw;
  ctx.strokeStyle = col;
  ctx.setLineDash([]);
  ctx.stroke();
  // Item number.
  setFont(ctx, fs);
  ctx.fillStyle = col;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(o.text ?? '1'), c.x, c.y + fs * 0.04);
  ctx.restore();
}

export const type = {
  draw(ctx, o, env) { render(ctx, o, env); },
  bounds(o) {
    const r = extentRadius(o), c = o.center;
    const pts = [{ x: c.x - r, y: c.y - r }, { x: c.x + r, y: c.y + r }];
    if (o.arrow && o.target) pts.push(o.target);
    return bboxOf(pts);
  },
  hitTest(o, p, env) {
    for (const h of type.handles(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    if (dist(p, o.center) <= extentRadius(o) + env.px(2)) return { part: 'body' };
    if (o.arrow && o.target && distToSegment(p, o.center, o.target) <= env.px(6)) return { part: 'body' };
    return null;
  },
  handles(o) {
    const hs = [{ id: 'center', x: o.center.x, y: o.center.y }];
    if (o.arrow && o.target) hs.push({ id: 'target', x: o.target.x, y: o.target.y });
    return hs;
  },
  moveHandle(o, id, p) {
    if (id === 'center') o.center = { ...p };
    else if (id === 'target') o.target = { ...p };
  },
  translate(o, dx, dy) {
    o.center = { x: o.center.x + dx, y: o.center.y + dy };
    if (o.target) o.target = { x: o.target.x + dx, y: o.target.y + dy };
  },
  rotate90(o, R) { o.center = R(o.center); if (o.target) o.target = R(o.target); }, // number stays upright
  editText(o) { return { get: () => String(o.text ?? ''), set: (t) => { o.text = normalizeText(o, t); }, pos: () => o.center }; },
  // The centre handle sits exactly where a user double-clicks to renumber —
  // let it fall through to editText (same rationale as fcf.js) instead of
  // being swallowed as a handle double-click. The target handle keeps the
  // default no-edit behaviour.
  doubleClickHandle(o, id) { return id !== 'center'; },
  // R key in select mode: add/remove the leader arrow.
  toggleArrow(o) {
    o.arrow = !o.arrow;
    if (o.arrow && (!o.target || dist(o.target, o.center) < 8)) {
      o.target = { x: o.center.x - 50, y: o.center.y + 40 };
    }
  },
};

const DRAG_MIN = 6; // world px: below this, a press is treated as a plain click
let st = null;
const reset = () => { st = null; };

export const tool = {
  mode: 'number',
  reset,
  onPointerDown(p) { st = { down: { ...p }, cur: { ...p }, moved: false }; },
  onPointerMove(p) {
    if (!st) return;
    st.cur = { ...p };
    if (dist(st.down, p) > DRAG_MIN) st.moved = true;
  },
  onPointerUp(p, env) {
    if (!st) return;
    const arrow = st.moved && dist(st.down, p) > DRAG_MIN;
    // Drag: balloon at the release point, arrow back to the press point (the
    // part). Click: bare balloon at the click, no arrow.
    const center = { ...p };
    const target = arrow ? { ...st.down } : null;
    reset();
    const num = nextLabel(env.scene, tool.mode);
    const base = { kind: 'balloon', numberingMode: tool.mode, style: style.snapshotForWidth('balloonLineWidth'), center, target, arrow };
    // Shared by onCommit/onCancel: commit the balloon, then record its final
    // number for the next auto-number and flag a manual duplicate (the check
    // must run AFTER addObject so the new balloon is in scene.objects too).
    const finalize = (text) => {
      const obj = env.addObject({ ...base, text: normalizeText(base, text) });
      api.noteCommitted(env.scene, obj);
      if (api.hasDuplicate(env.scene, obj)) env.toast?.(`球標編號 ${obj.text} 重複`, true, 3000);
    };
    env.beginTextInput({
      worldPos: { ...center }, fontSize: base.style.textSize, color: base.style.color,
      multiline: false, initial: num, caret: 'end',
      onCommit: (text) => finalize(text.trim() || num),
      onCancel: () => finalize(num),
    });
  },
  onKeyDown(ev) { if (ev.key === 'Escape' && st) { reset(); return true; } return false; },
  drawPreview(ctx, env) {
    if (!st) return;
    const arrow = st.moved && dist(st.down, st.cur) > DRAG_MIN;
    render(ctx, { style: style.snapshotForWidth('balloonLineWidth'), center: st.cur, target: arrow ? st.down : null, arrow, text: nextLabel(env.scene, tool.mode) }, env, { ghost: true });
  },
};

// Exposed to main.js (delete/paste flows) and select.js (manual-edit flow) so
// they never have to re-implement the numbering rules above.
export const api = {
  next: (scene, mode = tool.mode) => nextLabel(scene, mode),
  parseNumber: (txt) => parseIndex(txt, 'number'),
  modeFor, sequenceFor, normalizeText,
  hasDuplicate(scene, obj) {
    const s = sequenceFor(obj);
    return !!s && scene.objects.some((o) => {
      return o.id !== obj.id && o.kind === 'balloon' && parseIndex(o.text, s.mode) === s.index;
    });
  },
  reset(scene) { scene.balloonNumbering = null; },
  // Call under the SAME scene.commit() as the object change.
  noteCommitted(scene, obj) {
    const s = sequenceFor(obj);
    if (!s) return;
    const state = stateFor(scene, s.mode, true);
    state.lastPlaced = s.index;
    state.freed = state.freed.filter((n) => n !== s.index);
    scene.notifyChanged?.();
  },
  noteDeleted(scene, objects) {
    for (const o of objects) {
      const s = sequenceFor(o);
      if (!s) continue;
      const state = stateFor(scene, s.mode, true);
      if (!state.freed.includes(s.index)) state.freed.push(s.index);
    }
    scene.notifyChanged?.();
  },
  renumberAfterDelete(scene, objects) {
    for (const mode of ['number', 'alpha']) {
      const occupied = occupiedIndices(scene, mode);
      // Deleting repeated labels only closes an actual gap, once. A label
      // still present on another balloon must not shift the rest into it.
      const deleted = objects.map(sequenceFor)
        .filter((s) => s?.mode === mode && !occupied.has(s.index));
      const dels = [...new Set(deleted.map((s) => s.index))];
      if (!dels.length) continue;
      const shift = (n) => dels.filter((d) => d < n).length;
      for (const o of scene.objects) {
        const s = sequenceFor(o);
        if (s?.mode === mode) o.text = formatIndex(s.index - shift(s.index), mode);
      }
      const state = stateFor(scene, mode, true);
      state.lastPlaced -= shift(state.lastPlaced);
      state.freed = [...new Set(state.freed.filter((n) => !dels.includes(n)).map((n) => n - shift(n)))];
    }
    scene.notifyChanged?.();
  },
};

export default { id: 'balloon', hotkey: 'b', icon: 'ic-balloon', label: '球標', group: 3, isDimension: false, widthStyleKey: 'balloonLineWidth', tool, type, api };

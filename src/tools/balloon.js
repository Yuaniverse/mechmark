// ===== Balloon / item callout (球標 — BOM ballooning) =====
// A circle with an item number, optionally with a leader arrow to the part.
// Create by DRAGGING from the part to where the balloon sits → balloon WITH an
// arrow; or a plain CLICK (no drag) → a bare numbered balloon, no arrow.
// Press R on a selected balloon to toggle its arrow.
//
// Numbering policy: auto-numbering continues from the last placed/confirmed
// number (+1), NOT the smallest unused one. Delete (keep-gap) only frees that
// single number so a later balloon can refill it; Shift+Delete instead
// renumbers every remaining balloon above the deleted number down by one
// (select.js / main.js drive both through the api below). Manually typing a
// number that collides with another balloon is still allowed, but surfaces a
// toast so the mistake is visible (see select.js's editText onCommit).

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

// A balloon's label only "counts" as a number when it's a bare positive
// integer (matches the old nextNumber() rule) — non-numeric labels (e.g. a
// part code) are ignored by every numbering operation below.
function parseNum(txt) {
  const t = String(txt ?? '').trim();
  if (t === '') return null;
  const n = Number(t);
  return (Number.isInteger(n) && n > 0) ? n : null;
}

// Session-level auto-numbering state — deliberately NOT part of the scene/undo
// snapshot (scene.js only snapshots the object list). `freed` holds numbers
// released by a keep-gap delete; `lastPlaced` is the last number actually
// committed to a balloon. After an undo/redo these can drift from the scene
// (e.g. lastPlaced may no longer belong to any live balloon, or a freed number
// may already be back in use) — nextNumber() tolerates that by re-checking
// against `used` every time rather than trusting this state blindly, so the
// worst case after undo is just a slightly different next-number guess, never
// a duplicate.
const freed = new Set();
let lastPlaced = 0;

// Auto-number: continue from the last placed number, refilling a freed gap
// first if one exists and isn't already back in use.
function nextNumber(scene) {
  const used = new Set();
  for (const o of scene.objects) {
    if (o.kind !== 'balloon') continue;
    const n = parseNum(o.text);
    if (n !== null) used.add(n);
  }
  let refill = null;
  for (const n of freed) {
    if (used.has(n)) continue;
    if (refill === null || n < refill) refill = n;
  }
  if (refill !== null) return refill;
  const base = used.has(lastPlaced) ? lastPlaced : Math.max(0, ...used);
  let n = base + 1;
  while (used.has(n)) n++;
  return n;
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
  editText(o) { return { get: () => String(o.text ?? ''), set: (t) => { o.text = t; }, pos: () => o.center }; },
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
    const num = String(nextNumber(env.scene));
    const base = { kind: 'balloon', style: style.snapshotForWidth('balloonLineWidth'), center, target, arrow };
    // Shared by onCommit/onCancel: commit the balloon, then record its final
    // number for the next auto-number and flag a manual duplicate (the check
    // must run AFTER addObject so the new balloon is in scene.objects too).
    const finalize = (text) => {
      const obj = env.addObject({ ...base, text });
      const n = api.parseNumber(text);
      if (n === null) return;
      api.noteCommitted(n);
      const dup = env.scene.objects.some((o) => o.kind === 'balloon' && o.id !== obj.id && api.parseNumber(o.text) === n);
      if (dup) env.toast?.(`球標編號 ${n} 重複`, true, 3000);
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
    render(ctx, { style: style.snapshotForWidth('balloonLineWidth'), center: st.cur, target: arrow ? st.down : null, arrow, text: String(nextNumber(env.scene)) }, env, { ghost: true });
  },
};

// Exposed to main.js (delete/paste flows) and select.js (manual-edit flow) so
// they never have to re-implement the numbering rules above.
export const api = {
  next: (scene) => nextNumber(scene),
  parseNumber: (txt) => parseNum(txt),
  // A newly opened document starts a new numbering session. Existing balloons
  // in a restored editable PNG still remain authoritative because nextNumber()
  // derives its fallback from the live scene when this state is empty.
  reset() {
    freed.clear();
    lastPlaced = 0;
  },
  // Call once a balloon's number is actually committed (placed, confirmed
  // edit, or pasted) so the next auto-number continues from it.
  noteCommitted(n) {
    if (!Number.isInteger(n) || n <= 0) return;
    lastPlaced = n;
    freed.delete(n);
  },
  // Keep-gap delete: numbers become refillable but nothing else renumbers.
  noteDeleted(nums) {
    for (const n of nums) if (Number.isInteger(n) && n > 0) freed.add(n);
  },
  // Shift+Delete: close the gap(s) by shifting every surviving balloon whose
  // number is above a deleted one down by the count of deleted numbers below
  // it. Deliberately does NOT add the deleted numbers to `freed` — they're
  // consumed by the renumbering, not left as a gap to refill later.
  renumberAfterDelete(scene, deletedNums) {
    const dels = [...deletedNums].filter((n) => Number.isInteger(n) && n > 0);
    if (!dels.length) return;
    for (const o of scene.objects) {
      if (o.kind !== 'balloon') continue;
      const n = parseNum(o.text);
      if (n === null) continue;
      const shift = dels.filter((d) => d < n).length;
      if (shift) o.text = String(n - shift);
    }
    const shiftLast = dels.filter((d) => d < lastPlaced).length;
    if (shiftLast) lastPlaced -= shiftLast;
  },
};

export default { id: 'balloon', hotkey: 'b', icon: 'ic-balloon', label: '球標', group: 3, isDimension: false, widthStyleKey: 'balloonLineWidth', tool, type, api };

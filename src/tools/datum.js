// ===== Datum feature symbol (基準特徵符號, ISO 1101 / ASME Y14.5) =====
// A boxed capital letter with a stem ending in a filled triangle that sits on
// the feature. Create by PRESSING on the feature edge (= anchor/triangle tip)
// then DRAGGING to where the letter box should sit; releasing without moving
// places the box at a default offset above the anchor. The letter auto-fills
// the smallest unused letter (I, O, Q skipped per ASME Y14.5) but stays
// manually editable, same convention as balloon.js's item numbers.

import { sub, len, scale, angleOf, dist, distToSegment, bboxOf, orthoSnap } from '../geom.js';
import { strokePath, setFont } from '../draw.js';
import { drawDatumTriangle, datumStemSink } from '../gdt-symbols.js';
import * as style from '../style.js';

const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ'; // I, O, Q excluded (ASME Y14.5)

function nextLetter(scene) {
  const used = new Set();
  for (const o of scene.objects) {
    if (o.kind !== 'datum') continue;
    const l = String(o.letter || '').trim().toUpperCase();
    if (l) used.add(l);
  }
  for (const l of LETTERS) if (!used.has(l)) return l;
  return 'A';
}

function render(ctx, o, env, { ghost = false } = {}) {
  const col = o.style.color, lw = o.style.lineWidth, fs = o.style.textSize;
  const triSize = 0.9 * fs, boxSide = 1.7 * fs, half = boxSide / 2;
  const d = sub(o.anchor, o.box);
  const dl = len(d);
  const angle = dl > 1e-6 ? angleOf(d) : -Math.PI / 2;
  const unit = dl > 1e-6 ? scale(d, 1 / dl) : { x: 0, y: -1 };
  // Sink the stem past the apex until the triangle is as wide as the stem,
  // otherwise the joint pinches into a notch on both flanks (the hidden tip is
  // covered by the stem, so the silhouette stays a clean triangle).
  const stemLen = triSize - datumStemSink(triSize, lw);
  const stemEnd = { x: o.anchor.x - unit.x * stemLen, y: o.anchor.y - unit.y * stemLen };
  ctx.save();
  if (ghost) ctx.globalAlpha = 0.55;
  strokePath(ctx, [o.box, stemEnd], { color: col, width: lw });
  drawDatumTriangle(ctx, o.anchor, angle, triSize, col);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(o.box.x - half, o.box.y - half, boxSide, boxSide);
  ctx.strokeStyle = col;
  ctx.lineWidth = lw;
  ctx.strokeRect(o.box.x - half, o.box.y - half, boxSide, boxSide);
  setFont(ctx, fs * 1.05);
  ctx.fillStyle = col;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(o.letter || 'A'), o.box.x, o.box.y + fs * 1.05 * 0.04);
  ctx.restore();
}

export const type = {
  draw(ctx, o, env) { render(ctx, o, env); },
  bounds(o) {
    const fs = o.style.textSize, half = 1.7 * fs / 2;
    return bboxOf([
      { x: o.box.x - half, y: o.box.y - half },
      { x: o.box.x + half, y: o.box.y + half },
      o.anchor,
    ]);
  },
  hitTest(o, p, env) {
    for (const h of type.handles(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    const fs = o.style.textSize, half = 1.7 * fs / 2 + env.px(2);
    if (Math.abs(p.x - o.box.x) <= half && Math.abs(p.y - o.box.y) <= half) return { part: 'body' };
    if (distToSegment(p, o.box, o.anchor) <= env.px(7)) return { part: 'body' };
    return null;
  },
  handles(o) {
    return [{ id: 'anchor', x: o.anchor.x, y: o.anchor.y }, { id: 'box', x: o.box.x, y: o.box.y }];
  },
  moveHandle(o, id, p) {
    if (id === 'anchor') o.anchor = { ...p };
    else if (id === 'box') o.box = { ...p };
  },
  translate(o, dx, dy) {
    o.anchor = { x: o.anchor.x + dx, y: o.anchor.y + dy };
    o.box = { x: o.box.x + dx, y: o.box.y + dy };
  },
  rotate90(o, R) { o.anchor = R(o.anchor); o.box = R(o.box); }, // letter box stays upright
  editText(o) {
    return {
      get: () => String(o.letter || ''),
      set: (t) => { const l = t.trim()[0]; if (l) o.letter = l.toUpperCase(); },
      pos: () => o.box,
    };
  },
};

const DRAG_MIN = 6;
let st = null;
const reset = () => { st = null; };

export const tool = {
  reset,
  onPointerDown(p) { st = { down: { ...p }, cur: { ...p }, moved: false }; },
  onPointerMove(p, env) {
    if (!st) return;
    if (dist(st.down, p) > DRAG_MIN) st.moved = true;
    st.cur = env.orthoLock ? orthoSnap(st.down, p) : { ...p };
  },
  onPointerUp(p, env) {
    if (!st) return;
    const dragged = st.moved && dist(st.down, p) > DRAG_MIN;
    const anchor = { ...st.down };
    const fs = style.current.textSize;
    const snapped = env.orthoLock ? orthoSnap(anchor, p) : p;
    const box = dragged ? { ...snapped } : { x: anchor.x, y: anchor.y - 3.5 * fs };
    reset();
    const letter = nextLetter(env.scene);
    const base = { kind: 'datum', style: style.snapshot(true), anchor, box, letter };
    env.beginTextInput({
      worldPos: { ...box }, fontSize: base.style.textSize, color: base.style.color,
      multiline: false, initial: letter, caret: 'end',
      onCommit: (text) => env.addObject({ ...base, letter: (text.trim()[0] || letter).toUpperCase() }),
      onCancel: () => env.addObject({ ...base, letter }),
    });
  },
  onKeyDown(ev) { if (ev.key === 'Escape' && st) { reset(); return true; } return false; },
  drawPreview(ctx, env) {
    if (!st) return;
    const dragged = st.moved && dist(st.down, st.cur) > DRAG_MIN;
    const fs = style.current.textSize;
    const anchor = st.down;
    const box = dragged ? st.cur : { x: anchor.x, y: anchor.y - 3.5 * fs };
    render(ctx, { style: style.snapshot(true), anchor, box, letter: nextLetter(env.scene) }, env, { ghost: true });
  },
};

export default { id: 'datum', hotkey: 'm', icon: 'ic-datum', label: '基準符號', group: 2, isDimension: true, tool, type };

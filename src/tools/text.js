// ===== Free text (PRD §9 FR-MARK-4) =====
// Click to place, then type. The click point is the TOP-CENTRE of the text:
// text is horizontally centred on the click and flows downward from it (#3).
// Opaque white pad keeps it legible over busy screenshots.
// The object supports an optional `angle` (radians) for rotation around the
// anchor point; drag the circular handle above the box to rotate.

import { measureLabel, FONT } from '../draw.js';
import * as style from '../style.js';

const LH = 1.25;

function metrics(o) {
  const c = metrics._cv || (metrics._cv = document.createElement('canvas').getContext('2d'));
  const lines = String(o.text).split('\n');
  c.font = `${o.style.textSize}px ${FONT}`;
  let w = 0; for (const l of lines) w = Math.max(w, c.measureText(l).width);
  return { w, h: lines.length * o.style.textSize * LH, lines };
}

// World-space position of the rotation handle (40 screen-px above the anchor,
// rotated by the object's current angle).
function rotHandlePos(o, env) {
  const a = o.angle || 0, off = env.px(40);
  return { x: o.x + off * Math.sin(a), y: o.y - off * Math.cos(a) };
}

function render(ctx, o) {
  const fs = o.style.textSize;
  const { w, h, lines } = metrics(o);
  const pad = 3;
  ctx.save();
  ctx.translate(o.x, o.y);
  if (o.angle) ctx.rotate(o.angle);
  ctx.font = `${fs}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(-w / 2 - pad, -pad, w + pad * 2, h + pad * 2);
  ctx.fillStyle = o.style.color;
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], 0, (i + 0.5) * fs * LH);
  ctx.restore();
}

export const type = {
  draw(ctx, o, env) {
    render(ctx, o);
    // Draw stem connecting anchor to rotation handle when selected.
    if (env?.isSelected(o.id)) {
      const rh = rotHandlePos(o, env);
      ctx.save();
      ctx.strokeStyle = env.accent;
      ctx.lineWidth = env.px(1);
      ctx.globalAlpha = 0.6;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(o.x, o.y);
      ctx.lineTo(rh.x, rh.y);
      ctx.stroke();
      ctx.restore();
    }
  },

  bounds(o) {
    const m = metrics(o);
    const a = o.angle || 0;
    if (!a) return { minX: o.x - m.w / 2, minY: o.y, maxX: o.x + m.w / 2, maxY: o.y + m.h };
    const cos = Math.cos(a), sin = Math.sin(a);
    const pts = [
      { x: -m.w / 2, y: 0 }, { x: m.w / 2, y: 0 },
      { x: m.w / 2, y: m.h }, { x: -m.w / 2, y: m.h },
    ].map((c) => ({ x: o.x + c.x * cos - c.y * sin, y: o.y + c.x * sin + c.y * cos }));
    return {
      minX: Math.min(...pts.map((c) => c.x)), minY: Math.min(...pts.map((c) => c.y)),
      maxX: Math.max(...pts.map((c) => c.x)), maxY: Math.max(...pts.map((c) => c.y)),
    };
  },

  hitTest(o, p, env) {
    // Position handle (top-centre anchor).
    if (Math.hypot(o.x - p.x, o.y - p.y) <= env.px(7)) return { part: 'handle', id: 'pos' };
    // Rotation handle — only hittable when the object is already selected.
    if (env.isSelected(o.id)) {
      const rh = rotHandlePos(o, env);
      if (Math.hypot(rh.x - p.x, rh.y - p.y) <= env.px(10)) return { part: 'handle', id: 'rotate' };
    }
    // Body: un-rotate the test point into object-local space before AABB test.
    const { w, h } = metrics(o);
    const pad = env.px(4);
    const angle = o.angle || 0;
    const cos = Math.cos(-angle), sin = Math.sin(-angle);
    const dx = p.x - o.x, dy = p.y - o.y;
    const lx = dx * cos - dy * sin, ly = dx * sin + dy * cos;
    if (lx >= -w / 2 - pad && lx <= w / 2 + pad && ly >= -pad && ly <= h + pad) return { part: 'body' };
    return null;
  },

  handles(o, env) {
    return [
      { id: 'pos', x: o.x, y: o.y },
      { id: 'rotate', kind: 'rotate', ...rotHandlePos(o, env) },
    ];
  },

  moveHandle(o, id, p, env) {
    if (id === 'rotate') {
      let a = Math.atan2(p.x - o.x, -(p.y - o.y));
      if (env?.shiftDown) { const s = 15 * Math.PI / 180; a = Math.round(a / s) * s; }
      o.angle = a;
    } else {
      o.x = p.x; o.y = p.y;
    }
  },

  translate(o, dx, dy) { o.x += dx; o.y += dy; },

  editText(o) {
    return {
      get: () => o.text,
      set: (t) => { o.text = t; },
      pos: () => ({ x: o.x, y: o.y }),
      angle: o.angle || 0,
    };
  },
};

let st = null;
const reset = () => { st = null; };

export const tool = {
  reset,
  onPointerDown(p, env) {
    if (st) return;
    st = { ...p };
    const pos = { ...p };
    env.beginTextInput({
      worldPos: pos, anchor: 'top', fontSize: style.current.textSize, color: style.current.color, multiline: true, initial: '',
      onCommit: (t) => { if (t.trim()) env.addObject({ kind: 'text', style: style.snapshot(false), x: pos.x, y: pos.y, text: t, angle: 0 }); reset(); },
      onCancel: () => reset(),
    });
  },
  onKeyDown(ev) { if (ev.key === 'Escape' && st) { reset(); return true; } return false; },
  drawPreview() {},
};

export default { id: 'text', hotkey: 't', icon: 'ic-text', label: '文字', group: 3, isDimension: false, tool, type };

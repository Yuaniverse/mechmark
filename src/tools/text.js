// ===== Free text (PRD §9 FR-MARK-4) =====
// Click to place auto-width text, or drag horizontally to create a wrapping
// text box. The object anchor is the TOP-CENTRE of the box. `boxWidth` is an
// optional content width; omitting it preserves the legacy auto-width model.

import { FONT } from '../draw.js';
import * as style from '../style.js';

const LH = 1.25;
const PAD = 3;
const DRAG_THRESHOLD_PX = 6;
const VALID_ALIGN = new Set(['left', 'center', 'right']);

let measureCtx = null;
let wordSegmenter = null;
let graphemeSegmenter = null;

function ctxFor(o) {
  measureCtx ||= document.createElement('canvas').getContext('2d');
  measureCtx.font = `${o.style.textSize}px ${FONT}`;
  return measureCtx;
}

function textAlign(o) {
  return VALID_ALIGN.has(o.style?.textAlign) ? o.style.textAlign : 'center';
}

function graphemes(text) {
  if (typeof Intl?.Segmenter === 'function') {
    graphemeSegmenter ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return [...graphemeSegmenter.segment(text)].map((part) => part.segment);
  }
  // Array.from is code-point safe. Intl.Segmenter is available in supported
  // Chromium builds and additionally keeps emoji ZWJ sequences intact.
  return Array.from(text);
}

function words(text) {
  if (typeof Intl?.Segmenter === 'function') {
    wordSegmenter ||= new Intl.Segmenter(undefined, { granularity: 'word' });
    return [...wordSegmenter.segment(text)].map((part) => part.segment);
  }
  return text.match(/\s+|[^\s]+/gu) || [];
}

function minContentWidth(o, ctx) {
  let widest = o.style.textSize;
  for (const glyph of graphemes(String(o.text ?? ''))) {
    if (glyph !== '\n') widest = Math.max(widest, ctx.measureText(glyph).width);
  }
  return widest;
}

function splitLongToken(token, maxWidth, ctx) {
  const parts = [];
  let part = '';
  for (const glyph of graphemes(token)) {
    if (part && ctx.measureText(part + glyph).width > maxWidth) {
      parts.push(part);
      part = glyph;
    } else {
      part += glyph;
    }
  }
  if (part || !parts.length) parts.push(part);
  return parts;
}

// Soft-wrap a single manually-delimited paragraph. Source text is never
// rewritten: these strings exist only in the transient render layout.
function wrapParagraph(text, maxWidth, ctx) {
  if (text === '') return [''];
  const lines = [];
  let line = '';

  for (const token of words(text)) {
    const whitespace = /^\s+$/u.test(token);
    if (!line && ctx.measureText(token).width <= maxWidth) {
      line = token;
      continue;
    }
    if (line && ctx.measureText(line + token).width <= maxWidth) {
      line += token;
      continue;
    }
    if (line) {
      // Whitespace at a soft boundary has no visible ink. Do not let it turn
      // into a phantom blank line, while still retaining it in o.text.
      if (!/^\s+$/u.test(line)) lines.push(line);
      line = '';
      if (whitespace) continue;
    }

    const chunks = ctx.measureText(token).width <= maxWidth
      ? [token]
      : splitLongToken(token, maxWidth, ctx);
    for (let i = 0; i < chunks.length - 1; i++) lines.push(chunks[i]);
    line = chunks.at(-1) || '';
  }

  if (line || !lines.length) lines.push(line);
  return lines;
}

// The sole geometry source for painting, bounds, hit-testing and handles.
function layout(o) {
  const ctx = ctxFor(o);
  const sourceLines = String(o.text ?? '').split('\n');
  const requested = Number.isFinite(o.boxWidth) && o.boxWidth > 0 ? o.boxWidth : null;
  const fixed = requested !== null;
  const width = fixed ? Math.max(requested, minContentWidth(o, ctx)) : null;
  const lines = fixed
    ? sourceLines.flatMap((line) => wrapParagraph(line, width, ctx))
    : sourceLines;
  let naturalWidth = 0;
  for (const line of lines) naturalWidth = Math.max(naturalWidth, ctx.measureText(line).width);
  const w = fixed ? width : naturalWidth;
  const lineH = o.style.textSize * LH;
  return {
    lines,
    w,
    h: Math.max(1, lines.length) * lineH,
    lineH,
    align: textAlign(o),
    pad: PAD,
    fixed,
  };
}

function localToWorld(o, p) {
  const a = o.angle || 0;
  const cos = Math.cos(a), sin = Math.sin(a);
  return { x: o.x + p.x * cos - p.y * sin, y: o.y + p.x * sin + p.y * cos };
}

function worldToLocal(o, p) {
  const a = -(o.angle || 0);
  const cos = Math.cos(a), sin = Math.sin(a);
  const dx = p.x - o.x, dy = p.y - o.y;
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
}

function xAxis(o) {
  const a = o.angle || 0;
  return { x: Math.cos(a), y: Math.sin(a) };
}

// World-space position of the rotation handle (40 screen-px above the anchor,
// rotated by the object's current angle).
function rotHandlePos(o, env) {
  const a = o.angle || 0, off = env.px(40);
  return { x: o.x + off * Math.sin(a), y: o.y - off * Math.cos(a) };
}

function sideHandlePos(o, side, m = layout(o)) {
  const outerHalfW = m.w / 2 + m.pad;
  return localToWorld(o, { x: side * outerHalfW, y: m.h / 2 });
}

function render(ctx, o, env) {
  const fs = o.style.textSize;
  const m = layout(o);
  ctx.save();
  ctx.translate(o.x, o.y);
  if (o.angle) ctx.rotate(o.angle);
  ctx.font = `${fs}px ${FONT}`;
  ctx.textAlign = m.align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(-m.w / 2 - m.pad, -m.pad, m.w + m.pad * 2, m.h + m.pad * 2);
  ctx.fillStyle = o.style.color;
  const tx = m.align === 'left' ? -m.w / 2 : m.align === 'right' ? m.w / 2 : 0;
  for (let i = 0; i < m.lines.length; i++) {
    ctx.fillText(m.lines[i], tx, (i + 0.5) * m.lineH);
  }
  if (env?.isSelected(o.id)) {
    ctx.strokeStyle = env.accent;
    ctx.lineWidth = env.px(1);
    ctx.globalAlpha = 0.75;
    ctx.setLineDash([]);
    ctx.strokeRect(-m.w / 2 - m.pad, -m.pad, m.w + m.pad * 2, m.h + m.pad * 2);
  }
  ctx.restore();
  return m;
}

function applyEditorMeta(o, meta = {}) {
  const align = VALID_ALIGN.has(meta.textAlign) ? meta.textAlign : textAlign(o);
  o.style.textAlign = align;
  if (Number.isFinite(meta.boxWidth) && meta.boxWidth > 0) o.boxWidth = meta.boxWidth;
  else if (meta.boxWidth === null) delete o.boxWidth;
}

export const type = {
  draw(ctx, o, env) {
    render(ctx, o, env);
    // Draw stem connecting the top-centre anchor to the rotation handle.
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
    const m = layout(o);
    const left = -m.w / 2 - m.pad, right = m.w / 2 + m.pad;
    const top = -m.pad, bottom = m.h + m.pad;
    const pts = [
      localToWorld(o, { x: left, y: top }),
      localToWorld(o, { x: right, y: top }),
      localToWorld(o, { x: right, y: bottom }),
      localToWorld(o, { x: left, y: bottom }),
    ];
    return {
      minX: Math.min(...pts.map((p) => p.x)), minY: Math.min(...pts.map((p) => p.y)),
      maxX: Math.max(...pts.map((p) => p.x)), maxY: Math.max(...pts.map((p) => p.y)),
    };
  },

  hitTest(o, p, env) {
    const m = layout(o);
    // Existing-object handles only become active after selection, preventing a
    // first click near an edge from unexpectedly resizing the text box.
    if (env.isSelected(o.id)) {
      const left = sideHandlePos(o, -1, m);
      const right = sideHandlePos(o, 1, m);
      if (Math.hypot(left.x - p.x, left.y - p.y) <= env.px(10)) return { part: 'handle', id: 'width-left' };
      if (Math.hypot(right.x - p.x, right.y - p.y) <= env.px(10)) return { part: 'handle', id: 'width-right' };
      const rh = rotHandlePos(o, env);
      if (Math.hypot(rh.x - p.x, rh.y - p.y) <= env.px(10)) return { part: 'handle', id: 'rotate' };
    }
    // Position handle (top-centre anchor).
    if (Math.hypot(o.x - p.x, o.y - p.y) <= env.px(7)) return { part: 'handle', id: 'pos' };
    const local = worldToLocal(o, p);
    const hitPad = env.px(4);
    if (local.x >= -m.w / 2 - m.pad - hitPad && local.x <= m.w / 2 + m.pad + hitPad &&
        local.y >= -m.pad - hitPad && local.y <= m.h + m.pad + hitPad) return { part: 'body' };
    return null;
  },

  handles(o, env) {
    const m = layout(o);
    return [
      { id: 'pos', x: o.x, y: o.y },
      { id: 'width-left', ...sideHandlePos(o, -1, m) },
      { id: 'width-right', ...sideHandlePos(o, 1, m) },
      { id: 'rotate', kind: 'rotate', ...rotHandlePos(o, env) },
    ];
  },

  moveHandle(o, id, p, env) {
    if (id === 'rotate') {
      let a = Math.atan2(p.x - o.x, -(p.y - o.y));
      if (env?.shiftDown) { const s = 15 * Math.PI / 180; a = Math.round(a / s) * s; }
      o.angle = a;
      return;
    }
    if (id === 'width-left' || id === 'width-right') {
      const m = layout(o);
      const axis = xAxis(o);
      const outerHalfW = m.w / 2 + m.pad;
      const movingLeft = id === 'width-left';
      const fixedSign = movingLeft ? 1 : -1;
      const fixed = {
        x: o.x + axis.x * outerHalfW * fixedSign,
        y: o.y + axis.y * outerHalfW * fixedSign,
      };
      const towardMovingSide = movingLeft ? -1 : 1;
      const projectedOuterWidth = towardMovingSide * ((p.x - fixed.x) * axis.x + (p.y - fixed.y) * axis.y);
      const minW = minContentWidth(o, ctxFor(o));
      const contentWidth = Math.max(minW, projectedOuterWidth - m.pad * 2);
      const newOuterWidth = contentWidth + m.pad * 2;
      o.x = fixed.x + axis.x * towardMovingSide * newOuterWidth / 2;
      o.y = fixed.y + axis.y * towardMovingSide * newOuterWidth / 2;
      o.boxWidth = contentWidth;
      return;
    }
    o.x = p.x;
    o.y = p.y;
  },

  translate(o, dx, dy) { o.x += dx; o.y += dy; },

  // Text gets its own editor entrypoint so text, alignment and width metadata
  // land in one undo step. select.js prefers beginEdit over generic editText.
  beginEdit(o, env) {
    const initialText = String(o.text ?? '');
    const initialAlign = textAlign(o);
    // Use the effective rendered width for malformed/legacy data whose stored
    // width is narrower than a single grapheme, so the DOM editor and canvas
    // agree without eagerly mutating the scene.
    const initialWidth = Number.isFinite(o.boxWidth) && o.boxWidth > 0 ? layout(o).w : undefined;
    env.beginTextInput({
      worldPos: { x: o.x, y: o.y },
      fontSize: o.style.textSize,
      color: o.style.color,
      anchor: 'top',
      angle: o.angle || 0,
      multiline: true,
      initial: initialText,
      boxWidth: initialWidth,
      textAlign: initialAlign,
      onCommit: (text, meta = {}) => {
        const nextAlign = VALID_ALIGN.has(meta.textAlign) ? meta.textAlign : initialAlign;
        const nextWidth = Number.isFinite(meta.boxWidth) && meta.boxWidth > 0
          ? meta.boxWidth
          : meta.boxWidth === null ? undefined : initialWidth;
        if (text.trim() === '') {
          env.scene.commit();
          env.scene.remove(o.id);
          env.requestRender();
          return;
        }
        if (text === initialText && nextAlign === initialAlign && nextWidth === initialWidth) {
          env.requestRender();
          return;
        }
        env.scene.commit();
        o.text = text;
        applyEditorMeta(o, { textAlign: nextAlign, boxWidth: nextWidth ?? null });
        env.requestRender();
      },
      onCancel: () => env.requestRender(),
    });
  },

  // Kept for external callers that still consume the generic text contract.
  editText(o) {
    return {
      get: () => o.text,
      set: (text) => { o.text = text; },
      pos: () => ({ x: o.x, y: o.y }),
      angle: o.angle || 0,
      boxWidth: o.boxWidth,
      textAlign: textAlign(o),
    };
  },
};

let st = null;
const reset = () => { st = null; };

function creationGeometry(state, env) {
  const dx = state.cur.x - state.start.x;
  if (Math.abs(dx) <= env.px(DRAG_THRESHOLD_PX)) {
    return { pos: { ...state.start }, boxWidth: undefined };
  }
  return {
    pos: { x: (state.start.x + state.cur.x) / 2, y: state.start.y },
    boxWidth: Math.max(style.current.textSize, Math.abs(dx) - PAD * 2),
  };
}

export const tool = {
  reset,

  onPointerDown(p) {
    if (st) return;
    st = { start: { ...p }, cur: { ...p }, editing: false };
  },

  onPointerMove(p) {
    if (!st || st.editing) return;
    st.cur = { ...p };
  },

  onPointerUp(p, env) {
    if (!st || st.editing) return;
    st.cur = { ...p };
    const { pos, boxWidth } = creationGeometry(st, env);
    const initialAlign = VALID_ALIGN.has(style.current.textAlign) ? style.current.textAlign : 'center';
    st.editing = true;
    env.beginTextInput({
      worldPos: pos,
      anchor: 'top',
      fontSize: style.current.textSize,
      color: style.current.color,
      multiline: true,
      initial: '',
      boxWidth,
      textAlign: initialAlign,
      onCommit: (text, meta = {}) => {
        if (text.trim()) {
          const objStyle = style.snapshot(false);
          objStyle.textAlign = VALID_ALIGN.has(meta.textAlign) ? meta.textAlign : initialAlign;
          const obj = { kind: 'text', style: objStyle, x: pos.x, y: pos.y, text, angle: 0 };
          const committedWidth = Number.isFinite(meta.boxWidth) && meta.boxWidth > 0 ? meta.boxWidth : boxWidth;
          if (Number.isFinite(committedWidth) && committedWidth > 0) obj.boxWidth = committedWidth;
          env.addObject(obj);
        }
        reset();
      },
      onCancel: () => reset(),
    });
  },

  onKeyDown(ev) {
    if (ev.key === 'Escape' && st && !st.editing) { reset(); return true; }
    return false;
  },

  drawPreview(ctx, env) {
    if (!st || st.editing) return;
    const { pos, boxWidth } = creationGeometry(st, env);
    if (!boxWidth) return;
    const h = style.current.textSize * LH;
    ctx.save();
    ctx.strokeStyle = env.accent;
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.lineWidth = env.px(1);
    ctx.setLineDash([env.px(4), env.px(3)]);
    ctx.fillRect(pos.x - boxWidth / 2 - PAD, pos.y - PAD, boxWidth + PAD * 2, h + PAD * 2);
    ctx.strokeRect(pos.x - boxWidth / 2 - PAD, pos.y - PAD, boxWidth + PAD * 2, h + PAD * 2);
    ctx.restore();
  },
};

export default { id: 'text', hotkey: 't', icon: 'ic-text', label: '文字', group: 3, isDimension: false, tool, type };

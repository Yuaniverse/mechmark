// ===== Feature Control Frame (特徵管制框, ISO 1101 / ASME Y14.5) =====
// Same 3-click bent-leader gesture as leader.js (tip → elbow → shoulder), but
// instead of free text the shoulder carries a compartmented frame: geometric
// characteristic symbol | tolerance value (Ø/Ⓜ/Ⓛ) | up to 3 datum refs. The
// content is entered through a structured popup (fcf-editor.js), not typed —
// an FCF is structured data, not a sentence. Press R (select mode) to
// hide/show the leader for a frame-only placement (toggleArrow contract,
// dispatched by main.js the same way as balloon.js's arrow toggle).

import { sub, add, scale, norm, dist, distToSegment, angleOf } from '../geom.js';
import { strokePath, drawIsoArrow, arrowLen, setFont, measureLabel } from '../draw.js';
import { drawGdtSymbol, drawModifierCircle } from '../gdt-symbols.js';
import * as style from '../style.js';

const toleranceText = (frame) => (frame.diameter ? 'Ø' : '') + (frame.tolerance || '0');

// Cell widths only depend on style + frame content, not on ctx state, so this
// can run with a shared offscreen ctx (bounds()/hitTest() need no live ctx).
function layoutFrame(o) {
  const c = layoutFrame._cv || (layoutFrame._cv = document.createElement('canvas').getContext('2d'));
  const fs = o.style.textSize;
  const H = 2 * fs;
  const symW = H;
  const tolTextW = measureLabel(c, toleranceText(o.frame), fs);
  const tolW = tolTextW + (o.frame.modifier ? 1.3 * fs : 0) + fs;
  const datumWidths = (o.frame.datums || []).map((d) => {
    const letterW = measureLabel(c, d.letter || '', fs);
    return Math.max(0.9 * H, letterW + (d.modifier ? 1.3 * fs : 0) + 0.8 * fs);
  });
  const cellWidths = [symW, tolW, ...datumWidths];
  return { fs, H, cellWidths, totalW: cellWidths.reduce((a, b) => a + b, 0) };
}

// World-space frame rectangle. Anchored at shoulderEnd on whichever side the
// shoulder approaches from (mirrors leader.js's label anchoring); vertically
// centred on shoulderEnd so the leader enters at the frame's mid-height.
function frameBox(o) {
  const { H, cellWidths, totalW } = layoutFrame(o);
  const right = o.shoulderEnd.x >= o.elbow.x;
  const minX = right ? o.shoulderEnd.x : o.shoulderEnd.x - totalW;
  return { minX, maxX: minX + totalW, minY: o.shoulderEnd.y - H / 2, maxY: o.shoulderEnd.y + H / 2, cellWidths };
}

function render(ctx, o, env) {
  const col = o.style.color, lw = o.style.lineWidth, fs = o.style.textSize;
  if (o.leader) {
    const aL = arrowLen(lw), dt = norm(sub(o.elbow, o.tip));
    const cut = Math.min(0.72 * aL, dist(o.tip, o.elbow) * 0.5);
    strokePath(ctx, [add(o.tip, scale(dt, cut)), o.elbow, o.shoulderEnd], { color: col, width: lw });
    drawIsoArrow(ctx, o.tip, angleOf(sub(o.tip, o.elbow)), aL, col);
  }
  const box = frameBox(o);
  o._frameBox = box;
  const { cellWidths } = box;
  const w = box.maxX - box.minX, h = box.maxY - box.minY;
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(box.minX, box.minY, w, h);
  ctx.restore();
  const xs = [box.minX];
  for (const cw of cellWidths) xs.push(xs[xs.length - 1] + cw);
  strokePath(ctx, [
    { x: box.minX, y: box.minY }, { x: box.maxX, y: box.minY },
    { x: box.maxX, y: box.maxY }, { x: box.minX, y: box.maxY }, { x: box.minX, y: box.minY },
  ], { color: col, width: lw });
  for (let i = 1; i < xs.length - 1; i++) {
    strokePath(ctx, [{ x: xs[i], y: box.minY }, { x: xs[i], y: box.maxY }], { color: col, width: lw });
  }
  const cy = (box.minY + box.maxY) / 2;
  drawGdtSymbol(ctx, o.frame.symbol, xs[0] + cellWidths[0] / 2, cy, 1.15 * fs, col, lw);

  setFont(ctx, fs);
  ctx.fillStyle = col;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const tolText = toleranceText(o.frame);
  const tolTextW = measureLabel(ctx, tolText, fs);
  const tolModW = o.frame.modifier ? 1.3 * fs : 0;
  const tolStart = xs[1] + (cellWidths[1] - (tolTextW + tolModW)) / 2;
  ctx.fillText(tolText, tolStart, cy);
  if (o.frame.modifier) drawModifierCircle(ctx, o.frame.modifier, tolStart + tolTextW + 0.65 * fs, cy, fs, col, lw);

  const datums = o.frame.datums || [];
  for (let i = 0; i < datums.length; i++) {
    const d = datums[i];
    const cellX0 = xs[2 + i], cellW = cellWidths[2 + i];
    const letterW = measureLabel(ctx, d.letter, fs);
    const dModW = d.modifier ? 1.3 * fs : 0;
    const start = cellX0 + (cellW - (letterW + dModW)) / 2;
    ctx.fillText(d.letter, start, cy);
    if (d.modifier) drawModifierCircle(ctx, d.modifier, start + letterW + 0.65 * fs, cy, fs, col, lw);
  }
}

export const type = {
  draw(ctx, o, env) { render(ctx, o, env); },
  bounds(o) {
    const box = frameBox(o);
    const xs = [box.minX, box.maxX], ys = [box.minY, box.maxY];
    if (o.leader) { xs.push(o.tip.x, o.elbow.x); ys.push(o.tip.y, o.elbow.y); }
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  },
  hitTest(o, p, env) {
    for (const h of type.handles(o)) if (dist(h, p) <= env.px(7)) return { part: 'handle', id: h.id };
    const box = frameBox(o);
    if (p.x >= box.minX && p.x <= box.maxX && p.y >= box.minY && p.y <= box.maxY) return { part: 'body' };
    if (o.leader && (distToSegment(p, o.tip, o.elbow) <= env.px(7) || distToSegment(p, o.elbow, o.shoulderEnd) <= env.px(7))) return { part: 'body' };
    return null;
  },
  handles(o) {
    if (o.leader) return [{ id: 'tip', x: o.tip.x, y: o.tip.y }, { id: 'elbow', x: o.elbow.x, y: o.elbow.y }, { id: 'shoulder', x: o.shoulderEnd.x, y: o.shoulderEnd.y }];
    const box = frameBox(o);
    return [{ id: 'frame', x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 }];
  },
  moveHandle(o, id, p) {
    if (id === 'tip') o.tip = { ...p };
    else if (id === 'elbow') { o.elbow = { ...p }; o.shoulderEnd = { x: o.shoulderEnd.x, y: o.elbow.y }; }
    else if (id === 'shoulder') o.shoulderEnd = { x: p.x, y: o.elbow.y };
    else if (id === 'frame') {
      const box = frameBox(o);
      const dx = p.x - (box.minX + box.maxX) / 2, dy = p.y - (box.minY + box.maxY) / 2;
      o.tip = { x: o.tip.x + dx, y: o.tip.y + dy };
      o.elbow = { x: o.elbow.x + dx, y: o.elbow.y + dy };
      o.shoulderEnd = { x: o.shoulderEnd.x + dx, y: o.shoulderEnd.y + dy };
    }
  },
  translate(o, dx, dy) {
    o.tip = { x: o.tip.x + dx, y: o.tip.y + dy };
    o.elbow = { x: o.elbow.x + dx, y: o.elbow.y + dy };
    o.shoulderEnd = { x: o.shoulderEnd.x + dx, y: o.shoulderEnd.y + dy };
  },
  // Frame stays upright. With a leader: like leader.js (turn tip + elbow,
  // rebuild the horizontal shoulder). Without one: move the frame centre.
  rotate90(o, R) {
    if (!o.leader) {
      const b = frameBox(o);
      const c = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 }, c2 = R(c);
      type.translate(o, c2.x - c.x, c2.y - c.y);
      return;
    }
    const len = Math.abs(o.shoulderEnd.x - o.elbow.x);
    o.tip = R(o.tip); o.elbow = R(o.elbow);
    const right = o.elbow.x >= o.tip.x;
    o.shoulderEnd = { x: o.elbow.x + (right ? len : -len), y: o.elbow.y };
  },
  toggleArrow(o) { o.leader = !o.leader; },
  // With the leader hidden, the sole handle sits at the frame's centre — right
  // where a user would double-click to edit it. Let that one fall through to
  // beginEdit (below) instead of being swallowed as a no-op handle double-click.
  doubleClickHandle(o, id) { return id !== 'frame'; },
  beginEdit(o, env) {
    const box = frameBox(o);
    const initial = JSON.parse(JSON.stringify(o.frame));
    env.beginFcfEditor({
      worldPos: { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 },
      frame: JSON.parse(JSON.stringify(initial)),
      onCommit: (frame) => {
        // Esc, or committing an unchanged editor, must leave history untouched.
        if (JSON.stringify(frame) !== JSON.stringify(initial)) {
          env.scene.commit();
          o.frame = frame;
        }
        env.requestRender();
      },
      onCancel: () => env.requestRender(),
    });
  },
};

let st = null;
let lastUsed = { symbol: 'position', diameter: false, tolerance: '0.1', modifier: null, datums: [] };
const reset = () => { st = null; };

function makeObj(s) {
  return {
    kind: 'fcf', style: style.snapshot(true), leader: true,
    tip: { ...s.tip }, elbow: { ...s.elbow }, shoulderEnd: { ...s.shoulderEnd },
    frame: { ...lastUsed, datums: lastUsed.datums.map((d) => ({ ...d })) },
  };
}

export const tool = {
  reset,
  onPointerDown(p, env) {
    if (!st) { st = { stage: 1, tip: { ...p } }; return; }
    if (st.stage === 1) { st.elbow = { ...p }; st.shoulderEnd = { x: p.x, y: p.y }; st.stage = 2; return; }
    if (st.stage === 2) {
      st.shoulderEnd = { x: p.x, y: st.elbow.y };
      const obj = makeObj(st);
      st.stage = 3;
      env.beginFcfEditor({
        worldPos: obj.shoulderEnd,
        frame: JSON.parse(JSON.stringify(obj.frame)),
        onCommit: (frame) => { lastUsed = frame; env.addObject({ ...obj, frame }); reset(); },
        onCancel: () => reset(),
      });
    }
  },
  onPointerMove(p) {
    if (!st) return;
    if (st.stage === 1) st._preview = { ...p };
    else if (st.stage === 2) st.shoulderEnd = { x: p.x, y: st.elbow.y };
  },
  onKeyDown(ev) { if (ev.key === 'Escape' && st && st.stage < 3) { reset(); return true; } return false; },
  drawPreview(ctx, env) {
    if (!st) return;
    if (st.stage === 1 && st._preview) {
      strokePath(ctx, [st.tip, st._preview], { color: style.current.color, width: style.current.dimLineWidth });
      drawIsoArrow(ctx, st.tip, angleOf(sub(st.tip, st._preview)), arrowLen(style.current.dimLineWidth), style.current.color);
    } else if (st.stage === 2) {
      render(ctx, makeObj(st), env);
    }
  },
};

export default { id: 'fcf', hotkey: 'f', icon: 'ic-fcf', label: '形位公差框', group: 2, isDimension: true, tool, type };

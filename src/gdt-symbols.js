// ===== GD&T geometric characteristic symbols (ISO 1101 / ASME Y14.5) =====
// Drawn as canvas vector paths, not Unicode glyphs: system/web fonts don't
// reliably contain U+2316 ⌖, U+23E5 ⏥, U+232D ⌭, U+2313 ⌓, U+2330 ⌰ etc, so
// relying on them would make on-screen rendering and exported PNGs depend on
// whichever fallback font Windows happens to pick. All 14 characteristics are
// simple lines/arcs — drawing them ourselves keeps screen and export
// (io.js renderToCanvas re-runs the same draw code) pixel-identical.

import { FONT } from './draw.js';
import { fromAngle, perp } from './geom.js';

// Filled ISO-style arrowhead ending at (bx,by), shaft drawn from (ax,ay).
// Coordinates already in local (h-scaled) space.
function runoutArrow(ctx, h, ax, ay, bx, by) {
  ctx.beginPath();
  ctx.moveTo(ax * h, ay * h);
  ctx.lineTo(bx * h, by * h);
  ctx.stroke();
  const angle = Math.atan2((by - ay) * h, (bx - ax) * h);
  const L = 0.5 * h, w = 0.18 * h;
  ctx.save();
  ctx.translate(bx * h, by * h);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-L, -w);
  ctx.lineTo(-0.68 * L, 0);
  ctx.lineTo(-L, w);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Each draw(ctx, h) runs with ctx already translated to the symbol's centre
// and stroke/fill colour + lineWidth preset; h = half the symbol's drawing
// size. Coordinates below are expressed in units of h.
export const GDT_SYMBOLS = [
  {
    id: 'straightness', label: '真直度',
    draw(ctx, h) {
      ctx.beginPath();
      ctx.moveTo(-0.85 * h, 0); ctx.lineTo(0.85 * h, 0);
      ctx.stroke();
    },
  },
  {
    id: 'flatness', label: '真平度',
    draw(ctx, h) {
      ctx.beginPath();
      ctx.moveTo(-0.9 * h, 0.55 * h); ctx.lineTo(-0.3 * h, -0.55 * h);
      ctx.lineTo(0.9 * h, -0.55 * h); ctx.lineTo(0.3 * h, 0.55 * h);
      ctx.closePath();
      ctx.stroke();
    },
  },
  {
    id: 'circularity', label: '真圓度',
    draw(ctx, h) {
      ctx.beginPath();
      ctx.arc(0, 0, 0.7 * h, 0, Math.PI * 2);
      ctx.stroke();
    },
  },
  {
    id: 'cylindricity', label: '圓柱度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.arc(0, 0, 0.5 * h, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-0.95 * h, 0.8 * h); ctx.lineTo(-0.45 * h, -0.8 * h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0.45 * h, 0.8 * h); ctx.lineTo(0.95 * h, -0.8 * h); ctx.stroke();
    },
  },
  {
    id: 'profileLine', label: '曲線輪廓度',
    draw(ctx, h) {
      ctx.beginPath();
      ctx.arc(0, 0.35 * h, 0.8 * h, Math.PI, 0);
      ctx.stroke();
    },
  },
  {
    id: 'profileSurface', label: '曲面輪廓度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.arc(0, 0.35 * h, 0.8 * h, Math.PI, 0); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-0.8 * h, 0.35 * h); ctx.lineTo(0.8 * h, 0.35 * h); ctx.stroke();
    },
  },
  {
    id: 'angularity', label: '傾斜度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.moveTo(-0.8 * h, 0.65 * h); ctx.lineTo(0.8 * h, 0.65 * h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-0.8 * h, 0.65 * h); ctx.lineTo(0.55 * h, -0.7 * h); ctx.stroke();
    },
  },
  {
    id: 'perpendicularity', label: '垂直度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.moveTo(-0.8 * h, 0.65 * h); ctx.lineTo(0.8 * h, 0.65 * h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, 0.65 * h); ctx.lineTo(0, -0.7 * h); ctx.stroke();
    },
  },
  {
    id: 'parallelism', label: '平行度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.moveTo(-0.55 * h, 0.8 * h); ctx.lineTo(0.05 * h, -0.8 * h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-0.05 * h, 0.8 * h); ctx.lineTo(0.55 * h, -0.8 * h); ctx.stroke();
    },
  },
  {
    id: 'position', label: '位置度',
    draw(ctx, h) {
      // ⊕ — the crosshair EXTENDS BEYOND the circle on all four sides (the
      // defining feature of the ISO 1101 position symbol), not just to the rim.
      ctx.beginPath(); ctx.arc(0, 0, 0.6 * h, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.95 * h, 0); ctx.lineTo(0.95 * h, 0);
      ctx.moveTo(0, -0.95 * h); ctx.lineTo(0, 0.95 * h);
      ctx.stroke();
    },
  },
  {
    id: 'concentricity', label: '同心度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.arc(0, 0, 0.35 * h, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(0, 0, 0.75 * h, 0, Math.PI * 2); ctx.stroke();
    },
  },
  {
    id: 'symmetry', label: '對稱度',
    draw(ctx, h) {
      ctx.beginPath();
      ctx.moveTo(-0.5 * h, -0.5 * h); ctx.lineTo(0.5 * h, -0.5 * h);
      ctx.moveTo(-0.85 * h, 0); ctx.lineTo(0.85 * h, 0);
      ctx.moveTo(-0.5 * h, 0.5 * h); ctx.lineTo(0.5 * h, 0.5 * h);
      ctx.stroke();
    },
  },
  {
    id: 'runoutCircular', label: '圓偏轉度',
    draw(ctx, h) { runoutArrow(ctx, h, -0.6, 0.65, 0.55, -0.5); },
  },
  {
    id: 'runoutTotal', label: '總偏轉度',
    draw(ctx, h) {
      ctx.beginPath(); ctx.moveTo(-0.85 * h, 0.65 * h); ctx.lineTo(-0.05 * h, 0.65 * h); ctx.stroke();
      runoutArrow(ctx, h, -0.85, 0.65, 0.05, -0.5);
      runoutArrow(ctx, h, -0.05, 0.65, 0.85, -0.5);
    },
  },
];

const byId = new Map(GDT_SYMBOLS.map((s) => [s.id, s]));

// cx,cy = symbol centre in the caller's current transform; size = full
// drawing size (roughly the FCF symbol-cell edge length).
export function drawGdtSymbol(ctx, id, cx, cy, size, color, lineWidth) {
  const sym = byId.get(id);
  if (!sym) return;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  sym.draw(ctx, size / 2);
  ctx.restore();
}

// Ⓜ / Ⓛ material-condition modifier: a circled letter. size = font-size-ish
// scale (matches drawGdtSymbol's `size` so the two read consistently).
export function drawModifierCircle(ctx, letter, cx, cy, size, color, lineWidth) {
  const r = 0.62 * size, fs = size * 0.78;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.font = `${fs}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(letter, cx, cy + fs * 0.04);
  ctx.restore();
}

// Half-base of the datum triangle as a fraction of its height. Exported so
// callers can work out how deep the stem must sink to match the triangle's
// local width (see datumStemSink).
export const DATUM_TRI_HALF_W = 0.55;

// How far past the apex the stem line must run so the joint reads as one solid
// shape: the depth at which the triangle is exactly as wide as the stem. Any
// shallower and the stem's square butt end is wider than the triangle there,
// leaving a pinched notch on both flanks.
export function datumStemSink(size, lineWidth) {
  return Math.min(lineWidth / (2 * DATUM_TRI_HALF_W), size);
}

// Solid datum triangle (ASME Y14.5): the FLAT BASE sits at `anchor` (touching
// the feature), straddling it perpendicular to `angle`; the APEX points
// toward the datum box so the stem line meets the triangle at a single point,
// not along its edge. `angle` = direction from the datum box toward anchor.
export function drawDatumTriangle(ctx, anchor, angle, size, color) {
  const dir = fromAngle(angle);
  const apex = { x: anchor.x - dir.x * size, y: anchor.y - dir.y * size };
  const p = perp(dir);
  const halfW = size * DATUM_TRI_HALF_W;
  const b1 = { x: anchor.x + p.x * halfW, y: anchor.y + p.y * halfW };
  const b2 = { x: anchor.x - p.x * halfW, y: anchor.y - p.y * halfW };
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(apex.x, apex.y);
  ctx.lineTo(b1.x, b1.y);
  ctx.lineTo(b2.x, b2.y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// Small standalone <canvas> rendering of a symbol, for the FCF editor's
// symbol-picker grid. dpr-aware so it stays crisp on HiDPI displays.
export function symbolThumbnail(id, px, color = '#1f2430') {
  const dpr = window.devicePixelRatio || 1;
  const cv = document.createElement('canvas');
  cv.width = px * dpr;
  cv.height = px * dpr;
  cv.style.width = px + 'px';
  cv.style.height = px + 'px';
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  drawGdtSymbol(ctx, id, px / 2, px / 2, px * 0.8, color, Math.max(1.2, px * 0.07));
  return cv;
}

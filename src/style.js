// ===== Current-style system (PRD §5 / FR-STYLE) =====
// One set of "current" visual attributes. New objects inherit a snapshot.
// Selecting objects can override per-object live; the style bar reflects the
// current values (and, when a selection exists, the selection's values).

import { clamp } from './geom.js';

const listeners = new Set();

export const current = {
  lineWidth: 2.5,    // markup default (PRD FR-STYLE: marks 2.5)
  dimLineWidth: 1.4, // dimension lines default thinner (FR-STYLE-4)
  textSize: 15,
  textAlign: 'center', // free-text paragraph alignment: 'left' | 'center' | 'right'
  color: '#E5342B',  // stroke / line / border colour
  lineStyle: 'solid', // 'solid' | 'dashed' — fallback for pen/revcloud/baseline/select
  shapeLineStyle: 'solid', // 'solid' | 'dashed' — remembered separately for rect + ellipse
  strokeLineStyle: 'solid', // 'solid' | 'dashed' — remembered separately for line + arrow
  arrowEnds: 'one',   // 'one' | 'both' — arrow tool only
  arrowHead: 'arrow', // 'arrow' | 'dot' — arrow tool head style
  dimArrowEnds: 'both', // 'both' | 'one' — linear dimension arrowheads
  fillColor: null,    // shape fill: null = no fill (rect/ellipse only)
  fillAlpha: 1,       // fill opacity — opaque by default (PowerPoint-like)
  hlColor: '#FACC15', // highlighter default colour (yellow) — its own remembered style
  hlWidth: 15,        // highlighter default stroke width
};

export const RANGE = {
  lineWidth: [1, 20, 0.5],
  dimLineWidth: [0.5, 20, 0.5],
  textSize: [10, 80, 1],
  hlWidth: [2, 40, 1], // highlighter can be much wider than a pen
};

export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { listeners.forEach((fn) => fn(current)); }

export function set(key, value) {
  if (RANGE[key]) {
    const [lo, hi] = RANGE[key];
    value = clamp(value, lo, hi);
  }
  current[key] = value;
  emit();
}

export function step(key, dir) {
  const [lo, hi, stepBy] = RANGE[key];
  set(key, clamp(Math.round((current[key] + dir * stepBy) / stepBy) * stepBy, lo, hi));
}

// Dash pattern for a given style + line width (null = solid).
export function dashFor(lineStyle, width) {
  return lineStyle === 'dashed' ? [Math.max(4, width * 2.5), Math.max(3, width * 1.8)] : null;
}

// Which `current` key a given tool id / object kind's dashed-or-solid choice
// is remembered under. Shapes (rect/ellipse) and strokes (line/arrow) each
// share their own remembered value; everything else falls back to `lineStyle`.
export function lineStyleKeyFor(kindOrToolId) {
  if (kindOrToolId === 'rect' || kindOrToolId === 'ellipse') return 'shapeLineStyle';
  if (kindOrToolId === 'line' || kindOrToolId === 'arrow') return 'strokeLineStyle';
  return 'lineStyle';
}

// A fresh style snapshot for a newly created object. `isDimension` selects the
// thinner dimension line width. `kind` (tool id / object kind) selects which
// remembered lineStyle to use — see lineStyleKeyFor.
export function snapshot(isDimension = false, kind) {
  return {
    lineWidth: isDimension ? current.dimLineWidth : current.lineWidth,
    textSize: current.textSize,
    textAlign: current.textAlign,
    color: current.color,
    lineStyle: current[lineStyleKeyFor(kind)],
    arrowEnds: current.arrowEnds,
    arrowHead: current.arrowHead,
    dimArrowEnds: current.dimArrowEnds,
    fillColor: current.fillColor,
    fillAlpha: current.fillAlpha,
  };
}

// rgba() string for a hex fill colour at the given alpha. null → no fill.
export function fillStyleFor(hex, alpha = current.fillAlpha) {
  if (!hex || hex === 'none') return null;
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(n.slice(0, 2), 16), g = parseInt(n.slice(2, 4), 16), b = parseInt(n.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

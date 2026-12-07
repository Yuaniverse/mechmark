// ===== Current-style system (PRD §5 / FR-STYLE) =====
// One set of "current" visual attributes. New objects inherit a snapshot.
// Selecting objects can override per-object live; the style bar reflects the
// current values (and, when a selection exists, the selection's values).

import { clamp } from './geom.js';

const listeners = new Set();

export const current = {
  lineWidth: 2.5,    // markup default (PRD FR-STYLE: marks 2.5)
  leaderLineWidth: 1.5, // leader remembers its own stroke width
  balloonLineWidth: 1.5, // balloon remembers its own stroke width
  dimLineWidth: 1.4, // dimension lines default thinner (FR-STYLE-4)
  textSize: 15,
  textAlign: 'center', // free-text paragraph alignment: 'left' | 'center' | 'right'
  color: '#E5342B',  // stroke / line / border colour
  lineStyle: 'solid', // 'solid' | 'dashed'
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
  leaderLineWidth: [1, 20, 0.5],
  balloonLineWidth: [1, 20, 0.5],
  dimLineWidth: [0.5, 20, 0.5],
  textSize: [10, 80, 1],
  hlWidth: [2, 40, 1], // highlighter can be much wider than a pen
};

export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { saveSizes(); listeners.forEach((fn) => fn(current)); }

// ===== 智慧匹配 (auto-scale to image size) =====
// When on, `base` holds the user's preferred sizes for a "normal" image (one
// that fits a 1000×750 box at 100%) and `current` = base × factor for the
// loaded image. Only future objects pick this up (via snapshot); existing
// objects keep their stored style untouched.
export const SCALED_KEYS = ['lineWidth', 'leaderLineWidth', 'balloonLineWidth', 'dimLineWidth', 'textSize', 'hlWidth'];
const AUTO_REF_BOX = [1000, 750];
const AUTO_FACTOR = [0.75, 4];
// Aspect ratios (long ÷ short side) between which the viewing model blends
// from "seen whole" to "scrolled along the long side".
const AUTO_BLEND_RATIO = [1.5, 3];
export const autoScale = { on: false, factor: 1, base: null };

// Text size snaps to whole px; widths keep one decimal so defaults like 1.4
// survive ×1 and switching off unchanged.
function scaledValue(key, baseValue, factor) {
  const [lo, hi] = RANGE[key];
  const perUnit = key === 'textSize' ? 1 : 10;
  return clamp(Math.round(baseValue * factor * perUnit) / perUnit, lo, hi);
}
function applyFactor() {
  for (const k of SCALED_KEYS) current[k] = scaledValue(k, autoScale.base[k], autoScale.factor);
}

// ===== Remember line widths + text size across launches =====
// Stored in localStorage (Electron keeps it in userData, so it survives a
// reboot). With 智慧匹配 on we store the user's preference (base, x1), not the
// image-scaled value, so the next image starts from the right sizes.
const SIZES_KEY = 'mechmark.styleSizes';
function saveSizes() {
  try {
    const out = {};
    for (const k of SCALED_KEYS) {
      out[k] = autoScale.on && autoScale.base ? scaledValue(k, autoScale.base[k], 1) : current[k];
    }
    localStorage.setItem(SIZES_KEY, JSON.stringify(out));
  } catch { /* storage unavailable - sizes just won't persist */ }
}
function loadSizes() {
  try {
    const saved = JSON.parse(localStorage.getItem(SIZES_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    for (const k of SCALED_KEYS) {
      const v = Number(saved[k]);
      if (Number.isFinite(v)) current[k] = clamp(v, RANGE[k][0], RANGE[k][1]);
    }
  } catch { /* missing or corrupt - keep defaults */ }
}
// Runs before main.js turns 智慧匹配 back on, so the loaded sizes become its base.
loadSizes();

export function setAutoScale(on) {
  if (on === autoScale.on) return;
  if (on) {
    // Whatever the user has now counts as their sizes for a normal image; the open image's factor applies straight away.
    autoScale.base = {};
    for (const k of SCALED_KEYS) autoScale.base[k] = current[k];
    autoScale.on = true;
    applyFactor();
  } else {
    for (const k of SCALED_KEYS) current[k] = scaledValue(k, autoScale.base[k], 1);
    autoScale.on = false;
    autoScale.base = null;
  }
  emit();
}

// Called whenever the image size changes (load, crop, break-line, trim). The
// factor models how much the image is shrunk when someone looks at it, so
// strokes read the same thickness across images:
//  - near-square images are seen whole → shrink to fit a 4:3 box (width alone
//    made tall photos look thin);
//  - very long/wide images (long screenshots, table strips) are scrolled along
//    the long side → only the short side has to fit.
// In between, the two are blended geometrically with a smoothstep so two
// images of almost the same shape never get marks that differ by 2-3×.
export function imageScaleFactor(w, h) {
  if (!(w > 0) || !(h > 0)) return 1;
  const [bw, bh] = AUTO_REF_BOX;
  const whole = Math.max(w / bw, h / bh);
  const scrolled = h >= w ? w / bw : h / bh;
  const ratio = Math.max(w, h) / Math.min(w, h);
  const [r0, r1] = AUTO_BLEND_RATIO;
  const u = clamp((ratio - r0) / (r1 - r0), 0, 1);
  const t = u * u * (3 - 2 * u);
  const f = Math.exp(Math.log(whole) * (1 - t) + Math.log(scrolled) * t);
  return clamp(f, AUTO_FACTOR[0], AUTO_FACTOR[1]);
}
export function applyImageScale(w, h) {
  autoScale.factor = imageScaleFactor(w, h);
  if (!autoScale.on) return;
  applyFactor();
  emit();
}

export function set(key, value) {
  if (RANGE[key]) {
    const [lo, hi] = RANGE[key];
    value = clamp(value, lo, hi);
  }
  current[key] = value;
  // A manual change while auto-scale is on becomes the new proportional preference.
  if (autoScale.on && SCALED_KEYS.includes(key)) autoScale.base[key] = value / autoScale.factor;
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

// A fresh style snapshot using the requested remembered width bucket. The
// object format stays unchanged: every object still stores only style.lineWidth.
export function snapshotForWidth(widthStyleKey = 'lineWidth') {
  return {
    lineWidth: current[widthStyleKey],
    textSize: current.textSize,
    textAlign: current.textAlign,
    color: current.color,
    lineStyle: current.lineStyle,
    arrowEnds: current.arrowEnds,
    arrowHead: current.arrowHead,
    dimArrowEnds: current.dimArrowEnds,
    fillColor: current.fillColor,
    fillAlpha: current.fillAlpha,
  };
}

// Backward-compatible entry point used by all existing mark/dimension tools.
export function snapshot(isDimension = false) {
  return snapshotForWidth(isDimension ? 'dimLineWidth' : 'lineWidth');
}

// rgba() string for a hex fill colour at the given alpha. null → no fill.
export function fillStyleFor(hex, alpha = current.fillAlpha) {
  if (!hex || hex === 'none') return null;
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(n.slice(0, 2), 16), g = parseInt(n.slice(2, 4), 16), b = parseInt(n.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

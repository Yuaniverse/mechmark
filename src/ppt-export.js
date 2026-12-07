// ===== Copy for PowerPoint: scene → editable Office shapes =====
// Builds the "Art::GVML ClipFormat" clipboard package (ppt-xml.js) for the
// current document: the screenshot as a picture at the bottom, every
// annotation on top as real PowerPoint shapes, all in one group.
//
//  • line / arrow / rect / ellipse map to native PowerPoint shapes (arrowheads
//    are PowerPoint line ends, so they can be restyled there);
//  • every other kind is drawn through ppt-record.js, which turns its canvas
//    drawing into lines, freeforms and text boxes that look the same.
// Never changes the scene. The PNG copy / save paths are not touched.

import { typeFor, descriptorForKind } from './registry.js';
import { dashFor, fillStyleFor } from './style.js';
import { FONT, arrowLen } from './draw.js';
import { RecordingContext, cleanShapes, parseColor } from './ppt-record.js';
import { buildGvmlPackage, shapeBounds } from './ppt-xml.js';

export const GVML_FORMAT = 'Art::GVML ClipFormat';

function lnFor(o, extra = {}) {
  const c = parseColor(o.style?.color) || { color: 'E5342B', alpha: 1 };
  const w = Number(o.style?.lineWidth) || 1;
  return { color: c.color, alpha: c.alpha, width: w, dash: dashFor(o.style?.lineStyle, w), cap: 'butt', join: 'round', ...extra };
}
function fillFor(o) {
  // Same call as rect.js / ellipse.js, so a missing fillAlpha gets the same default.
  const rgba = fillStyleFor(o.style?.fillColor, o.style?.fillAlpha);
  return rgba ? parseColor(rgba) : null;
}

// PowerPoint sizes line ends as a multiple of the line width (sm/med/lg ≈ 2/3/5×).
// Pick the step closest to MechMark's own head (draw.js arrowLen / drawIsoArrow / drawDotHead).
const END_STEPS = [['sm', 2], ['med', 3], ['lg', 5]];
const endStep = (ratio) => END_STEPS.reduce((best, s) => (Math.abs(s[1] - ratio) < Math.abs(best[1] - ratio) ? s : best))[0];
export function arrowEnd(lineWidth, dot) {
  const w = Math.max(0.1, lineWidth), aL = arrowLen(w);
  if (dot) { const d = endStep((aL * 0.64) / w); return { type: 'oval', w: d, len: d }; }
  return { type: 'triangle', w: endStep((aL * 0.704) / w), len: endStep(aL / w) };
}

// Native PowerPoint shapes for the simple marks. null → use the recorder.
function nativeShapes(o) {
  switch (o.kind) {
    case 'line':
      return [{ t: 'line', a: { ...o.a }, b: { ...o.b }, ln: lnFor(o) }];
    case 'arrow': {
      const end = arrowEnd(Number(o.style.lineWidth) || 1, (o.style.arrowHead || 'arrow') === 'dot');
      const both = o.style.arrowEnds === 'both';
      return [{ t: 'line', a: { ...o.a }, b: { ...o.b }, ln: lnFor(o, { tail: end, head: both ? end : undefined }) }];
    }
    case 'rect': {
      const x = Math.min(o.x, o.x + o.w), y = Math.min(o.y, o.y + o.h);
      return [{ t: 'rect', x, y, w: Math.abs(o.w), h: Math.abs(o.h), rot: o.angle || 0, fill: fillFor(o), ln: lnFor(o, { join: 'miter' }) }];
    }
    case 'ellipse': {
      const rx = Math.abs(o.rx), ry = Math.abs(o.ry);
      return [{ t: 'ellipse', x: o.cx - rx, y: o.cy - ry, w: rx * 2, h: ry * 2, rot: o.angle || 0, fill: fillFor(o), ln: lnFor(o) }];
    }
    default:
      return null;
  }
}

let measureCtx = null;
function measure(font, text) {
  measureCtx ||= document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

// Same env renderToCanvas passes to type.draw (export look, no selection UI).
function exportEnv(ctx) {
  return { ctx, px: (n) => n, accent: '#4f46e5', isSelected: () => false, typeFor, style: null, zoom: 1 };
}

export function recordObject(o, measureFn = measure) {
  const type = typeFor(o.kind);
  if (!type?.draw) return [];
  const rec = new RecordingContext({ measure: measureFn });
  rec.font = `10px ${FONT}`;
  // Draw a copy: some types write render scratch (_labelPos…) onto the object.
  type.draw(rec, JSON.parse(JSON.stringify(o)), exportEnv(rec));
  return cleanShapes(rec.shapes);
}

// Every number in a shape tree is finite (a NaN would make PowerPoint reject
// the whole package, while the canvas silently skips such a point).
function allFinite(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(allFinite);
  if (v && typeof v === 'object') return Object.values(v).every(allFinite);
  return true;
}

// One entry per annotation: a single shape, or a named group of its parts.
// An annotation that throws or yields bad geometry is skipped (and counted),
// so one broken object never stops the rest from being copied.
export function sceneShapesReport(scene, measureFn = measure) {
  const shapes = [];
  let skipped = 0;
  for (const o of scene.objects) {
    let parts;
    try {
      parts = (nativeShapes(o) || recordObject(o, measureFn)).filter(allFinite);
    } catch (err) {
      console.warn('[mechmark] 複製給 PPT: skipped', o?.kind, err);
      skipped++;
      continue;
    }
    if (!parts.length) continue;
    const name = descriptorForKind(o.kind)?.label || o.kind;
    if (parts.length === 1) shapes.push({ ...parts[0], name });
    else shapes.push({ t: 'group', name, children: parts });
  }
  return { shapes, skipped };
}
export function sceneShapes(scene, measureFn = measure) {
  return sceneShapesReport(scene, measureFn).shapes;
}

// Largest picture we encode. Beyond Chromium's canvas limits toBlob() returns
// null, so a very long capture is stored smaller; PowerPoint still shows it at
// the full world size (the picture is stretched to its box).
const MAX_PIC_SIDE = 16384, MAX_PIC_AREA = 100e6;
async function basePng(image, w, h) {
  const fit = Math.min(1, MAX_PIC_SIDE / w, MAX_PIC_SIDE / h, Math.sqrt(MAX_PIC_AREA / (w * h)));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(w * fit)); cv.height = Math.max(1, Math.round(h * fit));
  const ctx = cv.getContext('2d');
  if (fit < 1) { ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; } else ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, 0, 0, cv.width, cv.height);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  if (!blob) throw new Error('截圖轉存失敗（圖片可能過大）');
  return new Uint8Array(await blob.arrayBuffer());
}

// → { bytes: Uint8Array (zip), shapeCount, skipped }
// Everything is read from the scene BEFORE the first await, so an edit made
// while the PNG is encoding can never mix two document states.
export async function sceneToGvml(scene, { measureFn = measure } = {}) {
  const { shapes: marks, skipped } = sceneShapesReport(scene, measureFn);
  const image = scene.baseImage;
  const { w, h } = image ? { ...scene.imageSize } : { w: 0, h: 0 };
  const items = [], pictures = [];
  let b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  if (image) {
    items.push({ t: 'pic', x: 0, y: 0, w, h, media: 0, name: '截圖' });
    b = { minX: 0, minY: 0, maxX: w, maxY: h };
  }
  for (const s of marks) shapeBounds(s, b);
  if (!Number.isFinite(b.minX)) throw new Error('沒有可以複製的內容');
  if (marks.length) {
    const PAD = 2; // room for anti-aliased edges that sit exactly on the border
    b = { minX: Math.min(b.minX, Math.floor(b.minX) - PAD), minY: Math.min(b.minY, Math.floor(b.minY) - PAD), maxX: Math.ceil(b.maxX) + PAD, maxY: Math.ceil(b.maxY) + PAD };
    if (image) { // keep the picture edge flush when nothing sticks out
      const inside = marks.every((s) => { const sb = shapeBounds(s); return sb.minX >= 0 && sb.minY >= 0 && sb.maxX <= w && sb.maxY <= h; });
      if (inside) b = { minX: 0, minY: 0, maxX: w, maxY: h };
    }
  }
  if (image) pictures.push(await basePng(image, w, h));
  items.push(...marks);
  const shapes = [{ t: 'group', name: 'MechMark', children: items }];
  const bytes = buildGvmlPackage(shapes, b, pictures);
  return { bytes, shapeCount: marks.length, skipped };
}

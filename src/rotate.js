// ===== Rotate image: 90° (向左轉 / 向右轉) and custom angle (角度) =====
// A one-shot command, like trim.js — not a tool/mode. Its text-labelled
// buttons sit on the left of the style bar while the 裁切 tool is active,
// deliberately far from the undo/redo icons on the right: both are "curved
// arrow" ideas and users would mistake one for the other.
//
// Quarter turns are lossless (no resampling, no blur) and leave no slanted empty
// corners; the custom angle further down cannot avoid either. The base image and every annotation turn together, as one undo
// step. Annotations whose geometry is direction-bound (dimension axes, circle
// label angles, leader shoulders) implement type.rotate90(o, R, dir); anything
// without it keeps its shape and is moved so its bounds centre follows the
// image — so text, numbers and labels always stay upright and readable.
//
// dir: +1 = clockwise (向右轉), -1 = counter-clockwise (向左轉), as seen on
// screen (world y points down).
//
// Custom angle: types whose rotate90 only maps points work for any rigid map R
// and are reused as they are; types that depend on the turn being exactly 90°
// (swapped width/height, horizontal<->vertical) also implement
// type.rotateBy(o, R, theta) — theta in radians, clockwise positive.

import { typeFor } from './registry.js';

// Point map for a quarter turn of a w×h image; the result lives in the new
// h×w image.
export function quarterTurnMap(dir, w, h) {
  return dir > 0
    ? (p) => ({ x: h - p.y, y: p.x })
    : (p) => ({ x: p.y, y: w - p.x });
}

function rotateObject(o, R, dir, measureEnv) {
  const t = typeFor(o.kind);
  if (!t) return;
  if (t.rotate90) { t.rotate90(o, R, dir); return; }
  // Fallback: keep the object upright, move its centre with the image.
  const b = t.bounds?.(o, measureEnv);
  if (!b || !t.translate) return;
  const c = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  const c2 = R(c);
  t.translate(o, c2.x - c.x, c2.y - c.y);
}

// Returns true if the rotation happened.
export function rotateImage(env, dir) {
  const scene = env.scene;
  if (!scene.baseImage || !scene.imageSize) return false;
  const { w, h } = scene.imageSize;
  const R = quarterTurnMap(dir, w, h);

  const cv = document.createElement('canvas');
  cv.width = h; cv.height = w;
  const cctx = cv.getContext('2d');
  if (dir > 0) { cctx.translate(h, 0); cctx.rotate(Math.PI / 2); }
  else { cctx.translate(0, w); cctx.rotate(-Math.PI / 2); }
  cctx.drawImage(scene.baseImage, 0, 0, w, h);

  // Keep whatever world point sits at the canvas centre on the same screen
  // spot, so the picture turns in place instead of jumping away.
  const canvas = env.ctx?.canvas;
  const sc = canvas?.clientWidth ? { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 } : null;
  const centreWorld = sc ? env.toWorld(sc) : null;

  // Same measuring env trim.js uses: bounds() for text needs a real 2D context.
  const measureEnv = { ctx: document.createElement('canvas').getContext('2d'), px: (n) => n, zoom: 1 };

  scene.commit(); // one undo step: image + every annotation position
  for (const o of scene.objects) rotateObject(o, R, dir, measureEnv);
  scene.setImage(cv, h, w, scene.imageHasAlpha);

  if (centreWorld) {
    const c2 = R(centreWorld);
    env.view.panX = sc.x - c2.x * env.zoom;
    env.view.panY = sc.y - c2.y * env.zoom;
  }
  env.requestRender();
  return true;
}

// ===== Custom angle =====

const MAX_SIDE = 16384;        // canvas side limit, same as io.js
const MAX_AREA = 120e6;        // px; a long capture at 45° would need gigabytes

// Degrees → (-180, 180], at most 2 decimals (no -0).
export function normDeg(deg) {
  const d = ((deg % 360) + 360) % 360;
  return Math.round((d > 180 ? d - 360 : d) * 100) / 100 || 0;
}

// Geometry of turning a w×h image by `deg`: size of the box that holds it and
// the world-point map into that box. Quarter turns come out exact.
export function turnGeometry(deg, w, h) {
  const quarter = deg % 90 === 0;
  const theta = deg * Math.PI / 180;
  const cos = quarter ? Math.round(Math.cos(theta)) : Math.cos(theta);
  const sin = quarter ? Math.round(Math.sin(theta)) : Math.sin(theta);
  const W = Math.ceil(Math.abs(w * cos) + Math.abs(h * sin) - 1e-6);
  const H = Math.ceil(Math.abs(w * sin) + Math.abs(h * cos) - 1e-6);
  const R = (p) => {
    const dx = p.x - w / 2, dy = p.y - h / 2;
    return { x: W / 2 + dx * cos - dy * sin, y: H / 2 + dx * sin + dy * cos };
  };
  return { quarter, theta, cos, sin, W, H, R };
}

function rotateObjects(objects, deg, w, h, measureEnv) {
  const g = turnGeometry(deg, w, h);
  if (g.quarter) {
    // Same exact path as the 90° buttons (w/h swap instead of an angle).
    const dir = deg < 0 ? -1 : 1;
    for (let n = Math.abs(deg) / 90, cw = w, ch = h; n > 0; n--, [cw, ch] = [ch, cw]) {
      const R = quarterTurnMap(dir, cw, ch);
      for (const o of objects) rotateObject(o, R, dir, measureEnv);
    }
    return;
  }
  for (const o of objects) {
    const t = typeFor(o.kind);
    if (t?.rotateBy) t.rotateBy(o, g.R, g.theta);
    else rotateObject(o, g.R, 0, measureEnv);
  }
}

function paintTurned(ctx, src, g) {
  ctx.save();
  // An opaque screenshot gets white corners; a transparent one stays transparent.
  if (!src.hasAlpha) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, g.W, g.H); }
  ctx.imageSmoothingQuality = 'high';
  ctx.transform(g.cos, g.sin, -g.sin, g.cos, g.W / 2, g.H / 2);
  ctx.drawImage(src.image, -src.w / 2, -src.h / 2, src.w, src.h);
  ctx.restore();
}

// Custom-angle control. The angle is always measured from the picture as it was
// when the user started adjusting, so trying 5°, then 3°, then 4° resamples the
// original only once, is ONE undo step, and 0° gives the original back exactly.
// Any other edit (crop, 90° button, undo, new image…) ends that run; the next
// adjustment starts again from 0°.
//
//   preview(deg) — display only (app.docPreview); cheap enough for a slider drag
//   settle()     — make the previewed angle real; → null | { ok, deg, reason }
//   cancel()     — drop the preview; true if there was one
//   angle()      — the angle the controls should show
export function createFreeRotation(app) {
  const scene = app.scene;
  let run = null;      // { image, w, h, hasAlpha, objs, top, result, deg }
  let pending = null;  // previewed, not yet applied angle

  const measureEnv = () => ({ ctx: document.createElement('canvas').getContext('2d'), px: (n) => n, zoom: 1 });
  const active = () => (run && scene.baseImage === run.result && scene.undoTop === run.top ? run : null);
  const source = () => active() || {
    image: scene.baseImage, w: scene.imageSize.w, h: scene.imageSize.h,
    hasAlpha: scene.imageHasAlpha, objs: JSON.stringify(scene.objects),
  };
  const tooBig = (g) => g.W > MAX_SIDE || g.H > MAX_SIDE || g.W * g.H > MAX_AREA;

  function clearPreview() {
    const had = pending !== null;
    pending = null;
    app.docPreview = null;
    if (had) app.requestRender();
    return had;
  }

  // Keep the picture's centre where it is on screen across a size change.
  function keepCentre(change) {
    const a = scene.imageSize;
    change();
    const b = scene.imageSize;
    app.view.panX += (a.w - b.w) / 2 * app.view.zoom;
    app.view.panY += (a.h - b.h) / 2 * app.view.zoom;
    app.requestRender();
  }

  function apply(deg) {
    const cur = active();
    if (deg === (cur ? cur.deg : 0)) return { ok: true, deg, unchanged: true };
    if (deg === 0) { run = null; keepCentre(() => scene.undo()); return { ok: true, deg }; }
    const src = source();
    const g = turnGeometry(deg, src.w, src.h);
    if (tooBig(g)) return { ok: false, deg, reason: 'too-big' };

    const cv = document.createElement('canvas');
    cv.width = g.W; cv.height = g.H;
    paintTurned(cv.getContext('2d'), src, g);
    const objects = JSON.parse(src.objs);
    rotateObjects(objects, deg, src.w, src.h, measureEnv());

    if (!cur) scene.commit(); // first change of this run; later ones replace it
    run = { ...src, top: scene.undoTop, result: cv, deg };
    keepCentre(() => scene.setDocument({ image: cv, w: g.W, h: g.H, hasAlpha: src.hasAlpha, objects }));
    return { ok: true, deg };
  }

  return {
    angle: () => pending ?? active()?.deg ?? 0,
    isPreviewing: () => pending !== null,
    preview(rawDeg) {
      if (!scene.baseImage) return;
      pending = normDeg(rawDeg);
      const src = source(), g = turnGeometry(pending, src.w, src.h);
      const objects = JSON.parse(src.objs);
      rotateObjects(objects, pending, src.w, src.h, measureEnv());
      for (const o of objects) o.id = null; // never drawn as selected
      app.docPreview = (ctx, env) => {
        const s = scene.imageSize;
        if (!s) return;
        ctx.save();
        ctx.translate((s.w - g.W) / 2, (s.h - g.H) / 2);
        if (src.hasAlpha) { ctx.fillStyle = app._alphaPattern(); ctx.fillRect(0, 0, g.W, g.H); }
        paintTurned(ctx, src, g);
        for (const o of objects) typeFor(o.kind)?.draw?.(ctx, o, env);
        drawLevelGrid(ctx, env, g);
        ctx.restore();
      };
      app.requestRender();
    },
    settle() {
      if (pending === null) return null;
      const deg = pending;
      clearPreview();
      return scene.baseImage ? apply(deg) : null;
    },
    cancel: clearPreview,
    // The document changed under an open preview (undo, new image…): drop it.
    documentChanged() { if (pending !== null) clearPreview(); },
  };
}

// Straight reference lines over the preview, to judge whether an edge is level.
function drawLevelGrid(ctx, env, g) {
  const step = Math.max(env.px(48), g.W / 60, g.H / 60);
  ctx.beginPath();
  for (let x = (g.W / 2) % step; x < g.W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, g.H); }
  for (let y = (g.H / 2) % step; y < g.H; y += step) { ctx.moveTo(0, y); ctx.lineTo(g.W, y); }
  ctx.strokeStyle = env.accent; ctx.globalAlpha = 0.3; ctx.lineWidth = env.px(1);
  ctx.setLineDash([]);
  ctx.stroke();
}

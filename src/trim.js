// ===== Auto-trim transparent margins (裁掉透明邊) =====
// A one-shot command, deliberately NOT a tool/mode: it computes the smallest
// rect that still contains everything visible and crops to it, in one click.
//
// "Visible" = opaque pixels of the base image UNION the bounds of every
// annotation. Ignoring annotations would make the command look broken: export
// (io.js renderToCanvas) grows the output back out to cover any annotation
// placed outside the image, so the margin would simply reappear in the PNG.
//
// Undo: reuses crop.js doCrop(), so a single Ctrl+Z restores the image, the
// annotation positions and the pan together.

import { typeFor } from './registry.js';
import { doCrop } from './tools/crop.js';

// Pixels at or below this alpha count as empty. The matte feathers its edges
// out to a near-invisible halo; trimming on alpha > 0 would keep that halo and
// the user would see "nothing happened".
const ALPHA_MIN = 10;
// Rows per getImageData call. Bounds peak memory to w * STRIPE_ROWS * 4 bytes,
// so a 1920x16000 scroll-stitch capture doesn't try to allocate ~123 MB at once.
const STRIPE_ROWS = 256;
// Breathing room kept around annotations that stick out past the opaque pixels.
const OBJ_PAD = 4;

// Scanning every pixel of a long capture costs real time, so memoise on the
// base image object identity. Every operation that changes the pixels
// (capture, crop, matte, undo) swaps in a different canvas/Image instance, so
// identity is a safe cache key.
let alphaCache = { img: null, res: null };

// Tightest rect of pixels with alpha > ALPHA_MIN, or null if the image is
// entirely transparent. Result is in image pixel coords, max inclusive.
function alphaBounds(img, w, h) {
  if (alphaCache.img === img) return alphaCache.res;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = Math.min(STRIPE_ROWS, h);
  const cctx = cv.getContext('2d', { willReadFrequently: true });
  for (let y0 = 0; y0 < h; y0 += STRIPE_ROWS) {
    const rows = Math.min(STRIPE_ROWS, h - y0);
    cctx.clearRect(0, 0, w, cv.height);
    cctx.drawImage(img, 0, y0, w, rows, 0, 0, w, rows);
    const d = cctx.getImageData(0, 0, w, rows).data;
    for (let y = 0; y < rows; y++) {
      const row = y * w * 4;
      let lo = -1;
      for (let x = 0; x < w; x++) { if (d[row + x * 4 + 3] > ALPHA_MIN) { lo = x; break; } }
      if (lo < 0) continue; // fully transparent row
      let hi = lo;
      for (let x = w - 1; x > lo; x--) { if (d[row + x * 4 + 3] > ALPHA_MIN) { hi = x; break; } }
      if (lo < minX) minX = lo;
      if (hi > maxX) maxX = hi;
      const gy = y0 + y;
      if (gy < minY) minY = gy;
      if (gy > maxY) maxY = gy;
    }
  }
  const res = maxX < 0 ? null : { minX, minY, maxX, maxY };
  alphaCache = { img, res };
  return res;
}

// Union of every annotation's bounds, measured with the same Canvas font
// metrics the renderer uses (same trick as io.js renderToCanvas).
function objectBounds(scene) {
  if (!scene.objects.length) return null;
  const measureCtx = document.createElement('canvas').getContext('2d');
  const env = { ctx: measureCtx, px: (n) => n, zoom: 1 };
  let bb = null;
  for (const o of scene.objects) {
    const b = typeFor(o.kind)?.bounds?.(o, env);
    if (!b) continue;
    bb = bb
      ? { minX: Math.min(bb.minX, b.minX), minY: Math.min(bb.minY, b.minY), maxX: Math.max(bb.maxX, b.maxX), maxY: Math.max(bb.maxY, b.maxY) }
      : { ...b };
  }
  return bb;
}

// Work out what the trim would do. Never mutates anything, so the hover
// preview and the actual command share one code path.
// → { ok: true, rect } | { ok: false, reason: 'no-image' | 'all-empty' | 'nothing' }
export function computeTrimRect(scene) {
  if (!scene.baseImage || !scene.imageSize) return { ok: false, reason: 'no-image' };
  const { w, h } = scene.imageSize;
  if (!(w > 0 && h > 0)) return { ok: false, reason: 'no-image' };

  const px = alphaBounds(scene.baseImage, w, h);
  const ob = objectBounds(scene);
  if (!px && !ob) return { ok: false, reason: 'all-empty' };

  let minX = px ? px.minX : Infinity;
  let minY = px ? px.minY : Infinity;
  let maxX = px ? px.maxX + 1 : -Infinity; // switch to an exclusive right/bottom edge
  let maxY = px ? px.maxY + 1 : -Infinity;
  if (ob) {
    // Annotations may stick out past the image; cropping can only cut, never
    // extend, so clamp their contribution to the image rect.
    minX = Math.min(minX, Math.max(0, Math.floor(ob.minX - OBJ_PAD)));
    minY = Math.min(minY, Math.max(0, Math.floor(ob.minY - OBJ_PAD)));
    maxX = Math.max(maxX, Math.min(w, Math.ceil(ob.maxX + OBJ_PAD)));
    maxY = Math.max(maxY, Math.min(h, Math.ceil(ob.maxY + OBJ_PAD)));
  }
  minX = Math.max(0, minX); minY = Math.max(0, minY);
  maxX = Math.min(w, maxX); maxY = Math.min(h, maxY);
  if (maxX - minX < 2 || maxY - minY < 2) return { ok: false, reason: 'all-empty' };
  if (minX === 0 && minY === 0 && maxX === w && maxY === h) return { ok: false, reason: 'nothing' };

  return { ok: true, rect: { x: minX, y: minY, w: maxX - minX, h: maxY - minY } };
}

// Hover preview: dim what would be cut away, dashed outline on what stays.
// Same visual language as the crop tool's drag preview, on purpose.
export function drawTrimOverlay(ctx, env, rect) {
  const scene = env.scene;
  if (!rect || !scene.baseImage) return;
  const { w, h } = scene.imageSize;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.fillStyle = 'rgba(15,23,42,0.45)';
  ctx.fill('evenodd');
  ctx.strokeStyle = env.accent;
  ctx.lineWidth = env.px(1.5);
  ctx.setLineDash([env.px(5), env.px(4)]);
  ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
  ctx.restore();
}

const REASON_MSG = {
  'no-image': ['請先載入圖片', true],
  'all-empty': ['整張都是透明，未裁切', true],
  nothing: ['沒有可裁掉的透明邊', false],
};

// Run the trim. `toast` is optional; opts is forwarded to doCrop (keepTool).
// Returns true when the image was actually cropped.
export function autoTrim(env, toast, opts = {}) {
  const scene = env.scene;
  const r = computeTrimRect(scene);
  if (!r.ok) {
    const [msg, bad] = REASON_MSG[r.reason] || ['沒有可裁掉的透明邊', false];
    toast?.(msg, bad);
    return false;
  }
  const before = `${scene.imageSize.w}×${scene.imageSize.h}`;
  if (!doCrop(env, r.rect, opts)) { toast?.('裁切範圍太小，未裁切', true); return false; }
  toast?.(`已裁掉透明邊 ${before} → ${scene.imageSize.w}×${scene.imageSize.h}`);
  return true;
}

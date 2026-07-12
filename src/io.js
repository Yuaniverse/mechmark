// ===== Import / export (PRD §10 FR-IO) =====
import { typeFor } from './registry.js';

// Render the annotated document to an offscreen canvas (no grid, no handles).
// Output covers the base image AND any annotations — the canvas extends beyond
// the captured screenshot to include elements placed outside it. When there's
// no captured image, output covers the annotation content bounds.
export function renderToCanvas(scene, { scale = 2, pad = 24 } = {}) {
  // Union of all annotation bounds (world space).
  let bb = null;
  for (const o of scene.objects) {
    const b = typeFor(o.kind)?.bounds?.(o);
    if (!b) continue;
    bb = bb ? { minX: Math.min(bb.minX, b.minX), minY: Math.min(bb.minY, b.minY), maxX: Math.max(bb.maxX, b.maxX), maxY: Math.max(bb.maxY, b.maxY) } : { ...b };
  }

  let minX, minY, maxX, maxY;
  if (scene.baseImage) {
    // Start from the image rect, then grow to include any out-of-image
    // annotation, padding only the extended region.
    minX = 0; minY = 0; maxX = scene.imageSize.w; maxY = scene.imageSize.h;
    if (bb) {
      minX = Math.min(minX, bb.minX - pad); minY = Math.min(minY, bb.minY - pad);
      maxX = Math.max(maxX, bb.maxX + pad); maxY = Math.max(maxY, bb.maxY + pad);
    }
  } else {
    if (!bb) bb = { minX: 0, minY: 0, maxX: 400, maxY: 300 };
    minX = bb.minX - pad; minY = bb.minY - pad; maxX = bb.maxX + pad; maxY = bb.maxY + pad;
  }

  const w = maxX - minX, h = maxY - minY, ox = -minX, oy = -minY;
  // Guard against runaway canvas dimensions (e.g. a 16000px-tall scroll-stitch
  // capture at the default scale=2 would ask for a 32000px canvas, which many
  // browsers/Chromium refuse to allocate). Clamp scale down as needed, but
  // never below 0.5 so tiny/degenerate w/h don't blow scale up unboundedly.
  const MAX_DIM = 16384;
  const clampedScale = w > 0 && h > 0
    ? Math.max(Math.min(scale, MAX_DIM / w, MAX_DIM / h), 0.5)
    : scale;
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(w * clampedScale); cv.height = Math.ceil(h * clampedScale);
  const ctx = cv.getContext('2d');
  ctx.setTransform(clampedScale, 0, 0, clampedScale, ox * clampedScale, oy * clampedScale);
  // White backdrop covers the whole output (incl. any margin outside the image).
  // Skipped when the base image carries transparency (background removed) so
  // the exported PNG keeps its alpha channel.
  if (!scene.imageHasAlpha) { ctx.fillStyle = '#ffffff'; ctx.fillRect(minX, minY, w, h); }
  if (scene.baseImage) ctx.drawImage(scene.baseImage, 0, 0, scene.imageSize.w, scene.imageSize.h);

  const env = {
    px: (n) => n, accent: '#4f46e5', isSelected: () => false, typeFor,
    style: null, zoom: 1, ctx,
  };
  for (const o of scene.objects) typeFor(o.kind)?.draw?.(ctx, o, env);
  return cv;
}

export async function copyToClipboard(scene) {
  const cv = renderToCanvas(scene);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  if (navigator.clipboard && window.ClipboardItem) {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  }
  throw new Error('Clipboard image API unavailable');
}

export function savePNG(scene, filename = 'mechmark.png') {
  const cv = renderToCanvas(scene);
  cv.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, 'image/png');
}

// ---- HEIC/HEIF decode (Chromium has no native decoder for these) ----
// The libheif WASM bundle (~1.4 MB, vendor/libheif-bundle.mjs) is only
// imported the first time a HEIC file is actually opened.
let heifModulePromise = null;
function heifModule() {
  heifModulePromise ??= import('../vendor/libheif-bundle.mjs').then((m) => m.default());
  return heifModulePromise;
}

const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'];
// Sniff the ISO-BMFF ftyp box — drag-drop and fetch often hand us a blob with
// an empty/generic MIME type, so the declared type alone is not enough.
async function isHeic(blob) {
  if (/^image\/hei[cf]/.test(blob.type || '')) return true;
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (head.length < 12) return false;
  const tag = String.fromCharCode(...head.subarray(4, 8));
  const brand = String.fromCharCode(...head.subarray(8, 12)).trim();
  return tag === 'ftyp' && HEIF_BRANDS.includes(brand);
}

// Decode a HEIC blob to a canvas (drawImage-compatible, so it can serve as
// scene.baseImage directly).
async function decodeHeic(blob) {
  const libheif = await heifModule();
  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(new Uint8Array(await blob.arrayBuffer()));
  if (!images.length) throw new Error('HEIC 解碼失敗');
  const image = images[0];
  const w = image.get_width(), h = image.get_height();
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const imageData = ctx.createImageData(w, h);
  await new Promise((resolve, reject) => {
    image.display(imageData, (data) => (data ? resolve() : reject(new Error('HEIC 解碼失敗'))));
  });
  ctx.putImageData(imageData, 0, 0);
  for (const im of images) im.free?.();
  return cv;
}

// Load an image File/Blob into the scene as the base capture.
export async function loadImageInto(scene, blob) {
  if (await isHeic(blob)) {
    const cv = await decodeHeic(blob);
    scene.setImage(cv, cv.width, cv.height);
    return cv;
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { scene.setImage(img, img.naturalWidth, img.naturalHeight); resolve(img); };
    img.onerror = reject;
    img.src = URL.createObjectURL(blob);
  });
}

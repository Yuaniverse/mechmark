// ===== Import / export (PRD §10 FR-IO) =====
import { typeFor } from './registry.js';
import { encodeSceneChunk, decodeSceneChunk } from './png-meta.js';
import { ensureIdCounterAbove } from './scene.js';

// Render the annotated document to an offscreen canvas (no grid, no handles).
// Output covers the base image AND any annotations — the canvas extends beyond
// the captured screenshot to include elements placed outside it. When there's
// no captured image, output covers the annotation content bounds.
export function renderToCanvas(scene, { scale, pad = 24 } = {}) {
  // Two conflicting needs reconciled by LAYERING (see the base-image branch below):
  //  • base screenshot (raster) must stay 1:1 — no bilinear resample — so it looks
  //    as sharp as the native Windows Snipping Tool;
  //  • vector annotations must be SUPERSAMPLED so lines/arrows/numbers are crisp.
  // With a base image we draw the base on a 1x canvas (nearest-neighbor) and the
  // annotations on a separate SSx canvas, then composite the annotation layer down
  // onto the 1x base — final output is 1x, pixel size == the original capture.
  // Pure-vector output (no base) has nothing to keep 1:1, so it renders at 2x.
  // An explicit `scale` arg still forces the legacy single-canvas path.
  const SS = 2; // annotation supersample factor (base-image layered path)
  // Bounds for labels must use the same Canvas font metrics as rendering.
  // Supplying a scratch context here lets dimension types place their label,
  // leader and degrade geometry exactly before the output canvas is sized.
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const boundsEnv = { ctx: measureCtx, px: (n) => n, zoom: 1 };
  // Union of all annotation bounds (world space).
  let bb = null;
  for (const o of scene.objects) {
    const b = typeFor(o.kind)?.bounds?.(o, boundsEnv);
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

  // Snap the export rect to the integer pixel grid. This keeps the base image at
  // an integer device offset (so smoothing-off drawing places it on whole pixels,
  // never sub-pixel-shifted relative to the annotation layer) and makes w/h/ox/oy
  // integers, which is what keeps the two layers aligned to within 0px.
  minX = Math.floor(minX); minY = Math.floor(minY);
  maxX = Math.ceil(maxX); maxY = Math.ceil(maxY);
  const w = maxX - minX, h = maxY - minY, ox = -minX, oy = -minY;
  // Guard against runaway canvas dimensions (e.g. a 16000px-tall scroll-stitch
  // capture at 2x would ask for a 32000px canvas, which many browsers/Chromium
  // refuse to allocate — returning a blank canvas and failing silently).
  const MAX_DIM = 16384;

  const env = {
    px: (n) => n, accent: '#4f46e5', isSelected: () => false, typeFor,
    style: null, zoom: 1,
  };

  // Opaque white backdrop, painted over the WHOLE device canvas in device space
  // (not world space) so a canvas size rounded up from a fractional world size
  // never leaves a transparent seam on the right/bottom edge. Skipped when the
  // base carries alpha, so a background-removed capture keeps its transparency.
  const fillBackdrop = (ctx) => {
    if (scene.imageHasAlpha) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
  };
  // Base capture drawn with resampling OFF so it stays bit-faithful. The caller
  // installs the world transform first; smoothing is restored to its prior value
  // so later annotation drawing is unaffected.
  const drawBase = (ctx) => {
    if (!scene.baseImage) return;
    const prev = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(scene.baseImage, 0, 0, scene.imageSize.w, scene.imageSize.h);
    ctx.imageSmoothingEnabled = prev;
  };
  const drawObjects = (ctx, list) => {
    for (const o of list) typeFor(o.kind)?.draw?.(ctx, o, { ...env, ctx });
  };

  // ---- LAYERED PATH: base screenshot present, caller didn't force a scale ----
  // Base drawn 1:1 with smoothing OFF (nearest-neighbor) -> the capture stays
  // bit-faithful and razor sharp. Vector annotations drawn on a separate SSx
  // canvas -> supersampled crisp, then composited down onto the 1x base. Final
  // output is 1x, so the exported pixel size equals the original capture.
  if (scene.baseImage && scale == null) {
    // Shrink the whole output uniformly if the capture is larger than a canvas
    // may be. fit === 1 for normal captures (base stays pixel-exact); fit < 1
    // only for oversized (>16384px) captures, where a scaled-but-visible export
    // beats a blank one.
    const fit = Math.min(1, MAX_DIM / w, MAX_DIM / h);
    const outW = Math.max(1, Math.round(w * fit));
    const outH = Math.max(1, Math.round(h * fit));

    const cv = document.createElement('canvas');
    cv.width = outW; cv.height = outH;
    const ctx = cv.getContext('2d');
    fillBackdrop(ctx);
    ctx.setTransform(fit, 0, 0, fit, ox * fit, oy * fit);
    if (fit === 1) {
      drawBase(ctx); // pixel-exact, no resampling
    } else {
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(scene.baseImage, 0, 0, scene.imageSize.w, scene.imageSize.h);
    }

    // Nothing to annotate → the base canvas IS the export. Skips allocating and
    // compositing a full-size supersampled layer for the common pure-screenshot
    // export.
    if (!scene.objects.length) return cv;

    // Supersample factor, clamped so the offscreen layer also stays within MAX_DIM.
    const ss = Math.max(Math.min(SS, MAX_DIM / outW, MAX_DIM / outH), 1);

    // The highlighter blends with 'multiply', which needs the real backdrop
    // underneath it — on a transparent offscreen layer multiply is a no-op and
    // the stroke washes lines out instead of tinting them. So walk the objects in
    // z-order and split them into runs: highlighter runs are drawn straight onto
    // the base canvas (correct multiply against base + already-composited marks),
    // other runs are supersampled on an offscreen layer and composited down.
    // Sequencing the runs onto `cv` reproduces the live editor's exact paint order.
    let layer = null, lctx = null;
    const compositeVectors = (list) => {
      if (!list.length) return;
      if (!layer) {
        layer = document.createElement('canvas');
        layer.width = Math.ceil(outW * ss); layer.height = Math.ceil(outH * ss);
        lctx = layer.getContext('2d');
      } else {
        lctx.setTransform(1, 0, 0, 1, 0, 0);
        lctx.clearRect(0, 0, layer.width, layer.height);
      }
      // world -> layer device px: (world + offset) * fit * ss
      lctx.setTransform(ss * fit, 0, 0, ss * fit, ox * ss * fit, oy * ss * fit);
      drawObjects(lctx, list);
      // Composite the USED region [0, outW*ss] down to [0, outW] — an exact 1/ss
      // map, so a fractional ss (from clamping) can't drift the annotations off
      // the base. (A plain drawImage(layer, 0, 0, outW, outH) would stretch the
      // ceil-padded layer width and shift everything toward the top-left.)
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(layer, 0, 0, outW * ss, outH * ss, 0, 0, outW, outH);
    };
    const drawHighlight = (list) => {
      ctx.setTransform(fit, 0, 0, fit, ox * fit, oy * fit);
      drawObjects(ctx, list);
    };

    let run = [];
    let runIsHl = scene.objects[0].kind === 'highlighter';
    const flush = () => {
      if (!run.length) return;
      if (runIsHl) drawHighlight(run); else compositeVectors(run);
      run = [];
    };
    for (const o of scene.objects) {
      const isHl = o.kind === 'highlighter';
      if (isHl !== runIsHl) { flush(); runIsHl = isHl; }
      run.push(o);
    }
    flush();
    return cv;
  }

  // ---- LEGACY SINGLE-CANVAS PATH: no base image, or caller forced a scale ----
  const s = scale ?? 2;
  const clampedScale = w > 0 && h > 0
    ? Math.max(Math.min(s, MAX_DIM / w, MAX_DIM / h), 0.5)
    : s;
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.ceil(w * clampedScale));
  cv.height = Math.max(1, Math.ceil(h * clampedScale));
  const ctx = cv.getContext('2d');
  fillBackdrop(ctx);
  ctx.setTransform(clampedScale, 0, 0, clampedScale, ox * clampedScale, oy * clampedScale);
  drawBase(ctx);
  drawObjects(ctx, scene.objects);
  return cv;
}

// Resize the final composite so annotation bounds, alpha and original export stay intact.
export async function sceneToClipboardImage(scene, { ratio = 1 } = {}) {
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) throw new Error('無效的縮小比例');
  const source = renderToCanvas(scene);
  let cv = source;
  if (ratio < 1) {
    cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(source.width * ratio));
    cv.height = Math.max(1, Math.round(source.height * ratio));
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, cv.width, cv.height);
  }
  const width = cv.width, height = cv.height;
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  if (!blob) throw new Error('PNG 產生失敗（圖片可能過大）');
  return { blob, width, height, ratio };
}

export async function writeClipboardImage(blob) {
  if (navigator.clipboard && window.ClipboardItem) {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  }
  throw new Error('Clipboard image API unavailable');
}

export async function copyToClipboard(scene, options) {
  const { blob } = await sceneToClipboardImage(scene, options);
  return writeClipboardImage(blob);
}

// Strip transient underscore-prefixed fields (e.g. _labelPos, _frameBox) from
// a deep-copied object tree — those are per-render scratch state, not part of
// the saved document.
function stripTransient(value) {
  if (Array.isArray(value)) return value.map(stripTransient);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k in value) {
      if (k.startsWith('_')) continue;
      out[k] = stripTransient(value[k]);
    }
    return out;
  }
  return value;
}

// Serialize the whole document (objects + base image) to a JSON string, for
// embedding into an exported PNG so it can be reopened as an editable scene.
function serializeScene(scene) {
  let image = null;
  if (scene.baseImage) {
    const w = scene.baseImage.naturalWidth || scene.baseImage.width;
    const h = scene.baseImage.naturalHeight || scene.baseImage.height;
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(scene.baseImage, 0, 0);
    image = cv.toDataURL('image/png');
  }
  return JSON.stringify({
    app: 'mechmark',
    version: 1,
    objects: stripTransient(scene.objects),
    balloonNumbering: scene.balloonNumbering,
    image,
    imageSize: scene.imageSize,
    imageHasAlpha: scene.imageHasAlpha,
  });
}

// Render the full document to a re-editable PNG blob: the pixels plus the
// scene JSON embedded as a metadata chunk (see serializeScene / png-meta.js).
// Shared by savePNG and any other caller that needs the bytes without also
// triggering a browser download (e.g. saving to a known path, thumbnailing).
export async function sceneToPngBlob(scene) {
  const cv = renderToCanvas(scene);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  if (!blob) throw new Error('PNG 產生失敗（圖片可能過大）');
  // Embed the scene JSON as a PNG metadata chunk so dropping this file back
  // into MechMark restores an editable document (re-editable PNG). Embedding
  // failure must never block the save itself — fall back to the plain PNG.
  let outBlob = blob;
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const embedded = encodeSceneChunk(bytes, serializeScene(scene));
    outBlob = new Blob([embedded], { type: 'image/png' });
  } catch {
    outBlob = blob;
  }
  return outBlob;
}

// Render a small preview PNG (longest edge <= maxEdge) of the composited
// scene, for use where a full-resolution export would be wasteful (e.g. a
// file-browser thumbnail). Never upscales — a capture already smaller than
// maxEdge is used as-is.
export async function sceneToThumbBlob(scene, maxEdge = 240) {
  const cv = renderToCanvas(scene);
  const scale = Math.min(1, maxEdge / Math.max(cv.width, cv.height));
  const outW = Math.max(1, Math.round(cv.width * scale));
  const outH = Math.max(1, Math.round(cv.height * scale));
  const thumb = document.createElement('canvas');
  thumb.width = outW; thumb.height = outH;
  const ctx = thumb.getContext('2d');
  // Smoothing back ON here — unlike renderToCanvas's 1:1 base layer (which is
  // deliberately nearest-neighbor to stay bit-faithful), a downscaled thumbnail
  // needs resampling to avoid aliasing.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cv, 0, 0, cv.width, cv.height, 0, 0, outW, outH);
  const blob = await new Promise((res) => thumb.toBlob(res, 'image/png'));
  if (!blob) throw new Error('縮圖產生失敗');
  return blob;
}

// Resolves only once the blob has actually been produced and the download
// triggered — a null blob (oversized canvas / out of memory) rejects so callers
// don't show a "saved" toast for a file that was never written.
export async function savePNG(scene, filename = 'mechmark.png') {
  const outBlob = await sceneToPngBlob(scene);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(outBlob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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

function looksLikePng(blob) {
  if (/^image\/png$/i.test(blob.type || '')) return true;
  return /\.png$/i.test(blob.name || '');
}

// Try to recover a full editable scene (objects + base image) from a PNG
// previously saved by savePNG's re-editable-PNG metadata chunk. Returns
// { handled: false } (never throws) when the blob isn't a mechmark PNG, its
// metadata is missing/invalid, or the embedded image payload fails to decode
// — in every one of those cases the caller falls back to the normal
// plain-image load path untouched.
// An embedded scene is only restored when every object can actually be used:
// a registered kind, a style, and geometry whose bounds compute to finite
// numbers. Anything else falls back to loading the flat PNG pixels, instead of
// installing objects that would break drawing, export or selection.
function isRestorableObject(o, boundsEnv) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  if (typeof o.kind !== 'string' || !o.style || typeof o.style !== 'object') return false;
  const t = typeFor(o.kind);
  if (!t) return false;
  try {
    const b = t.bounds?.(JSON.parse(JSON.stringify(o)), boundsEnv);
    if (b && ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)) return false;
  } catch {
    return false;
  }
  return true;
}

function isRestorableScene(parsed) {
  const size = parsed.imageSize;
  if (size != null && !(Number.isFinite(size.w) && size.w > 0 && Number.isFinite(size.h) && size.h > 0)) return false;
  const boundsEnv = { ctx: document.createElement('canvas').getContext('2d'), px: (n) => n, zoom: 1 };
  return parsed.objects.every((o) => isRestorableObject(o, boundsEnv));
}

async function tryRestoreScene(scene, blob) {
  if (!looksLikePng(blob)) return { handled: false };
  let bytes;
  try { bytes = new Uint8Array(await blob.arrayBuffer()); } catch { return { handled: false }; }
  const json = decodeSceneChunk(bytes);
  if (!json) return { handled: false };
  let parsed;
  try { parsed = JSON.parse(json); } catch { return { handled: false }; }
  if (!parsed || parsed.app !== 'mechmark' || !(parsed.version <= 1) || !Array.isArray(parsed.objects)) {
    return { handled: false };
  }
  if (!isRestorableScene(parsed)) {
    console.warn('[mechmark] editable PNG scene is invalid; loading the flat image instead');
    return { handled: false };
  }
  const applyObjects = () => {
    ensureIdCounterAbove(parsed.objects);
    scene.setObjects(parsed.objects, parsed.balloonNumbering);
  };
  if (!parsed.image) {
    scene.setImage(null, 0, 0, false);
    applyObjects();
    return { handled: true, result: null };
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      scene.setImage(img, parsed.imageSize?.w ?? img.naturalWidth, parsed.imageSize?.h ?? img.naturalHeight, !!parsed.imageHasAlpha);
      applyObjects();
      resolve({ handled: true, result: img });
    };
    img.onerror = () => resolve({ handled: false }); // corrupt embedded payload — fall back
    img.src = parsed.image;
  });
}

// Load an image File/Blob into the scene as the base capture. Transparently
// restores a full editable scene first if `blob` is a PNG carrying MechMark's
// embedded scene metadata (see tryRestoreScene / png-meta.js).
export async function loadImageInto(scene, blob) {
  if (!blob) throw new Error('loadImageInto: no image data');
  const restore = await tryRestoreScene(scene, blob);
  if (restore.handled) return restore.result;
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

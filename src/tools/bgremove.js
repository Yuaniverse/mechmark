// ===== Background-removal tool (去背) =====
// Two entry points share one non-destructive preview session:
//  - "自動去背": floods from every border pixel (whole-image auto matte),
//    then the tolerance slider re-runs the cheap applyMatte() pass only.
//  - magic wand click: floods from a single clicked pixel and commits
//    immediately — each click is its own undo step, no preview involved.
//
// Preview lifecycle invariant: nothing is committed to undo history until
// "套用". While a preview is open it is shown through scene.previewImage,
// which is display-only: scene.baseImage stays the original, so autosave,
// copy, save and undo snapshots never contain an unapplied preview.

import { sampleBorderSeeds, computeReach, applyMatte } from '../matte.js';

const TOL_MIN = 4, TOL_MAX = 96;
let tol = 28;
let prev = null; // preview session: { orig, origW, origH, origAlpha, src, out, reach, seeds, cv, cctx }
let internalMutation = false; // guards the scene.onChange watcher during our own commit/setImage
let deps = null; // { app, scene, toast }
let els = null;
let pendingTolUpdate = false;

function reset() { cancelPreviewInternal(); }

// ---- shared helpers ----
function imageToImageData(img, w, h) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const cctx = cv.getContext('2d');
  cctx.drawImage(img, 0, 0, w, h);
  return { cv, cctx, data: cctx.getImageData(0, 0, w, h) };
}

// Every pixel index along the 4 borders (not sampled — the auto matte floods
// from the whole border, unlike sampleBorderSeeds' every-4px color sampling).
function allBorderIdxs(w, h) {
  const idxs = [];
  for (let x = 0; x < w; x++) { idxs.push(x); idxs.push((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { idxs.push(y * w); idxs.push(y * w + (w - 1)); }
  return idxs;
}

function showPanelButtons(open) {
  if (!els) return;
  els.applyBtn.hidden = !open;
  els.cancelBtn.hidden = !open;
  // 裁掉透明邊 shares this panel but must not run against an uncommitted
  // preview — the trim would crop the preview canvas that 取消 is about to
  // throw away. Grey it out for the duration instead of silently allowing it.
  if (els.trimBtn) els.trimBtn.disabled = open;
}

// ---- preview lifecycle ----
function startAutoPreview() {
  const { app, scene, toast } = deps;
  if (!scene.baseImage) { toast('請先載入圖片'); return; }
  if (prev) return; // preview already open — button is hidden in that state anyway

  els.autoBtn.disabled = true;
  const prevLabel = els.autoBtn.textContent;
  els.autoBtn.textContent = '計算中…';

  setTimeout(() => {
    const { w, h } = scene.imageSize;
    const { data: src } = imageToImageData(scene.baseImage, w, h);
    const seeds = sampleBorderSeeds(src.data, w, h);
    const seedIdxs = allBorderIdxs(w, h);
    const capQ = Math.ceil(1.35 * TOL_MAX);
    const reach = computeReach(src.data, w, h, seeds, seedIdxs, capQ);

    const out = new ImageData(w, h);
    applyMatte(src.data, out.data, reach, tol, seeds);

    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const cctx = cv.getContext('2d');
    cctx.putImageData(out, 0, 0);

    prev = {
      orig: scene.baseImage, origW: w, origH: h, origAlpha: scene.imageHasAlpha,
      src, out, reach, seeds, cv, cctx,
    };

    // Display-only: no commit/onChange while merely previewing, and the
    // original stays in baseImage for autosave/copy/export until 套用.
    scene.previewImage = prev.cv;
    app.requestRender();

    els.autoBtn.disabled = false;
    els.autoBtn.textContent = prevLabel;
    showPanelButtons(true);
  }, 0);
}

function rerunTol() {
  if (!prev) return;
  applyMatte(prev.src.data, prev.out.data, prev.reach, tol, prev.seeds);
  prev.cctx.putImageData(prev.out, 0, 0);
  deps.app.requestRender();
}

function onTolInput() {
  tol = Number(els.tolSlider.value);
  els.tolVal.textContent = String(tol);
  if (!prev) return;
  if (pendingTolUpdate) return;
  pendingTolUpdate = true;
  requestAnimationFrame(() => { pendingTolUpdate = false; rerunTol(); });
}

function applyPreview() {
  if (!prev) return;
  const { scene, toast } = deps;
  const { cv, origW, origH } = prev;
  // The preview was display-only, so baseImage is still the original and the
  // undo snapshot below captures the pre-matte image.
  scene.previewImage = null;
  internalMutation = true;
  scene.commit();
  scene.setImage(cv, origW, origH, true);
  internalMutation = false;
  prev = null;
  showPanelButtons(false);
  // Nudge toward the natural next step without adding more UI for it.
  toast('已套用去背 · 可按「裁掉透明邊」(Shift+X) 切掉周圍空白');
}

// Returns true if a preview session was actually open and got cancelled.
function cancelPreviewInternal() {
  if (!prev) return false;
  if (deps?.scene) deps.scene.previewImage = null;
  prev = null;
  showPanelButtons(false);
  return true;
}

// If the image/objects changed from OUTSIDE this session (new capture, undo,
// open file, drag-drop, …) discard the session. Only the display-only preview
// is dropped; baseImage already holds whatever the external change set.
function onSceneChange() {
  if (prev && !internalMutation) {
    if (deps?.scene) deps.scene.previewImage = null;
    prev = null;
    showPanelButtons(false);
  }
}

// ---- magic wand ----
function sampleClickColor(data, w, h, cx, cy) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const x = Math.max(0, Math.min(w - 1, cx + dx));
      const y = Math.max(0, Math.min(h - 1, cy + dy));
      const o = (y * w + x) * 4;
      r += data[o]; g += data[o + 1]; b += data[o + 2]; n++;
    }
  }
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

export const tool = {
  reset,
  onPointerDown(p, env) {
    if (prev) { deps?.toast?.('請先套用或取消預覽'); return; }
    const scene = env.scene;
    if (!scene.baseImage) return;
    const { w, h } = scene.imageSize;
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x < 0 || y < 0 || x >= w || y >= h) return;

    const { data: src } = imageToImageData(scene.baseImage, w, h);
    const clickColor = sampleClickColor(src.data, w, h, x, y);
    const seedIdx = y * w + x;
    const capQ = Math.ceil(1.35 * tol) + 1;
    const reach = computeReach(src.data, w, h, [clickColor], [seedIdx], capQ);

    const out = new ImageData(w, h);
    applyMatte(src.data, out.data, reach, tol, [clickColor]);

    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').putImageData(out, 0, 0);

    scene.commit(); // each magic-wand click is its own undo step
    scene.setImage(cv, w, h, true);
    env.requestRender();
  },
  onKeyDown(e, env) {
    if (!prev) return false;
    if (e.key === 'Enter') { applyPreview(); return true; }
    if (e.key === 'Escape') { cancelPreviewInternal(); env.requestRender(); return true; }
    return false;
  },
  drawPreview() {},
};

// ---- panel wiring ----
function mountPanel(d) {
  deps = d;
  els = {
    autoBtn: document.getElementById('bg-auto'),
    tolSlider: document.getElementById('bg-tol'),
    tolVal: document.getElementById('bg-tol-val'),
    applyBtn: document.getElementById('bg-apply'),
    cancelBtn: document.getElementById('bg-cancel'),
    trimBtn: document.getElementById('bg-trim'),
  };
  if (!els.autoBtn) return;
  els.tolSlider.min = String(TOL_MIN);
  els.tolSlider.max = String(TOL_MAX);
  els.tolSlider.value = String(tol);
  els.tolVal.textContent = String(tol);
  els.autoBtn.addEventListener('click', startAutoPreview);
  els.tolSlider.addEventListener('input', onTolInput);
  els.applyBtn.addEventListener('click', applyPreview);
  els.cancelBtn.addEventListener('click', () => { cancelPreviewInternal(); deps.app.requestRender(); });
  deps.scene.onChange(onSceneChange);
}

const api = {
  mountPanel,
  cancelPreview: () => cancelPreviewInternal(),
  isPreviewOpen: () => !!prev,
};

export default { id: 'bgremove', hotkey: 'w', icon: 'ic-bgremove', label: '去背', group: 0, tool, api };

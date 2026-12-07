// Copy-only output preferences. Never mutate the scene or editable PNG saves.
import { sceneToClipboardImage, writeClipboardImage } from './io.js';
import { sceneToGvml } from './ppt-export.js';

export const COPY_PRESETS = Object.freeze([
  { id: 'original', label: '原尺寸', ratio: 1, detail: '保留原本清晰度' },
  { id: 'small', label: '縮小', ratio: 0.75, detail: '寬高各縮至 75%' },
  { id: 'smaller', label: '更小', ratio: 0.5, detail: '寬高各縮至 50%' },
  { id: 'smallest', label: '最小', ratio: 0.25, detail: '寬高各縮至 25%' },
]);
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000000) return `${(bytes / 1000).toFixed(bytes < 10000 ? 1 : 0)} KB`;
  return `${(bytes / 1000000).toFixed(2)} MB`;
}

export function initCopyPanel({ scene, canvas, toast, canUse = () => true }) {
  const get = (id) => document.getElementById(id);
  const button = get('btn-copy'), toggle = get('copy-options-toggle');
  const panel = get('copy-options'), sizeEl = get('copy-size');
  const output = get('copy-output'), previewButton = get('copy-preview');
  const panelCopy = get('copy-confirm'), dialog = get('copy-preview-dialog');
  const previewImage = get('copy-preview-image');
  let preset = COPY_PRESETS[0], revision = 0, generation = 0, timer = null;
  let result = null, calculating = false, pending = false, copying = false;
  let previewUrl = null, pointerDown = false;
  // 複製給 PPT: editable Office shapes instead of a PNG (Electron only — the
  // browser clipboard cannot write the format PowerPoint reads).
  const officeHost = window.mechmarkHost?.writeOfficeShapes ? window.mechmarkHost : null;
  const officeBox = get('copy-office'), officeBtn = get('copy-office-btn');
  let officeBusy = false;
  if (officeBox && officeHost) officeBox.hidden = false;
  const hasContent = () => !!scene.baseImage || scene.objects.length > 0;
  const isCurrent = (rev, gen, selected) => rev === revision && gen === generation && selected === preset;

  const choices = get('copy-presets');
  for (const p of COPY_PRESETS) {
    const label = document.createElement('label');
    label.className = 'copy-preset';
    const radio = document.createElement('input');
    radio.type = 'radio'; radio.name = 'copy-preset'; radio.value = p.id;
    radio.checked = p === preset;
    const text = document.createElement('span');
    const title = document.createElement('strong'); title.textContent = p.label;
    const detail = document.createElement('small'); detail.textContent = p.detail;
    text.append(title, detail); label.append(radio, text); choices.append(label);
    radio.addEventListener('change', () => setPreset(p.id));
  }

  function positionPanel() {
    const r = toggle.getBoundingClientRect();
    panel.style.left = `${Math.max(8, Math.min(r.right - panel.offsetWidth, innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(r.bottom + 8, innerHeight - panel.offsetHeight - 8))}px`;
  }
  function closePanel(focus = false) {
    panel.hidden = true; toggle.setAttribute('aria-expanded', 'false');
    if (focus) toggle.focus();
  }
  function closePreview() {
    if (dialog.open) dialog.close();
    previewImage.removeAttribute('src');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
  function updateUI() {
    const content = hasContent();
    button.disabled = panelCopy.disabled = get('copy-preview-copy').disabled = !content || copying || officeBusy;
    if (officeBtn) officeBtn.disabled = !content || copying || officeBusy;
    toggle.disabled = !content;
    previewButton.disabled = !result || copying;
    const size = result ? formatBytes(result.blob.size) : (content ? '計算中…' : '—');
    sizeEl.textContent = `${preset.ratio === 1 ? '複製圖片' : preset.label}：約 ${size}`;
    sizeEl.title = '這是 App 產生的 PNG 大小。貼到 Outlook 或另存後可能變大。';
    button.title = `${preset.label}複製 (Ctrl+C) · ${size}`;
    output.textContent = result ? `${result.width} × ${result.height} · 約 ${size}` : (content ? '正在計算圖片大小…' : '請先載入圖片或加入標註');
    get('copy-quality-note').textContent = preset.ratio < 1 ? '小字可能變模糊，可先查看效果。' : '原圖與可編輯存檔都不會改變。';
    if (!panel.hidden) positionPanel();
  }
  function setPreset(id) {
    const next = COPY_PRESETS.find((p) => p.id === id);
    if (!next || next === preset) return;
    preset = next;
    choices.querySelectorAll('input').forEach((r) => { r.checked = r.value === id; });
    invalidate(0);
  }
  function invalidate(delay = 650) {
    revision++; result = null; closePreview();
    clearTimeout(timer); updateUI();
    if (hasContent()) timer = setTimeout(calculate, delay);
  }
  async function calculate() {
    if (!hasContent() || pointerDown) return;
    if (calculating) { pending = true; return; }
    calculating = true;
    const rev = revision, gen = generation, selected = preset;
    try {
      const next = await sceneToClipboardImage(scene, selected);
      if (isCurrent(rev, gen, selected)) { result = next; updateUI(); }
    } catch (err) {
      if (isCurrent(rev, gen, selected)) {
        sizeEl.textContent = '大小無法計算'; output.textContent = err.message || '圖片產生失敗';
        previewButton.disabled = true;
      }
    } finally {
      calculating = false;
      if (pending) { pending = false; clearTimeout(timer); timer = setTimeout(calculate, 0); }
    }
  }
  async function copy() {
    // One clipboard writer at a time: the PNG copy and 複製給 PPT both replace
    // the whole clipboard, so whichever finished last would silently win.
    if (copying || officeBusy || !hasContent() || !canUse()) return false;
    copying = true;
    const rev = revision, gen = generation, selected = preset;
    updateUI();
    try {
      // Always render fresh on user action: some existing tools mutate in place.
      const next = await sceneToClipboardImage(scene, selected);
      if (!isCurrent(rev, gen, selected)) {
        toast('圖片已變更，請再按一次複製'); return false;
      }
      await writeClipboardImage(next.blob);
      if (isCurrent(rev, gen, selected)) { result = next; closePreview(); closePanel(); }
      toast(`已複製${selected.ratio < 1 ? '（' + selected.label + '）' : ''} · ${formatBytes(next.blob.size)}`);
      return true;
    } catch (err) { toast(`複製失敗：${err.message || '請重試'}`, true); return false; }
    finally { copying = false; updateUI(); }
  }
  async function copyForOffice() {
    if (!officeHost || officeBusy || copying || !hasContent() || !canUse()) return false;
    officeBusy = true;
    updateUI();
    try {
      const rev = revision, gen = generation;
      const { bytes, shapeCount, skipped } = await sceneToGvml(scene);
      if (rev !== revision || gen !== generation) { toast('圖片已變更，請再按一次複製給 PPT'); return false; }
      const res = await officeHost.writeOfficeShapes(bytes);
      if (!res?.ok) throw new Error(res?.error || '寫入剪貼簿失敗');
      closePanel();
      const note = skipped ? `（${skipped} 個標註無法轉換，已略過）` : '';
      toast((shapeCount ? `已複製給 PPT · ${shapeCount} 個標註可以改` : '已複製給 PPT') + note, !!skipped, skipped ? 3200 : 2200);
      return true;
    } catch (err) { toast(`複製給 PPT 失敗：${err.message || '請重試'}`, true); return false; }
    finally { officeBusy = false; updateUI(); }
  }
  function reset() {
    generation++; preset = COPY_PRESETS[0];
    choices.querySelectorAll('input').forEach((r) => { r.checked = r.value === preset.id; });
    closePanel(); invalidate();
  }
  toggle.addEventListener('click', () => {
    if (!canUse()) return;
    if (!panel.hidden) { closePanel(true); return; }
    panel.hidden = false; toggle.setAttribute('aria-expanded', 'true');
    positionPanel(); choices.querySelector('input:checked')?.focus();
  });
  button.addEventListener('click', copy);
  panelCopy.addEventListener('click', copy);
  officeBtn?.addEventListener('click', copyForOffice);
  get('copy-panel-close').addEventListener('click', () => closePanel(true));
  previewButton.addEventListener('click', () => {
    if (!result) return;
    closePreview();
    previewUrl = URL.createObjectURL(result.blob);
    previewImage.src = previewUrl;
    previewImage.classList.remove('actual-size');
    get('copy-preview-zoom').setAttribute('aria-pressed', 'false');
    get('copy-preview-zoom').textContent = '看實際像素';
    get('copy-preview-details').textContent = `${preset.label} · ${result.width} × ${result.height} · 約 ${formatBytes(result.blob.size)}`;
    dialog.showModal();
  });
  get('copy-preview-close').addEventListener('click', closePreview);
  get('copy-preview-copy').addEventListener('click', copy);
  get('copy-preview-zoom').addEventListener('click', (e) => {
    const actual = previewImage.classList.toggle('actual-size');
    e.currentTarget.setAttribute('aria-pressed', String(actual));
    e.currentTarget.textContent = actual ? '縮回全圖' : '看實際像素';
  });
  dialog.addEventListener('close', () => {
    previewImage.removeAttribute('src');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  });
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !e.target.closest('#copy-control') && !dialog.open) closePanel();
  });
  // Keep app-wide shortcuts from editing the scene through the panel/dialog.
  document.addEventListener('keydown', (e) => {
    if (panel.hidden && !dialog.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (dialog.open) closePreview(); else closePanel(true);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); copy(); }
    e.stopImmediatePropagation();
  }, true);
  window.addEventListener('resize', () => { if (!panel.hidden) positionPanel(); });
  scene.onChange(() => invalidate());
  // Scene.commit emits BEFORE drags/nudges. Invalidate after the final mutation,
  // and never encode repeatedly while a pointer is held down.
  canvas.addEventListener('pointerdown', () => { pointerDown = true; invalidate(); });
  const endPointer = () => { if (pointerDown) { pointerDown = false; invalidate(); } };
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);
  window.addEventListener('blur', endPointer);
  document.addEventListener('keyup', (e) => {
    if (!panel.hidden || dialog.open) return;
    if (e.key.startsWith('Arrow') || e.key === 'Enter' || e.key === 'Escape') invalidate();
  });
  document.querySelector('.stylebar').addEventListener('input', (e) => {
    if (!panel.contains(e.target)) invalidate();
  });
  updateUI();
  return { copy, copyForOffice, reset, invalidate, setPreset, get preset() { return preset.id; }, get result() { return result; } };
}

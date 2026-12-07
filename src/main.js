// ===== Entry point: register tools, build chrome, wire interactions =====
import { register, toolList, tools, descriptorForKind } from './registry.js';
import { Scene } from './scene.js';
import { App } from './app.js';
import * as style from './style.js';
import { savePNG, loadImageInto, sceneToClipboardImage } from './io.js';
import { initCopyPanel } from './copy-panel.js';
import { initFcfEditor } from './fcf-editor.js';
import { createSnipFilenameGenerator } from './filename.js';
import { initRecent } from './recent.js';
import { initFilmstrip } from './filmstrip.js';
import { autoTrim, computeTrimRect, drawTrimOverlay } from './trim.js';
import { rotateImage, createFreeRotation } from './rotate.js';
import { loadOpenFilePayload } from './open-file.js';

// --- register tool modules ---
// Core (built first). Fan-out leaf tools are appended here as they land.
import selectMod from './tools/select.js';
import linearMod from './tools/linear.js';

const MODULES = [selectMod, linearMod];
// Fan-out modules (angle, radius, diameter, leader, arrow, rect, ellipse, text)
// self-register on import; this stays in sync via dynamic discovery below.
async function loadOptional(paths) {
  for (const p of paths) {
    try { const m = await import(p); if (m.default) MODULES.push(m.default); }
    catch { /* not built yet */ }
  }
}

await loadOptional([
  './tools/angle.js', './tools/radius.js', './tools/diameter.js', './tools/leader.js',
  './tools/fcf.js', './tools/datum.js', './tools/baseline.js',
  './tools/line.js', './tools/arrow.js', './tools/rect.js', './tools/ellipse.js', './tools/revcloud.js', './tools/text.js',
  './tools/pen.js', './tools/highlighter.js', './tools/balloon.js', './tools/crop.js', './tools/breakline.js', './tools/bgremove.js',
  './tools/ocrtext.js',
]);
for (const m of MODULES) register(m);
const bgApi = MODULES.find((m) => m.id === 'bgremove')?.api ?? null;
const ocrApi = MODULES.find((m) => m.id === 'ocrtext')?.api ?? null;
const balloonApi = MODULES.find((m) => m.id === 'balloon')?.api ?? null;

// Show the running version in the title bar, read straight from package.json
// (served at the repo root by both the dev server and the app:// protocol) so
// it never drifts out of sync with what's actually installed.
fetch('./package.json').then((r) => r.json()).then((pkg) => {
  const el = document.getElementById('app-version');
  if (el && pkg.version) el.textContent = `v${pkg.version}`;
}).catch(() => {});

// --- scene + app ---
const scene = new Scene();
const canvas = document.getElementById('canvas');
const wrap = document.getElementById('canvas-wrap');
const dropHint = document.getElementById('drop-hint');
const filenameDisplay = document.getElementById('filename');
const nextSnipFilename = createSnipFilenameGenerator();
let activeFilename = '';

function assignNextSnipFilename() {
  activeFilename = nextSnipFilename();
  filenameDisplay.textContent = activeFilename;
}

assignNextSnipFilename();

let activeEditor = null;

// Shared capture-hotkey display state (Electron only): kept in one place so the
// empty-state quick-start row and the help overlay's Electron section always
// agree, and both update live if the user re-records the hotkey (setupHotkeyUI).
let captureHotkeyAccel = 'Control+Shift+2';
// Token-based (not .replace-based) so every "Control"/"Super" segment is renamed, not just the
// first substring match — shared by the help panel / drop-hint (compact) and the pill (spaced).
function accelTokens(a) {
  return (a || '').split('+').map((t) => (t === 'Control' ? 'Ctrl' : t === 'Super' ? 'Win' : t));
}
function formatAccelCompact(a) { return accelTokens(a).join('+'); }
function refreshCaptureHotkeyDisplays() {
  const row = document.getElementById('drop-hint-capture');
  const keyEl = document.getElementById('drop-hint-capture-key');
  if (row && keyEl) { row.hidden = false; keyEl.textContent = formatAccelCompact(captureHotkeyAccel); }
  if (helpPanelOpen) renderHelpPanel(); // live-refresh the open panel too, if any
}

const ui = {
  setCoords: (x, y) => { document.getElementById('coords').textContent = `x ${x} · y ${y}`; },
  setObjCount: (n) => {
    document.getElementById('objcount').textContent = `${n} 個物件`;
    dropHint.classList.toggle('hidden', n > 0 || !!scene.baseImage);
  },
  setZoom: (pct) => { document.getElementById('zoom-val').textContent = `${pct}%`; },
  onToolChange: (id) => {
    document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === id));
    syncCombosForTool(id); // reflect the active tool on the combo (flyout) buttons
    // Always reflect: selection can survive a tool switch (setTool doesn't clear
    // it), and the style bar's group visibility is tool-contextual either way.
    reflectStyleBar(selectedObj());
    updateStatusHint(id);
    const bp = document.getElementById('bg-panel');
    if (bp) bp.hidden = id !== 'bgremove';
    clearTrimPreview();
    if (id === 'ocrtext') ocrApi?.activate(); // kick off/reuse OCR for the current image
  },
  onSelectionChange: (objs) => { reflectStyleBar(objs[0]); },
  beginTextInput: (opts) => beginTextInput(opts),
  endTextInput: () => endTextInput(),
  beginFcfEditor: (opts) => fcfEditor.open(opts),
  // `toast` is a hoisted function declaration (defined further below), safe to
  // reference here — same convention as the ocrApi.init() call just after.
  toast,
};

const app = new App(canvas, scene, ui);
const fcfEditor = initFcfEditor();
// `toast` is a hoisted function declaration (defined further below), safe to
// reference here.
ocrApi?.init({ app, scene, toast });

// ===== Tool rail =====
// Some rail buttons are "combos": one button fronts several related sub-tools,
// showing the last-used one; a corner caret opens a flyout to switch. This keeps
// the rail compact (直徑/半徑, 形位/基準, 文字/引線, 線性/連續, 單/雙箭頭) without
// hiding functionality. Individual hotkeys still select a sub-tool directly.
const rail = document.getElementById('rail');

const linearTool = () => tools.get('linear').tool;
const breakTool = () => tools.get('breakline')?.tool;
function toolFace(id) {
  const t = tools.get(id);
  return t ? { key: id, toolId: id, icon: t.icon, label: t.label, hotkey: t.hotkey, act: () => app.setTool(id) } : null;
}
const COMBOS = [
  { id: 'linear', faces: [
    { key: 'linear', toolId: 'linear', icon: 'ic-linear', label: '線性標尺', hotkey: 'd', act: () => { linearTool().mode = 'single'; app.setTool('linear'); } },
    { key: 'chain', toolId: 'linear', icon: 'ic-chain', label: '連續標尺', act: () => { linearTool().mode = 'chain'; app.setTool('linear'); } },
    { key: 'baseline', toolId: 'baseline', icon: 'ic-baseline', label: '基準標尺', act: () => app.setTool('baseline') },
  ] },
  { id: 'arrow', faces: [ // the arrow tool, with its single/double head preset picked from the flyout
    { key: 'both', toolId: 'arrow', icon: 'ic-arrow-both', label: '雙箭頭', hotkey: 'a', act: () => { applyStyle('arrowEnds', 'both'); app.setTool('arrow'); } },
    { key: 'one', toolId: 'arrow', icon: 'ic-arrow', label: '單箭頭', hotkey: 'a', act: () => { applyStyle('arrowEnds', 'one'); app.setTool('arrow'); } },
  ] },
  { id: 'circle', faces: [toolFace('radius'), toolFace('diameter')].filter(Boolean) },
  { id: 'rect', faces: [toolFace('rect'), toolFace('revcloud')].filter(Boolean) },
  { id: 'crop', faces: [
    toolFace('crop'),
    // Zigzag/wavy is picked from the top style bar (#breakMode), not the
    // flyout — this face just switches to the tool and leaves tool.mode as
    // whatever it was last set to.
    tools.get('breakline') && { key: 'breakline', toolId: 'breakline', icon: 'ic-breakline', label: '折斷縮短', act: () => app.setTool('breakline') },
  ].filter(Boolean) },
  { id: 'gdt', faces: [toolFace('fcf'), toolFace('datum')].filter(Boolean) },
  { id: 'annot', faces: [toolFace('text'), toolFace('leader')].filter(Boolean) },
];
const comboById = new Map(COMBOS.map((c) => [c.id, c]));
const comboBtns = new Map();      // combo id -> button element
const comboState = {};            // combo id -> active (last-used) face key
for (const c of COMBOS) comboState[c.id] = c.faces[0]?.key;
const activeFace = (c) => c.faces.find((f) => f.key === comboState[c.id]) || c.faces[0];

// Explicit rail order; '---' inserts a divider. Combo ids stand in for their group.
const RAIL_LAYOUT = [
  'select', 'crop', 'bgremove', 'ocrtext', '---',
  'linear', 'angle', 'circle', 'gdt', 'annot', '---',
  'line', 'arrow', 'rect', 'ellipse', 'pen', 'highlighter', 'balloon',
];

function railButton(t) {
  const btn = document.createElement('button');
  btn.className = 'tool-btn' + (t.id === 'select' ? ' active' : '');
  btn.dataset.tool = t.id;
  btn.title = `${t.label}${t.hotkey ? ' (' + t.hotkey.toUpperCase() + ')' : ''}`;
  btn.innerHTML = `<svg width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><use href="#${t.icon}"></use></svg>` +
    (t.hotkey ? `<span class="tool-badge">${t.hotkey.toUpperCase()}</span>` : '');
  // While the inline editor is open, a rail click must not blur/commit it nor
  // switch tools mid-edit (consistent with hotkeys being ignored while editing).
  btn.addEventListener('mousedown', (e) => { if (activeEditor || fcfEditor.isOpen()) e.preventDefault(); });
  btn.addEventListener('click', () => { if (activeEditor || fcfEditor.isOpen()) return; app.setTool(t.id); });
  return btn;
}

function renderComboFace(c) {
  const btn = comboBtns.get(c.id); if (!btn) return;
  const f = activeFace(c); if (!f) return;
  btn.title = `${f.label}${f.hotkey ? ' (' + f.hotkey.toUpperCase() + ')' : ''}`;
  btn.innerHTML =
    `<svg width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><use href="#${f.icon}"></use></svg>` +
    (f.hotkey ? `<span class="tool-badge">${f.hotkey.toUpperCase()}</span>` : '') +
    '<span class="combo-caret"></span>';
}

function comboButton(c) {
  const btn = document.createElement('button');
  btn.className = 'tool-btn tool-combo';
  btn.dataset.combo = c.id;
  comboBtns.set(c.id, btn);
  renderComboFace(c);
  btn.addEventListener('mousedown', (e) => { if (activeEditor || fcfEditor.isOpen()) e.preventDefault(); });
  btn.addEventListener('click', (e) => {
    if (activeEditor || fcfEditor.isOpen()) return;
    if (e.target.closest('.combo-caret')) { toggleFlyout(c, btn); return; } // caret → switch
    closeFlyout();
    activeFace(c)?.act(); // main body → use the last-used sub-tool
  });
  return btn;
}

// ---- combo flyout ----
let openFlyout = null;
function closeFlyout() {
  if (!openFlyout) return;
  openFlyout.el.remove();
  document.removeEventListener('mousedown', onFlyoutDocDown, true);
  document.removeEventListener('keydown', onFlyoutKey, true);
  openFlyout = null;
}
function onFlyoutDocDown(e) {
  if (!openFlyout || openFlyout.el.contains(e.target)) return;
  // let the button's own click handler toggle when its caret is clicked again
  if (e.target.closest(`.tool-combo[data-combo="${openFlyout.combo}"]`)) return;
  closeFlyout();
}
function onFlyoutKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFlyout(); } }
function toggleFlyout(c, btn) {
  const wasOpen = openFlyout && openFlyout.combo === c.id;
  closeFlyout();
  if (wasOpen) return; // second caret click closes it
  const fly = document.createElement('div');
  fly.className = 'rail-flyout';
  for (const f of c.faces) {
    const item = document.createElement('button');
    item.type = 'button';
    if (f.key === comboState[c.id]) item.className = 'active';
    item.innerHTML =
      `<svg width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><use href="#${f.icon}"></use></svg>` +
      `<span>${f.label}${f.hotkey ? ' (' + f.hotkey.toUpperCase() + ')' : ''}</span>`;
    item.addEventListener('mousedown', (e) => { if (activeEditor || fcfEditor.isOpen()) e.preventDefault(); });
    item.addEventListener('click', () => {
      if (activeEditor || fcfEditor.isOpen()) return;
      comboState[c.id] = f.key;
      renderComboFace(c);
      closeFlyout();
      f.act();
    });
    fly.appendChild(item);
  }
  document.body.appendChild(fly);
  const r = btn.getBoundingClientRect();
  fly.style.left = (r.right + 6) + 'px';
  fly.style.top = r.top + 'px';
  const fr = fly.getBoundingClientRect();
  if (fr.bottom > window.innerHeight - 8) fly.style.top = Math.max(8, window.innerHeight - 8 - fr.height) + 'px';
  openFlyout = { combo: c.id, el: fly };
  document.addEventListener('mousedown', onFlyoutDocDown, true);
  document.addEventListener('keydown', onFlyoutKey, true);
}

// Reflect the active tool on the combo buttons (covers hotkeys F/M/T/L/D too).
function syncCombosForTool(id) {
  for (const c of COMBOS) {
    const btn = comboBtns.get(c.id); if (!btn) continue;
    const owns = c.faces.some((f) => f.toolId === id);
    btn.classList.toggle('active', owns);
    if (!owns) continue;
    let face = c.faces.find((f) => f.toolId === id);
    // Only override from the linear tool's own mode when linear itself is the
    // active tool — baseline is now a separate toolId with its own face
    // (found by the .find above already); overriding it here would clobber
    // that with whatever single/chain mode linear was last left in.
    if (c.id === 'linear' && id === 'linear') {
      const mode = linearTool().mode;
      face = c.faces.find((f) => f.key === (mode === 'single' ? 'linear' : mode));
    }
    else if (c.id === 'arrow') face = c.faces.find((f) => f.key === (style.current.arrowEnds === 'both' ? 'both' : 'one'));
    // crop combo now has a single 折斷縮短 face (zigzag/wavy lives on the top
    // style bar's #breakMode instead) — the generic .find above already picks it.
    if (face && comboState[c.id] !== face.key) { comboState[c.id] = face.key; renderComboFace(c); }
  }
}
// The arrow combo fronts single/double-headed marks: reflect the selected arrow's
// ends, else the current style, so its face stays in sync with edits and 'R' flips.
function updateArrowFace() {
  const c = comboById.get('arrow'); if (!c || !comboBtns.get('arrow')) return;
  const selArrow = [...app.selection].map((id) => scene.byId(id)).find((o) => o?.kind === 'arrow');
  const val = (selArrow ? selArrow.style.arrowEnds : style.current.arrowEnds) || 'one';
  const key = val === 'both' ? 'both' : 'one';
  if (comboState[c.id] !== key) { comboState[c.id] = key; renderComboFace(c); }
}

// build the rail from the explicit layout (combos + standalone tools)
for (const item of RAIL_LAYOUT) {
  if (item === '---') { const d = document.createElement('div'); d.className = 'rail-div'; rail.appendChild(d); continue; }
  const c = comboById.get(item);
  if (c) { if (c.faces.length) rail.appendChild(comboButton(c)); continue; }
  const t = tools.get(item);
  if (t) rail.appendChild(railButton(t));
}

// ===== Style bar =====
// Resolve every line-width context through the descriptor. Specialised tools
// opt into their own bucket with widthStyleKey; all others keep the established
// dimension/markup fallback. Objects still store only style.lineWidth.
function widthStyleKeyForDescriptor(descriptor) {
  return descriptor?.widthStyleKey || (descriptor?.isDimension ? 'dimLineWidth' : 'lineWidth');
}
function widthStyleKeyForObject(o) {
  return widthStyleKeyForDescriptor(descriptorForKind(o?.kind));
}
function widthStyleKeyForTool(t) {
  return widthStyleKeyForDescriptor(t);
}

// Line width is contextual: a selected object's own stored width, otherwise
// the remembered bucket for the active tool.
function contextWidthValue(sel) {
  const widthKey = sel ? widthStyleKeyForObject(sel) : widthStyleKeyForTool(tools.get(app.activeToolId));
  return sel ? sel.style.lineWidth : style.current[widthKey];
}
// True when the style bar should target the highlighter's own remembered colour
// (its tool is active with nothing selected, or a highlighter is selected).
function highlighterContext(sel) {
  if (sel) return sel.kind === 'highlighter';
  return tools.get(app.activeToolId)?.id === 'highlighter';
}

// Keep each selected object's existing relative step behaviour, while also
// remembering the resulting width for future objects in the matching style
// bucket. In a mixed/multi selection, the first selected object in each bucket
// is the representative remembered value; all represented buckets are updated.
function updateSelectedLineWidths(nextValue) {
  const selected = [...app.selection].map((id) => scene.byId(id)).filter(Boolean);
  if (!selected.length) return false;
  scene.commit();
  const remembered = new Map();
  for (const o of selected) {
    const widthKey = widthStyleKeyForObject(o);
    const [lo, hi, stepBy] = style.RANGE[widthKey];
    o.style.lineWidth = Math.max(lo, Math.min(hi, nextValue(o.style.lineWidth, stepBy)));
    if (!remembered.has(widthKey)) remembered.set(widthKey, o.style.lineWidth);
  }
  for (const [widthKey, value] of remembered) style.set(widthKey, value);
  app.requestRender();
  return true;
}

// Which style-bar groups are relevant for a given active tool (FR: contextual
// style bar). Declarative so the show/hide table lives in one place instead of
// scattered conditionals; keys are the group element ids in index.html.
const BAR_GROUPS = {
  'grp-lineWidth': new Set(['select', 'linear', 'baseline', 'angle', 'radius', 'diameter', 'fcf', 'datum', 'leader', 'line', 'arrow', 'rect', 'revcloud', 'ellipse', 'pen', 'highlighter', 'balloon', 'breakline']),
  'grp-textSize': new Set(['select', 'linear', 'baseline', 'angle', 'radius', 'diameter', 'leader', 'text', 'balloon', 'datum', 'fcf', 'ocrtext']),
  'grp-balloonMode': new Set(['balloon']),
  'grp-rotate': new Set(['crop']),
  'grp-autoScale': new Set(['select', 'linear', 'baseline', 'angle', 'radius', 'diameter', 'fcf', 'datum', 'leader', 'line', 'arrow', 'rect', 'revcloud', 'ellipse', 'pen', 'highlighter', 'balloon', 'breakline', 'text', 'ocrtext']),
  'swatches': new Set(['select', 'linear', 'baseline', 'angle', 'radius', 'diameter', 'fcf', 'datum', 'leader', 'line', 'arrow', 'rect', 'revcloud', 'ellipse', 'pen', 'highlighter', 'balloon', 'breakline', 'text', 'ocrtext']),
  'lineStyle': new Set(['select', 'line', 'arrow', 'rect', 'ellipse', 'pen', 'revcloud', 'baseline']),
  'fills': new Set(['select', 'rect', 'ellipse', 'revcloud']),
  'specials': new Set(['select', 'linear', 'baseline', 'angle', 'radius', 'diameter', 'leader', 'text', 'balloon', 'datum', 'fcf', 'ocrtext']),
};
// Hide/show each group's element for the active tool. dimArrowEnds/breakMode
// are NOT covered here — they keep their own existing show/hide logic further
// down in reflectStyleBar.
function reflectBarGroups() {
  const toolId = app.activeToolId;
  for (const [elId, toolSet] of Object.entries(BAR_GROUPS)) {
    const el = document.getElementById(elId);
    if (el) el.style.display = toolSet.has(toolId) ? '' : 'none';
  }
  // Paragraph alignment is intentionally narrower than the generic text-size
  // group: only free-text objects own a resizable multi-line text box.
  const hasTextSelection = [...app.selection].some((id) => scene.byId(id)?.kind === 'text');
  const textAlignEl = document.getElementById('textAlign');
  if (textAlignEl) textAlignEl.style.display = (toolId === 'text' || hasTextSelection || activeEditor?.isTextEditor) ? '' : 'none';
}
// Close up any now-orphaned .sb-div separators so the scroll strip never shows
// a doubled or dangling divider. Must run after ALL group visibility (incl.
// dimArrowEnds/breakMode) for this reflect pass has settled.
function reflectBarDividers() {
  const scroll = document.querySelector('.sb-scroll');
  if (!scroll) return;
  const kids = [...scroll.children];
  let sinceLastVisible = false; // any visible non-divider seen since the last divider
  for (const kid of kids) {
    if (kid.classList.contains('sb-div')) {
      kid.style.display = sinceLastVisible ? '' : 'none';
      sinceLastVisible = false;
    } else if (kid.style.display !== 'none') {
      sinceLastVisible = true;
    }
  }
  // trailing divider (nothing visible after it) also has no visible group before
  // the *next* divider, but the loop above only looks backward — sweep once more
  // from the end to hide dividers with nothing visible ahead of them either.
  let aheadVisible = false;
  for (let i = kids.length - 1; i >= 0; i--) {
    const kid = kids[i];
    if (kid.classList.contains('sb-div')) {
      if (!aheadVisible) kid.style.display = 'none';
      aheadVisible = false;
    } else if (kid.style.display !== 'none') {
      aheadVisible = true;
    }
  }
}

function reflectStyleBar(sel) {
  reflectBarGroups();
  document.getElementById('balloon-mode').value = tools.get('balloon')?.tool.mode || 'number';
  reflectAutoScale();
  const s = sel ? sel.style : style.current;
  document.getElementById('val-lineWidth').textContent = contextWidthValue(sel);
  document.getElementById('val-textSize').textContent = (sel ? s.textSize : style.current.textSize);
  const activeColor = sel ? s.color : (highlighterContext(null) ? style.current.hlColor : style.current.color);
  document.querySelectorAll('.swatch').forEach((sw) => {
    const on = sw.dataset.color?.toLowerCase() === (activeColor || '').toLowerCase();
    sw.classList.toggle('active', on);
  });
  document.querySelectorAll('#lineStyle .seg-cell').forEach((c) => c.classList.toggle('active', c.dataset.linestyle === s.lineStyle));
  const selectedText = [...app.selection].map((id) => scene.byId(id)).filter((o) => o?.kind === 'text');
  let textAlignValue = activeEditor?.isTextEditor ? activeEditor.textAlign : style.current.textAlign;
  let textAlignMixed = false;
  if (!activeEditor?.isTextEditor && selectedText.length) {
    const values = new Set(selectedText.map((o) => o.style?.textAlign || 'center'));
    textAlignMixed = values.size > 1;
    if (!textAlignMixed) textAlignValue = values.values().next().value;
  }
  document.querySelectorAll('#textAlign .seg-cell').forEach((c) =>
    c.classList.toggle('active', !textAlignMixed && c.dataset.textalign === textAlignValue)
  );
  updateArrowFace(); // 單/雙箭頭 lives on the arrow rail combo now, not the style bar
  const isLinearCtx = app.activeToolId === 'linear' || app.activeToolId === 'baseline' ||
    [...app.selection].some((id) => scene.byId(id)?.kind === 'linear');
  const dimEndsEl = document.getElementById('dimArrowEnds');
  dimEndsEl.style.display = isLinearCtx ? '' : 'none';
  if (isLinearCtx) {
    const dimEndsVal = s.dimArrowEnds || 'both';
    dimEndsEl.querySelectorAll('.seg-cell').forEach((c) =>
      c.classList.toggle('active', c.dataset.dimarrowends === dimEndsVal)
    );
  }
  const isArrowCtx = app.activeToolId === 'arrow' ||
    [...app.selection].some((id) => scene.byId(id)?.kind === 'arrow');
  const arrowHeadEl = document.getElementById('arrowHead');
  arrowHeadEl.style.display = isArrowCtx ? '' : 'none';
  if (isArrowCtx) {
    const arrowHeadVal = s.arrowHead || 'arrow';
    arrowHeadEl.querySelectorAll('.seg-cell').forEach((c) =>
      c.classList.toggle('active', c.dataset.arrowhead === arrowHeadVal)
    );
  }
  // Break-line cut style (鋸齒/波浪) is tool state (tool.mode), not a style
  // prop — mirrors dimEndsEl's show/hide but reads breakTool().mode directly.
  const isBreaklineCtx = app.activeToolId === 'breakline';
  const breakModeEl = document.getElementById('breakMode');
  breakModeEl.style.display = isBreaklineCtx ? '' : 'none';
  if (isBreaklineCtx) {
    const breakModeVal = breakTool()?.mode || 'zigzag';
    breakModeEl.querySelectorAll('.seg-cell').forEach((c) =>
      c.classList.toggle('active', c.dataset.breakmode === breakModeVal)
    );
  }
  const curFill = (sel ? s.fillColor : style.current.fillColor) || 'none';
  document.querySelectorAll('.fillswatch').forEach((sw) => {
    const v = sw.dataset.fill;
    sw.classList.toggle('active', v === 'none' ? curFill === 'none' : v.toLowerCase() === String(curFill).toLowerCase());
  });
  reflectBarDividers(); // run last: dimArrowEnds/breakMode visibility above must be final first
}

// apply a style key to current + any selection (FR-STYLE-2/3)
function applyStyle(key, value) {
  if (value !== undefined) style.set(key, value);
  const sel = app.selection;
  if (sel.size) {
    scene.commit();
    for (const id of sel) {
      const o = scene.byId(id);
      if (key === 'lineWidth') o.style.lineWidth = style.current[widthStyleKeyForObject(o)];
      else o.style[key] = style.current[key];
    }
    app.requestRender();
  }
  reflectStyleBar([...sel].map((id) => scene.byId(id))[0]);
}

// ===== 智慧匹配 toggle =====
// Remembered across launches; the factor itself is recomputed on every image load.
const autoScaleBtn = document.getElementById('btn-autoScale');
function reflectAutoScale() {
  const { on, factor } = style.autoScale;
  autoScaleBtn.classList.toggle('active', on);
  autoScaleBtn.setAttribute('aria-pressed', String(on));
  autoScaleBtn.textContent = on ? `自動 ×${(Math.round(factor * 100) / 100).toString()}` : '自動';
}
try { if (localStorage.getItem('mechmark.autoScale') === '1') style.setAutoScale(true); } catch { /* storage unavailable */ }
// Re-derive the factor whenever the image size changes — not just on load, so
// crop / break-line / trim / undo of those also rescale future marks. Existing
// objects are untouched; the style bar refreshes via style.onChange.
let autoScaleSize = '';
scene.onChange(() => {
  const s = scene.imageSize;
  const key = s ? `${s.w}x${s.h}` : '';
  if (key === autoScaleSize) return;
  autoScaleSize = key;
  if (s) style.applyImageScale(s.w, s.h);
  reflectAutoScale();
});
autoScaleBtn.addEventListener('click', () => {
  const on = !style.autoScale.on;
  style.setAutoScale(on);
  try { localStorage.setItem('mechmark.autoScale', on ? '1' : '0'); } catch { /* storage unavailable */ }
  toast(on ? '智慧匹配：開（新圖會依寬度自動調整線粗／文字）' : '智慧匹配：關');
  reflectStyleBar(selectedObj());
});

document.querySelectorAll('.stepper').forEach((st) => {
  const key = st.dataset.stepper;
  const valEl = st.querySelector('.step-val');
  st.querySelectorAll('.step-btn').forEach((b) => b.addEventListener('click', () => {
    const dir = Number(b.dataset.step);
    if (key === 'lineWidth') {
      if (app.selection.size) {
        updateSelectedLineWidths((value, stepBy) => value + dir * stepBy);
      } else {
        const t = tools.get(app.activeToolId);
        const widthKey = widthStyleKeyForTool(t);
        style.step(widthKey, dir);
      }
      reflectStyleBar(selectedObj());
    } else {
      style.step(key, dir);
      applyStyle(key);
    }
  }));
  valEl.addEventListener('click', () => beginStepperEdit(key, valEl));
});
const selectedObj = () => [...app.selection].map((id) => scene.byId(id))[0] || null;

// A creation setting, not a style mutation: selected balloons keep their mode.
const balloonModeSelect = document.getElementById('balloon-mode');
balloonModeSelect.addEventListener('mousedown', (e) => {
  if (activeEditor || fcfEditor.isOpen()) e.preventDefault();
});
balloonModeSelect.addEventListener('keydown', (e) => e.stopPropagation());
balloonModeSelect.addEventListener('change', () => {
  const balloonTool = tools.get('balloon')?.tool;
  if (balloonTool && !activeEditor && !fcfEditor.isOpen()) {
    balloonTool.mode = balloonModeSelect.value;
    app.requestRender();
  }
  reflectStyleBar(selectedObj());
  balloonModeSelect.blur();
});

// Apply a stepper's numeric value directly (typed input), using the exact same
// semantics as clicking a +/- button once — just setting an explicit value
// instead of stepping by one increment. Mirrors the click handler above.
function applyStepperValue(key, value) {
  if (key === 'lineWidth') {
    if (app.selection.size) {
      updateSelectedLineWidths(() => value);
    } else {
      const t = tools.get(app.activeToolId);
      const widthKey = widthStyleKeyForTool(t);
      style.set(widthKey, value);
    }
    reflectStyleBar(selectedObj());
  } else {
    style.set(key, value);
    applyStyle(key);
  }
}

// Click-to-edit for stepper values (lineWidth / textSize): swap the read-only
// .step-val div for a text input, prefilled + selected. Enter/blur commits
// (clamped to the same range the +/- buttons use); Esc cancels and restores
// the previous display. Keydown stops propagation so global tool hotkeys
// don't fire while typing (same pattern as the inline text/number editor).
function beginStepperEdit(key, valEl) {
  if (valEl.querySelector('input')) return; // already editing
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'decimal';
  input.className = 'step-input';
  input.value = valEl.textContent.trim();
  valEl.textContent = '';
  valEl.appendChild(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit) {
      const n = parseFloat(input.value);
      if (Number.isFinite(n)) { applyStepperValue(key, n); return; } // applyStepperValue re-renders the value
    }
    reflectStyleBar(selectedObj()); // cancelled or invalid → restore previous display
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}
document.getElementById('swatches').addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch'); if (!sw) return;
  if (sw.dataset.color === 'custom') { document.getElementById('custom-color').click(); return; }
  applyColor(sw.dataset.color);
});
document.getElementById('custom-color').addEventListener('input', (e) => applyColor(e.target.value));
// Colour edits target the highlighter's own remembered colour when in its
// context (tool active w/ nothing selected, or a highlighter selected);
// otherwise the shared current colour (FR-STYLE).
function applyColor(value) {
  const selected = [...app.selection].map((id) => scene.byId(id)).filter(Boolean);
  if (selected.length) {
    // A mixed selection is one style target. Update both remembered creation
    // colours as applicable, then every selected object, independent of which
    // object happened to be selected first.
    if (selected.some((o) => o.kind === 'highlighter')) style.set('hlColor', value);
    if (selected.some((o) => o.kind !== 'highlighter')) style.set('color', value);
    scene.commit();
    for (const o of selected) o.style.color = value;
    app.requestRender();
    reflectStyleBar(selectedObj());
    return;
  }
  if (highlighterContext(null)) {
    style.set('hlColor', value);
    reflectStyleBar(null);
    return;
  }
  applyStyle('color', value);
}
document.getElementById('lineStyle').addEventListener('click', (e) => {
  const c = e.target.closest('.seg-cell'); if (!c) return;
  applyStyle('lineStyle', c.dataset.linestyle);
});
document.getElementById('textAlign').addEventListener('click', (e) => {
  const c = e.target.closest('.seg-cell'); if (!c) return;
  const value = c.dataset.textalign;
  if (!['left', 'center', 'right'].includes(value)) return;
  // Always remember the most recent choice for subsequently created text.
  style.set('textAlign', value);
  if (activeEditor?.isTextEditor) {
    // Existing-text editing owns its undo snapshot in text.js. Keep this live
    // UI edit in the editor metadata so it commits together with the text.
    activeEditor.textAlign = value;
    activeEditor.el.style.textAlign = value;
  } else {
    const selectedText = [...app.selection].map((id) => scene.byId(id)).filter((o) => o?.kind === 'text');
    if (selectedText.length) {
      const changed = selectedText.some((o) => (o.style?.textAlign || 'center') !== value);
      if (changed) {
        scene.commit();
        for (const o of selectedText) o.style.textAlign = value;
        app.requestRender();
      }
    }
  }
  reflectStyleBar(selectedObj());
});
document.getElementById('dimArrowEnds').addEventListener('click', (e) => {
  const c = e.target.closest('.seg-cell'); if (!c) return;
  applyStyle('dimArrowEnds', c.dataset.dimarrowends);
});
document.getElementById('arrowHead').addEventListener('click', (e) => {
  const c = e.target.closest('.seg-cell'); if (!c) return;
  applyStyle('arrowHead', c.dataset.arrowhead);
});
document.getElementById('breakMode').addEventListener('click', (e) => {
  const c = e.target.closest('.seg-cell'); if (!c || !breakTool()) return;
  // Tool state (like linear's chain mode), not a style prop — set it directly
  // and toggle the active class ourselves instead of routing through applyStyle.
  breakTool().mode = c.dataset.breakmode;
  document.querySelectorAll('#breakMode .seg-cell').forEach((cell) => cell.classList.toggle('active', cell === c));
});
document.getElementById('fills').addEventListener('click', (e) => {
  const sw = e.target.closest('.fillswatch'); if (!sw) return;
  applyStyle('fillColor', sw.dataset.fill === 'none' ? null : sw.dataset.fill);
});
document.getElementById('specials').addEventListener('click', (e) => {
  const b = e.target.closest('.spec-btn'); if (!b) return;
  insertGlyph(b.dataset.glyph);
});
// While the inline editor is open, clicking style-bar controls must NOT blur it
// (which would commit/close the input). Prevent the focus change on mousedown;
// the click still fires (#7: special-char buttons while typing).
document.querySelector('.stylebar').addEventListener('mousedown', (e) => {
  if ((activeEditor || fcfEditor.isOpen()) && e.target.closest('.spec-btn, .step-btn, .swatch, .seg-cell, .fillswatch')) e.preventDefault();
});
reflectStyleBar(null);
style.onChange(() => { if (!app.selection.size) reflectStyleBar(null); });

// ===== Right cluster =====
document.getElementById('btn-undo').addEventListener('click', () => {
  if (bgApi?.cancelPreview()) { app.requestRender(); return; }
  scene.undo(); app.requestRender();
});
document.getElementById('btn-redo').addEventListener('click', () => {
  if (bgApi?.cancelPreview()) { app.requestRender(); return; }
  scene.redo(); app.requestRender();
});
function syncUndoRedoButtons() {
  document.getElementById('btn-undo').disabled = !scene.canUndo;
  document.getElementById('btn-redo').disabled = !scene.canRedo;
}
scene.onChange(syncUndoRedoButtons);
syncUndoRedoButtons();
bgApi?.mountPanel({ app, scene, toast });

// ===== 裁掉透明邊 (auto-trim) =====
// A one-shot command rather than a tool: no mode to enter, no parameters, and
// Ctrl+Z puts it back. Hovering the button previews the rect that would be
// kept, which is cheaper for the user than a modal confirm step.
function clearTrimPreview() {
  if (!app.overlayDraw) return;
  app.overlayDraw = null;
  app.requestRender();
}
function runAutoTrim() {
  if (bgApi?.isPreviewOpen()) { toast('請先「套用」或「取消」去背預覽', true); return; }
  clearTrimPreview();
  // keepTool: this is fired from the 去背 panel or by Shift+X from any tool;
  // yanking the user into select mode afterwards would be surprising.
  autoTrim(app.env, toast, { keepTool: true });
}
const trimBtn = document.getElementById('bg-trim');
if (trimBtn) {
  trimBtn.addEventListener('click', runAutoTrim);
  trimBtn.addEventListener('mouseenter', () => {
    if (trimBtn.disabled) return;
    const r = computeTrimRect(scene);
    if (!r.ok) return;
    app.overlayDraw = (ctx, env) => drawTrimOverlay(ctx, env, r.rect);
    app.requestRender();
  });
  trimBtn.addEventListener('mouseleave', clearTrimPreview);
}
// ===== Rotate image 90° (top style bar, crop tool only) =====
// Text-labelled, and on the left of the style bar rather than beside undo/redo, so
// a quarter-turn is never mistaken for 復原/重做. The toast says what happened
// and how to take it back.
function runRotate(dir) {
  if (bgApi?.isPreviewOpen()) { toast('請先「套用」或「取消」去背預覽', true); return; }
  if (!rotateImage(app.env, dir)) { toast('沒有圖片可以旋轉', true); return; }
  toast(`已${dir > 0 ? '向右' : '向左'}旋轉 90°（Ctrl+Z 可轉回）`);
}
const rotLeftBtn = document.getElementById('rot-left');
const rotRightBtn = document.getElementById('rot-right');
rotLeftBtn?.addEventListener('click', () => runRotate(-1));
rotRightBtn?.addEventListener('click', () => runRotate(1));
function syncRotateButtons() {
  const off = !scene.baseImage;
  if (rotLeftBtn) rotLeftBtn.disabled = off;
  if (rotRightBtn) rotRightBtn.disabled = off;
  rotRange.disabled = off;
  rotNum.disabled = off;
}

// Custom angle, next to the 90° buttons. Moving the slider / typing only
// previews; letting go, Enter, leaving the field or doing anything else makes it
// real, so there are no 套用／取消 buttons and copy/save can never miss it.
const freeRotation = createFreeRotation(app);
const rotRange = document.getElementById('rot-range');
const rotNum = document.getElementById('rot-num');
function reflectRotation() {
  const deg = freeRotation.angle();
  rotRange.value = String(deg);
  // Not while the user is typing in it: "-" or "1." would be wiped out.
  if (!(freeRotation.isPreviewing() && document.activeElement === rotNum)) rotNum.value = String(deg);
}
function settleRotation() {
  const r = freeRotation.settle();
  reflectRotation();
  if (!r || r.unchanged) return;
  if (!r.ok) toast('這個角度轉出來的圖太大，無法旋轉', true);
  else if (r.deg === 0) toast('已轉回原本角度');
  else toast(`已旋轉 ${r.deg}°（Ctrl+Z 可轉回）`);
}
function previewRotation(deg) {
  if (!scene.baseImage) return;
  if (!Number.isFinite(deg)) { freeRotation.cancel(); return; } // field emptied, or just "-" so far
  if (bgApi?.isPreviewOpen()) { reflectRotation(); toast('請先「套用」或「取消」去背預覽', true); return; }
  freeRotation.preview(deg);
  reflectRotation();
}
rotRange.addEventListener('input', () => previewRotation(rotRange.valueAsNumber));
rotRange.addEventListener('dblclick', () => { previewRotation(0); settleRotation(); });
// NFKC: digits typed through a Chinese IME may come in full-width.
const typedAngle = () => {
  const t = rotNum.value.normalize('NFKC').replace(/[−–]/g, '-').replace('°', '').trim();
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : NaN;
};
rotNum.addEventListener('input', () => previewRotation(typedAngle()));
for (const el of [rotRange, rotNum]) {
  el.addEventListener('change', settleRotation);
  el.addEventListener('blur', settleRotation);
}
// Dragging away and back to the start fires no 'change'.
for (const type of ['pointerup', 'pointercancel']) rotRange.addEventListener(type, () => setTimeout(settleRotation, 0));
rotNum.addEventListener('focus', () => rotNum.select());
// Deferred: Chromium collapses an existing selection only after the click event.
rotNum.addEventListener('click', () => setTimeout(() => { if (!freeRotation.isPreviewing()) rotNum.select(); }, 0));
rotNum.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); settleRotation(); rotNum.select(); }
  else if (e.key === 'Escape') { freeRotation.cancel(); reflectRotation(); rotNum.blur(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    previewRotation(freeRotation.angle() + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
    settleRotation();
  }
  // Typing must not reach the tool hotkeys; Ctrl+Z/Y/S still mean the document.
  const ctrlDoc = (e.ctrlKey || e.metaKey) && ['z', 'y', 's'].includes(e.key.toLowerCase());
  if (!ctrlDoc) e.stopPropagation();
});
// Arrow keys move the focused slider, not a selected annotation.
rotRange.addEventListener('keydown', (e) => { if (ARROW_KEYS.has(e.key)) e.stopPropagation(); });
// Any other action first makes the previewed angle real (Ctrl+Z drops it).
window.addEventListener('pointerdown', (e) => {
  if (e.target !== rotRange && e.target !== rotNum && freeRotation.isPreviewing()) settleRotation();
}, true);
window.addEventListener('keydown', (e) => {
  if (!freeRotation.isPreviewing() || !(e.ctrlKey || e.metaKey) || MODIFIER_KEYS.has(e.key)) return;
  if (e.key.toLowerCase() !== 'z') { settleRotation(); return; }
  e.preventDefault(); e.stopPropagation();
  freeRotation.cancel();
  reflectRotation();
}, true);
scene.onChange(() => { freeRotation.documentChanged(); reflectRotation(); });
scene.onChange(syncRotateButtons);
syncRotateButtons();
document.getElementById('btn-clear').addEventListener('click', () => {
  if (!scene.objects.length) return;
  const n = scene.objects.length;
  scene.commit();
  scene.remove(scene.objects.map((o) => o.id));
  app.selection.clear();
  app.requestRender();
  toast(`已清除 ${n} 個標註（Ctrl+Z 復原）`);
});
// Common tail for "the canvas is now a blank document" — shared by both the
// Electron (history-backed) and plain-browser (confirm-guarded) branches of
// btn-new below so the reset-to-blank bookkeeping can't drift between them.
function resetToBlankDocument() {
  copyPanel.reset();
  scene.setImage(null, 0, 0);
  balloonApi?.reset(scene);
  app.selection.clear();
  app.view = { zoom: 1, panX: 0, panY: 0 };
  app.ui.setZoom(100);
  assignNextSnipFilename();
  dropHint.classList.remove('hidden');
  app.requestRender();
}
// Guards against a second click landing mid-flush: recent.flush() is async,
// and re-entering while it's in flight could race two flush/detach/reset
// sequences against each other (e.g. the second detach() firing before the
// first flush() has actually persisted the outgoing scene).
let newDocBusy = false;
document.getElementById('btn-new').addEventListener('click', async () => {
  if (newDocBusy) return;
  // Blank already — nothing to archive, so don't burn a new snip_* filename
  // or touch the history for a no-op click.
  if (!scene.baseImage && !scene.objects.length) return;
  if (recent.available) {
    newDocBusy = true;
    try {
      // Land the outgoing scene (plus anything still sitting inside the 2s
      // autosave debounce) in its history entry BEFORE clearing the canvas,
      // then detach so the entry it was archived under stops tracking the
      // now-blank canvas — otherwise the very next stroke the user draws
      // would silently autosave into (and overwrite) that old screenshot's
      // history entry instead of starting a fresh one on next image load.
      if (await recent.flush() === false) {
        toast('目前工作無法儲存，已取消開新檔', true);
        return;
      }
      recent.detach();
    } finally {
      newDocBusy = false;
    }
    scene.reset();
    resetToBlankDocument();
    toast('已開新檔，前一張留在下方歷史');
  } else {
    // Plain-browser build: no history to fall back on, so keep the confirm
    // guard as the safety net (Ctrl+Z also still works if they don't mean it).
    // Must check scene.baseImage too, not just scene.objects.length — a bare
    // screenshot with zero annotations used to fail that check and get
    // silently discarded with no confirmation and no way back.
    if ((scene.baseImage || scene.objects.length) && !confirm('開新檔會清空目前的圖片與所有標註，確定嗎？')) return;
    scene.commit();
    scene.remove(scene.objects.map((o) => o.id));
    resetToBlankDocument();
  }
});
// Open an image file via a native picker — the empty-state copy promises this
// ("貼上、拖曳或開啟截圖"), but until now nothing in the UI actually offered it (#6).
const fileOpenInput = document.getElementById('file-open');
function triggerOpenFile() { fileOpenInput.click(); }
document.getElementById('btn-open').addEventListener('click', triggerOpenFile);
document.getElementById('drop-open-btn').addEventListener('click', triggerOpenFile);
fileOpenInput.addEventListener('change', async () => {
  const f = fileOpenInput.files?.[0];
  fileOpenInput.value = '';
  if (f) await replaceDocumentWithImage(f, '開啟圖片失敗');
});
const copyPanel = initCopyPanel({ scene, canvas, toast, canUse: () => !activeEditor && !fcfEditor.isOpen() && !blockedByBgPreview() });
// An unapplied 去背 preview is display-only; copying or saving now would use
// the original image, so ask the user to apply or cancel it first.
function blockedByBgPreview() {
  if (!bgApi?.isPreviewOpen()) return false;
  toast('請先「套用」或「取消」去背預覽', true);
  return true;
}
document.getElementById('btn-save').addEventListener('click', async () => {
  if (blockedByBgPreview()) return;
  try { await savePNG(scene, currentFilename()); toast('已儲存 PNG'); }
  catch { toast('儲存失敗', true); }
});
// A floating image is a full-resolution snapshot, independent of the current
// copy-size setting, subsequent scene edits, and history retention pinning.
const btnPin = document.getElementById('btn-pin');
if (btnPin && window.mechmarkHost?.pinImage) {
  let pinBusy = false;
  const syncPin = () => { btnPin.disabled = pinBusy || (!scene.baseImage && !scene.objects.length); };
  btnPin.hidden = false;
  scene.onChange(syncPin);
  syncPin();
  btnPin.addEventListener('click', async () => {
    if (pinBusy || blockedByBgPreview()) return;
    if (activeEditor || fcfEditor.isOpen()) { toast('請先完成文字編輯', true); return; }
    pinBusy = true;
    syncPin();
    try {
      const name = currentFilename();
      const { blob } = await sceneToClipboardImage(scene);
      const result = await window.mechmarkHost.pinImage({ png: new Uint8Array(await blob.arrayBuffer()), name });
      if (!result?.ok) throw new Error(result?.error || '懸浮貼圖失敗');
      toast(result.hidden ? '已建立懸浮圖，可從系統匣顯示' : '已懸浮貼圖');
    } catch (error) { toast(error.message || '懸浮貼圖失敗', true); }
    finally { pinBusy = false; syncPin(); }
  });
}
// 截圖按鈕（Electron 專屬）：隱藏主視窗 → 觸發框選截圖（與全域快捷鍵同一條流程）。
// 主程序 startCapture() 會 hide() 主視窗、截圖完成後自動 restore/show 回來。
const btnCapture = document.getElementById('btn-capture');
if (btnCapture && window.mechmarkHost?.isElectron) {
  btnCapture.hidden = false;
  btnCapture.style.removeProperty('display');
  btnCapture.addEventListener('click', () => { window.mechmarkHost.requestCapture(); });
}
// Toast: feedback for actions triggered off-canvas (hotkeys) or whose button
// may be scrolled out of view — doesn't rely on the user looking at a button (#4).
let toastTimer = 0;
function toast(msg, bad, duration = 1600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.toggle('bad', !!bad);
  el.hidden = false;
  el.classList.remove('show'); void el.offsetWidth; // restart the transition on repeat toasts
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); setTimeout(() => { el.hidden = true; }, 150); }, duration);
}

// ===== Status bar =====
// Per-tool usage hint (#5): multi-click tools (dimensions, crop) get almost no
// on-canvas guidance otherwise, so first-time use of e.g. angle/radius is guesswork.
const DEFAULT_HINT = '按住 Shift：暫時切換正交鎖定（開↔關）';
const TOOL_HINTS = {
  select: '點擊選取、拖曳移動；Delete 刪除、Shift+Delete 刪除並遞補球標編號、Ctrl+D 複製',
  crop: '拖曳框選裁切範圍，Enter 確認、Esc 取消；上方工具列可把整張圖轉 90° 或任意角度',
  breakline: '拖曳掃過要移除的帶狀區域（上方可切換鋸齒/波浪，Tab 切換水平/垂直）→ 放開即折斷縮短；Esc 取消，Ctrl+Z 復原',
  bgremove: '按「自動去背」預覽整張去背，滑桿調容差；點擊圖上區域可局部去背（魔術棒）。Enter 套用、Esc 取消；「裁掉透明邊」可切掉周圍透明空白',
  ocrtext: '拖曳選取辨識出的文字（雙擊選整行）→ Ctrl+C 複製純文字；Esc 清除選取',
  linear: '點第 1 點 → 第 2 點 → 移動滑鼠設定位置（Tab 切換水平/垂直）→ 點擊鎖定 → 輸入數值（Shift 暫時切換正交鎖定）',
  baseline: '點基準邊兩端 → 每點一個目標點就產生一層標註並輸入數值（Tab 換堆疊側）→ Esc 結束',
  angle: '依序點兩條邊共 4 點 → 移動設定圓弧半徑 → 點擊鎖定 → 輸入角度',
  radius: '點圓周上 3 點定圓 → 輸入半徑',
  diameter: '點圓周上 3 點定圓 → 輸入直徑',
  leader: '點指向處 → 點轉折點 → 輸入文字',
  fcf: '點指向處 → 點轉折點 → 移動放置框 → 點擊鎖定 → 填寫公差框（選取後按 R 隱藏引線）',
  datum: '從特徵邊拖曳到放置處（點擊 = 放在上方）→ 輸入基準字母',
  line: '拖曳畫一條直線',
  arrow: '拖曳畫箭頭；樣式列可切換單/雙箭頭',
  rect: '拖曳畫矩形',
  ellipse: '拖曳畫圓／橢圓',
  text: '點擊輸入自動寬度文字；水平拖曳先建立固定寬度文字方塊',
  pen: '按住拖曳自由繪製',
  highlighter: '按住拖曳繪製螢光筆線條',
  balloon: '點擊放置球標、拖曳＝帶指引箭頭；上方切換數字／字母 → 輸入編號',
};
function updateStatusHint(toolId) {
  document.getElementById('status-hint').textContent = TOOL_HINTS[toolId] || DEFAULT_HINT;
}
const orthoPill = document.getElementById('ortho-pill');
orthoPill.addEventListener('click', toggleOrtho);
function toggleOrtho() {
  app.orthoLock = !app.orthoLock;
  document.getElementById('ortho-dot').classList.toggle('on', app.orthoLock);
  document.getElementById('ortho-text').textContent = `正交鎖定 ${app.orthoLock ? '開' : '關'}`;
}

// ===== Keyboard shortcuts / gesture help overlay (F1, or the ? status-bar button) =====
// Content is assembled from what's actually wired up elsewhere in this file
// (and from the tool registry for the tool list) so it can't drift out of sync.
const helpOverlay = document.getElementById('help-overlay');
const helpBtn = document.getElementById('help-btn');
const helpBackdrop = document.getElementById('help-backdrop');
const helpPanelBody = document.getElementById('help-panel-body');
let helpPanelOpen = false;

function helpRow(label, key) {
  return `<div class="help-row"><span class="help-row-label">${label}</span><span class="help-row-key">${key}</span></div>`;
}
function helpSection(title, rowsHtml) {
  return `<div class="help-section"><div class="help-section-title">${title}</div>${rowsHtml}</div>`;
}

function renderHelpPanel() {
  // 工具：從 registry 動態列出所有「有 hotkey」的工具，未來新工具自動出現。
  const toolRows = toolList()
    .filter((t) => t.hotkey)
    .map((t) => helpRow(t.label, t.hotkey.toUpperCase()))
    .join('');

  const viewRows = [
    helpRow('平移畫布', '滑鼠中鍵拖曳 或 Space+拖曳'),
    helpRow('縮放', '滾輪'),
  ].join('');

  const generalRows = [
    helpRow('貼上圖片（剪貼簿）／貼上複製的物件', 'Ctrl+V'),
    helpRow('複製結果（無選取）／複製選取物件（有選取）', 'Ctrl+C'),
    helpRow('複製選取物件並貼上', 'Ctrl+D'),
    helpRow('復原', 'Ctrl+Z'),
    helpRow('重做', 'Ctrl+Y'),
    helpRow('存成 PNG', 'Ctrl+S'),
    helpRow('刪除選取物件（選取模式）', 'Delete'),
    helpRow('刪除並遞補球標編號（選取模式）', 'Shift+Delete'),
    helpRow('正交鎖定 開／關', 'F8'),
    helpRow('暫時反轉正交鎖定', '按住 Shift'),
    helpRow('翻轉箭頭方向（選取模式，有選取時）', 'R'),
    helpRow('微調選取物件 1px／Shift+方向鍵 10px', '方向鍵'),
    helpRow('切換標註箭頭單／雙向', 'E'),
    helpRow('裁掉周圍多餘的透明空白', 'Shift+X'),
    helpRow('旋轉圖片 90° 或任意角度（連同標註）', '裁切工具 → 上方工具列'),
    helpRow('智慧匹配：新圖依大小自動縮放線粗／文字（約 1000×750 = ×1）', '樣式列「自動」'),
    helpRow('線性標尺／折斷縮短：切換水平/垂直方向；基準標尺：翻轉堆疊側', 'Tab'),
    helpRow('線性標尺：選點時不要自動鎖到其他尺寸線', '按住 Alt'),
    helpRow('取消目前操作 / 關閉本面板', 'Esc'),
  ].join('');

  let html =
    helpSection('工具', toolRows) +
    helpSection('檢視 / 手勢', viewRows) +
    helpSection('通用', generalRows);

  if (window.mechmarkHost?.isElectron) {
    html += helpSection('螢幕截圖（Electron）', helpRow('觸發截圖', formatAccelCompact(captureHotkeyAccel))) +
      '<div class="help-note">可在狀態列的「截圖快捷鍵」按鈕上點一下重新設定。</div>';

    const recentRows = [
      helpRow('切換膠捲條', 'F2'),
      helpRow('點縮圖切換截圖（會自動存回目前標註）', '點擊'),
    ].join('');
    html += helpSection('最近截圖', recentRows) +
      '<div class="help-note">切換歷史後無法用 Ctrl+Z 復原。</div>';
  }

  helpPanelBody.innerHTML = html;
}

function openHelpPanel() {
  if (activeEditor || fcfEditor.isOpen()) return; // editor owns focus/keyboard right now
  renderHelpPanel();
  helpOverlay.hidden = false;
  helpPanelOpen = true;
  helpBtn.classList.add('active');
}
function closeHelpPanel() {
  helpOverlay.hidden = true;
  helpPanelOpen = false;
  helpBtn.classList.remove('active');
}
function toggleHelpPanel() { helpPanelOpen ? closeHelpPanel() : openHelpPanel(); }

helpBtn.addEventListener('click', toggleHelpPanel);
helpBackdrop.addEventListener('click', closeHelpPanel);
document.getElementById('help-panel-close').addEventListener('click', closeHelpPanel);

// ===== Zoom =====
document.getElementById('zoom-in').addEventListener('click', () => app.setZoom(app.view.zoom * 1.2));
document.getElementById('zoom-out').addEventListener('click', () => app.setZoom(app.view.zoom / 1.2));

// ===== Inline text editor =====
function beginTextInput({ worldPos, fontSize, color, multiline, initial, onCommit, onCancel, prefill, caret, anchor, angle, env, boxWidth, textAlign }) {
  endTextInput();
  const el = document.getElementById(multiline ? 'inline-textarea' : 'inline-input');
  const editorEnv = env || app.env;
  const screen = editorEnv.toScreen(worldPos);
  const isTextEditor = textAlign !== undefined || boxWidth !== undefined;
  const resolvedTextAlign = isTextEditor && ['left', 'center', 'right'].includes(textAlign) ? textAlign : 'center';
  el.hidden = false;
  el.value = initial ?? prefill ?? '';
  el.style.left = screen.x + 'px';
  el.style.top = screen.y + 'px';
  // 'top' (free text): editor top-centre sits at the click, text grows downward
  // and is centre-aligned — matches where the committed text renders (#3).
  const rot = angle ? ` rotate(${angle * 180 / Math.PI}deg)` : '';
  el.style.transform = (anchor === 'top' ? 'translate(-50%, 0)' : 'translate(-50%,-50%)') + rot;
  el.style.transformOrigin = anchor === 'top' ? 'center top' : 'center center';
  el.style.textAlign = isTextEditor ? resolvedTextAlign : (anchor === 'top' ? 'center' : 'left');
  el.style.font = `${(fontSize || 15) * editorEnv.zoom}px 'IBM Plex Sans', sans-serif`;
  el.style.lineHeight = isTextEditor ? '1.25' : '1.2';
  el.style.color = color || '#E5342B';
  el.style.minWidth = '2ch';
  const fixedTextWidth = isTextEditor && Number.isFinite(boxWidth) && boxWidth > 0;
  el.style.width = fixedTextWidth ? `${boxWidth * editorEnv.zoom}px` : '';
  if (el.tagName === 'TEXTAREA') el.wrap = isTextEditor && !fixedTextWidth ? 'off' : 'soft';
  activeEditor = { el, onCommit, onCancel, done: false, isTextEditor, textAlign: resolvedTextAlign, boxWidth };
  if (multiline) autosize(el);
  reflectStyleBar(selectedObj());
  setTimeout(() => {
    el.focus();
    // 'end' keeps a prefix (e.g. Ø / R) and places the caret after it
    if (caret === 'end') el.setSelectionRange(el.value.length, el.value.length);
    else el.select();
  }, 0);
}
function endTextInput() {
  if (activeEditor) {
    activeEditor.el.hidden = true;
    activeEditor.el.style.width = '';
    if (activeEditor.el.tagName === 'TEXTAREA') activeEditor.el.wrap = 'soft';
    activeEditor = null;
    reflectStyleBar(selectedObj());
  }
}
function commitEditor() {
  if (!activeEditor || activeEditor.done) return;
  activeEditor.done = true;
  const { el, onCommit, textAlign, boxWidth } = activeEditor;
  const v = el.value;
  const meta = { textAlign, boxWidth };
  endTextInput(); onCommit?.(v, meta);
}
function cancelEditor() {
  if (!activeEditor || activeEditor.done) return;
  activeEditor.done = true;
  const { onCancel } = activeEditor; endTextInput(); onCancel?.();
}
let textMeasureCtx = null;
function autosize(el) {
  el.style.height = 'auto';
  // Auto-width free text must stay visually single-line until the user inserts
  // an explicit newline. A normal textarea has an implicit cols width and would
  // otherwise wrap during editing, then jump back to one line after commit.
  if (activeEditor?.isTextEditor && !(Number.isFinite(activeEditor.boxWidth) && activeEditor.boxWidth > 0)) {
    textMeasureCtx ||= document.createElement('canvas').getContext('2d');
    textMeasureCtx.font = getComputedStyle(el).font;
    const natural = Math.max(...String(el.value).split('\n').map((line) => textMeasureCtx.measureText(line).width), 0);
    const minimum = textMeasureCtx.measureText('MM').width;
    el.style.width = `${Math.ceil(Math.max(minimum, natural + 1))}px`;
  }
  el.style.height = el.scrollHeight + 'px';
}
function insertGlyph(g) {
  if (!activeEditor) return;
  const el = activeEditor.el;
  const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? el.value.length;
  el.value = el.value.slice(0, s) + g + el.value.slice(e);
  el.selectionStart = el.selectionEnd = s + g.length;
  if (el.tagName === 'TEXTAREA') autosize(el);
  el.focus();
}
for (const el of [document.getElementById('inline-input'), document.getElementById('inline-textarea')]) {
  el.addEventListener('input', () => { if (el.tagName === 'TEXTAREA') autosize(el); });
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !(e.shiftKey && el.tagName === 'TEXTAREA')) { e.preventDefault(); commitEditor(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEditor(); }
    if (el.tagName === 'TEXTAREA') setTimeout(() => autosize(el), 0);
  });
  el.addEventListener('blur', () => commitEditor());
}

// ===== Copy / paste / duplicate annotation objects (FR-GEN) =====
// Internal object clipboard (separate from the OS clipboard used for images).
let objClipboard = [];
let pasteCount = 0;
// Written (best-effort) to the OS clipboard as text/plain whenever we copy
// objects internally, so the OS 'paste' handler below can tell "user wants to
// paste the objects they just copied in THIS app" apart from "user switched to
// another app, copied something else (or nothing), and is now pasting here" —
// without permanently hijacking Ctrl+V the way an unconditional objClipboard.length
// check would (that broke pasting external images after any internal copy).
const OBJ_CLIPBOARD_SENTINEL = 'mechmark/objects-v1';
function copySelection() {
  const objs = [...app.selection].map((id) => scene.byId(id)).filter(Boolean);
  if (!objs.length) return false;
  objClipboard = objs.map((o) => JSON.parse(JSON.stringify(o)));
  pasteCount = 0;
  navigator.clipboard?.writeText(OBJ_CLIPBOARD_SENTINEL).catch(() => {});
  return true;
}
function pasteClipboard() {
  if (!objClipboard.length) return;
  pasteCount += 1;
  const off = 16 * pasteCount; // each successive paste steps further (world px)
  scene.commit();
  const ids = [];
  // Remap groupId (baseline runs — see tools/baseline.js) so a pasted copy
  // forms its own group instead of merging into the original's: one shared
  // old->new map per paste call, so every object from the same source group
  // lands on the same new tag.
  const groupMap = new Map();
  const reservedGroupIds = new Set(scene.objects.map((o) => o.groupId).filter(Boolean));
  const nextGroupId = (source) => {
    let n = 1;
    let candidate = `${source}_p${n}`;
    while (reservedGroupIds.has(candidate)) candidate = `${source}_p${++n}`;
    reservedGroupIds.add(candidate);
    return candidate;
  };
  for (const src of objClipboard) {
    const o = JSON.parse(JSON.stringify(src));
    delete o.id;          // scene.add() assigns a fresh id
    delete o._labelPos;   // transient render cache — recomputed on draw
    delete o._frameBox;   // transient render cache — recomputed on draw
    if (o.groupId) {
      if (!groupMap.has(o.groupId)) groupMap.set(o.groupId, nextGroupId(o.groupId));
      o.groupId = groupMap.get(o.groupId);
    }
    app.env.typeFor(o.kind)?.translate?.(o, off, off);
    // Copy in the SOURCE balloon's sequence, regardless of the active mode.
    // Legacy letter labels and custom part codes remain free text.
    const balloonSequence = balloonApi?.sequenceFor(o);
    if (balloonSequence) {
      o.numberingMode = balloonSequence.mode;
      o.text = balloonApi.next(scene, balloonSequence.mode);
    }
    ids.push(scene.add(o).id);
    if (balloonSequence) balloonApi.noteCommitted(scene, o);
  }
  app.setTool('select');
  app.env.selection.set(ids);
  app.requestRender();
}

// ===== Keyboard (global) =====
const hotkeys = new Map();
for (const t of toolList()) if (t.hotkey) hotkeys.set(t.hotkey, t.id);

// Arrow-key nudge (select mode only): moves the selection by 1 world px, or
// 10 with Shift. A held-down arrow repeats keydown many times per second, so
// we must NOT scene.commit() on every one of those — that would blow through
// the 200-entry undo cap in a couple of seconds. Instead the first nudge of a
// "burst" commits once and sets `nudgeBurst`; it's cleared (so the next nudge
// starts a fresh undo snapshot) on: releasing an arrow key, any pointerdown,
// or any other non-modifier keydown. Modifier-only keydowns (Shift/Ctrl/Alt/
// Meta) must NOT clear it, else toggling Shift mid-burst (to switch the 1px/
// 10px step) would incorrectly split the burst into extra undo entries.
const ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
let nudgeBurst = false;
document.addEventListener('pointerdown', () => { nudgeBurst = false; }, true);
document.addEventListener('keyup', (e) => { if (ARROW_KEYS.has(e.key)) nudgeBurst = false; });

document.addEventListener('keydown', (e) => {
  if (!ARROW_KEYS.has(e.key) && !MODIFIER_KEYS.has(e.key)) nudgeBurst = false;
  // The help overlay owns the keyboard while open: Esc/F1 close it, everything
  // else (tool hotkeys, Ctrl+Z, etc.) is swallowed so it can't act "through" the
  // panel on whatever was selected/active underneath.
  if (helpPanelOpen) {
    if (e.key === 'Escape' || e.key === 'F1') { e.preventDefault(); closeHelpPanel(); }
    return;
  }
  if (e.key === 'F1') { e.preventDefault(); toggleHelpPanel(); return; }
  if (activeEditor || fcfEditor.isOpen()) return; // editor owns the keyboard
  if (e.key === 'F8') { e.preventDefault(); toggleOrtho(); return; }
  if (e.key === 'F2') { e.preventDefault(); filmstrip.toggle(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (bgApi?.cancelPreview()) { app.requestRender(); return; }
    e.shiftKey ? scene.redo() : scene.undo(); app.requestRender(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    if (bgApi?.cancelPreview()) { app.requestRender(); return; }
    scene.redo(); app.requestRender(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (blockedByBgPreview()) return;
    savePNG(scene, currentFilename()).then(() => toast('已儲存 PNG')).catch(() => toast('儲存失敗', true));
    return;
  }
  // Copy / duplicate objects. Paste (both external images and the internal
  // object clipboard) is handled entirely by the OS 'paste' event below.
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const ck = e.key.toLowerCase();
    if (ck === 'c') {
      e.preventDefault();
      if (app.activeToolId === 'ocrtext' && ocrApi?.hasSelection()) {
        navigator.clipboard.writeText(ocrApi.getSelectedText())
          .then(() => toast('已複製文字'))
          .catch(() => toast('複製失敗', true));
        return;
      }
      if (app.selection.size) copySelection();        // selected objects → internal clipboard
      else copyPanel.copy(); // whole image uses the visible copy settings
      return;
    }
    // Ctrl+V is intentionally NOT handled here: pasting (both external images
    // and the internal object clipboard) is routed entirely through the OS
    // 'paste' event handler below, so it works the same whether the browser
    // fires it via keyboard, the Edit menu, or a touch/pen gesture — and so an
    // internal copy earlier in the session can never permanently swallow
    // Ctrl+V and block pasting external images afterwards.
    if (ck === 'd' && app.selection.size) { e.preventDefault(); if (copySelection()) pasteClipboard(); return; }
  }
  // Only delete via keyboard in select mode — otherwise Backspace mid-creation
  // (e.g. between dimension clicks) would silently destroy a prior selection.
  if ((e.key === 'Delete' || e.key === 'Backspace') && app.activeToolId === 'select') {
    // Plain Delete/Backspace: keep-gap (freed numbers just become refillable).
    // Shift+Delete: renumber every surviving balloon above a deleted number
    // down by one. Both run inside deleteSelection()'s single undo snapshot.
    app.deleteSelection((deletedObjects) => {
      if (!balloonApi) return;
      if (!deletedObjects.some((o) => balloonApi.sequenceFor(o))) return;
      if (e.shiftKey) { balloonApi.renumberAfterDelete(scene, deletedObjects); toast('已遞補重編球標'); }
      else balloonApi.noteDeleted(scene, deletedObjects);
    });
    return;
  }
  // Arrow-key nudge (select mode, non-empty selection, no Ctrl/Meta so a future
  // Ctrl+Arrow shortcut isn't shadowed). See `nudgeBurst` above for undo merging.
  if (ARROW_KEYS.has(e.key) && app.activeToolId === 'select' && app.selection.size && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    if (!nudgeBurst) { scene.commit(); nudgeBurst = true; }
    for (const id of app.selection) {
      const o = scene.byId(id);
      if (o) app.env.typeFor(o.kind)?.translate?.(o, dx, dy);
    }
    // One undo step per burst, but autosave must see every finished position.
    scene.notifyChanged();
    app.requestRender();
    return;
  }
  if (app.onKeyDown(e)) return; // active tool consumed (Esc etc.)
  const k = e.key.toLowerCase();
  // R flips the selected object's arrows in select mode (FR-MARK-1): dimensions
  // toggle back-to-back ↔ face-to-face, arrow marks reverse head/tail. Else → Rect tool.
  if (k === 'r' && app.activeToolId === 'select' && app.selection.size) {
    const sel = [...app.selection].map((id) => scene.byId(id)).filter(Boolean);
    const act = sel.filter((o) => { const t = app.env.typeFor(o.kind); return t && (t.flipArrows || t.reverse || t.toggleArrow); });
    if (act.length) {
      scene.commit();
      for (const o of act) { const t = app.env.typeFor(o.kind); (t.flipArrows || t.reverse || t.toggleArrow)(o); }
      app.requestRender(); return;
    }
  }
  // E toggles linear-dimension arrowheads double ↔ single: applies to selected
  // linear dimensions, or to the current style while the linear/chain tool is active.
  if (k === 'e' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const selLinear = app.activeToolId === 'select' &&
      [...app.selection].map((id) => scene.byId(id)).find((o) => o?.kind === 'linear');
    if (selLinear || app.activeToolId === 'linear' || app.activeToolId === 'baseline') {
      const cur = (selLinear ? selLinear.style.dimArrowEnds : style.current.dimArrowEnds) || 'both';
      applyStyle('dimArrowEnds', cur === 'both' ? 'one' : 'both');
      return;
    }
  }
  // Shift+X — 裁掉透明邊: the one-shot sibling of the X crop tool. Must be
  // tested before the generic hotkey dispatch below, which would otherwise see
  // plain 'x' and switch to the crop tool instead.
  if (k === 'x' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); runAutoTrim(); return; }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && hotkeys.has(k)) { app.setTool(hotkeys.get(k)); }
});
document.addEventListener('keyup', (e) => app.onKeyUp(e));

// ===== Paste / drag-drop image (FR-IO-2) =====
// Priority: (a) a real image/* FILE item on the DOM ClipboardEvent (the common
// browser/OS-clipboard case) → (b) Electron's OS-clipboard fallback, for
// sources like PowerPoint that register EMF + a "PNG" format Chromium never
// surfaces as image/* here (also the preferred path when PowerPoint *also*
// puts an image/svg+xml string item on the clipboard — see below) → (c) a
// same-tick synchronous getAsString() read of an image/svg+xml STRING item,
// only reached in a plain browser with no Electron bridge → (d) the internal
// object clipboard, but ONLY when the OS clipboard's text/plain is our own
// sentinel (or the paste event carries no clipboard items at all, e.g. a
// synthetic/DevTools paste) — never as a blind fallback, so switching apps
// and copying something else (or nothing) doesn't cause a stale internal
// copy to reappear on the canvas.
//
// PowerPoint images that carry a vector representation register BOTH an
// image/svg+xml item (kind: "string") and an image/png item (kind: "file") —
// the SVG item is listed first. The old code picked the first item whose
// `type` started with "image/" regardless of `kind`, so it grabbed the SVG
// string item and called `.getAsFile()` on it, which returns null per spec
// for a string-kind item; the null was then handed to loadImageInto(), which
// threw deep inside (isHeic() reading `.type` off null) as an *unhandled*
// promise rejection — paste silently did nothing, no toast, no error. Now we
// only ever pick a file-kind item here, and handle the string-kind SVG case
// explicitly and safely.
window.addEventListener('paste', async (e) => {
  // Text inputs / the inline text-object editor / the FCF editor own paste
  // for themselves — don't intercept or preventDefault anything there.
  const t = e.target;
  const isTextTarget = t && (
    t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable
  );
  if (isTextTarget || activeEditor || fcfEditor.isOpen()) return;

  // Snapshot both clipboardData reads synchronously, before any await: Chromium
  // tears down the DataTransfer once the paste event's synchronous dispatch ends,
  // so getData() called after an `await` (e.g. the readClipboardImage() round
  // trip below) silently returns '' — which broke the sentinel check in the
  // internal-object-clipboard branch under Electron.
  const items = [...(e.clipboardData?.items || [])];
  const text = e.clipboardData?.getData('text/plain') || '';
  const imageItem = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  if (imageItem) {
    e.preventDefault();
    await replaceDocumentWithImage(imageItem.getAsFile(), '貼上圖片失敗');
    return;
  }

  if (window.mechmarkHost?.readClipboardImage) {
    try {
      const bytes = await window.mechmarkHost.readClipboardImage();
      if (bytes) {
        e.preventDefault();
        await replaceDocumentWithImage(new Blob([bytes], { type: 'image/png' }), '貼上圖片失敗');
        return;
      }
    } catch { /* fall through to the internal-clipboard path below */ }
  }

  // No Electron bridge (plain browser) and no file-kind image item: fall back
  // to a same-tick synchronous getAsString() read of an image/svg+xml string
  // item, since the DataTransfer is torn down once this handler yields to an
  // await/microtask boundary that crosses the synchronous dispatch.
  const svgItem = items.find((i) => i.kind === 'string' && i.type === 'image/svg+xml');
  if (svgItem && !window.mechmarkHost?.readClipboardImage) {
    e.preventDefault();
    const svgText = await new Promise((resolve) => svgItem.getAsString(resolve));
    await replaceDocumentWithImage(new Blob([svgText], { type: 'image/svg+xml' }), '貼上圖片失敗');
    return;
  }

  if (objClipboard.length) {
    const noItems = items.length === 0;
    if (text === OBJ_CLIPBOARD_SENTINEL || noItems) {
      e.preventDefault();
      pasteClipboard();
    }
  }
});
wrap.addEventListener('dragover', (e) => { e.preventDefault(); wrap.classList.add('drag-over'); });
wrap.addEventListener('dragleave', () => wrap.classList.remove('drag-over'));
wrap.addEventListener('drop', async (e) => {
  e.preventDefault(); wrap.classList.remove('drag-over');
  // .heic often arrives with an empty MIME type on Windows — match by name too.
  const f = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/') || /\.hei[cf]$/i.test(f.name));
  if (f) await replaceDocumentWithImage(f, '開啟圖片失敗');
});
// opts.name / opts.fromHistory let the recent-history restore path (recent.js)
// reuse this same "just got a new base image" pipeline without also minting a
// fresh snip_* filename or mistaking a restore for a brand-new capture.
function afterImage(opts = {}) {
  copyPanel.reset();
  dropHint.classList.add('hidden');
  if (opts.name) { activeFilename = opts.name; filenameDisplay.textContent = activeFilename; }
  else assignNextSnipFilename();
  // fit image into view
  const s = scene.imageSize, W = canvas.clientWidth, H = canvas.clientHeight;
  const z = Math.min(1, (W - 80) / s.w, (H - 80) / s.h);
  app.view.zoom = z;
  app.view.panX = (W - s.w * z) / 2;
  app.view.panY = (H - s.h * z) / 2;
  app.ui.setZoom(Math.round(z * 100));
  app.requestRender();
  // Fold this load into the recent-history timeline: a restore reattaches to
  // its existing entry (no new autosave needed until it's edited again), any
  // other load (capture/paste/drop/open) starts a fresh entry.
  if (opts.fromHistory) { recent.noteRestored(opts.fromHistory); return Promise.resolve(true); }
  return recent.beginNew(activeFilename);
}
function currentFilename() {
  return activeFilename;
}

// Shared by every "load a PNG blob as the base image" path (drag-drop, file
// open, clipboard paste, and — via recent.js — history restore): reset the
// document, decode the blob (transparently restoring a re-editable scene if
// the PNG carries MechMark's metadata chunk), then run the common post-load
// setup. Kept here rather than duplicated inside recent.js so the history
// module never has to know about view-fitting/filename/balloon-reset details.
async function loadFromBlob(blob, opts) {
  scene.reset();
  await loadImageInto(scene, blob);
  await afterImage(opts);
  app.requestRender();
}

// Move a separately decoded scene into the live one. With recent history the
// outgoing document is already saved there, so the new image starts a fresh
// undo history (same as a capture). The plain browser build has no history,
// so the swap stays undoable instead.
function adoptStagedScene(staged) {
  if (recent.available) scene.reset(); else scene.commit();
  scene.setImage(
    staged.baseImage,
    staged.imageSize?.w || 0,
    staged.imageSize?.h || 0,
    staged.imageHasAlpha,
  );
  scene.setObjects(staged.objects, staged.balloonNumbering);
  app.requestRender();
}

// Replace the document with a user-supplied image (open picker, paste,
// drag-drop). Decode away from the live scene first so a bad file leaves the
// current work untouched, then save the outgoing document before swapping.
// Calls run one at a time so two quick pastes cannot interleave.
let replaceImageTail = Promise.resolve();
function replaceDocumentWithImage(blob, failMessage) {
  const run = async () => {
    if (!blob) { toast(failMessage, true); return false; }
    const staged = new Scene();
    try {
      await loadImageInto(staged, blob);
    } catch (err) {
      console.error('[mechmark] image load failed:', err);
      toast(failMessage, true);
      return false;
    }
    if (await recent.flush() === false) {
      toast('目前工作無法儲存，已取消載入新圖片', true);
      return false;
    }
    adoptStagedScene(staged);
    return afterImage();
  };
  const task = replaceImageTail.then(run);
  replaceImageTail = task.catch(() => false);
  return task;
}

// Recent-capture-history manager (state/persistence only — no UI yet). Safe
// to construct even in the plain-browser build: initRecent() no-ops every
// method when window.mechmarkHost.recent isn't present.
const recent = initRecent({ scene, loadFromBlob, getFilename: currentFilename, toast });

// Bottom filmstrip UI over the recent-capture history above — a no-op with
// the strip left [hidden] in the plain-browser build (recent.available === false).
const filmstrip = initFilmstrip({ recent, toast });
filmstrip.refresh();

// start on select
app.setTool('select');
ui.setObjCount(0);

// ===== First-run help nudge =====
// Don't auto-open the full overlay (too intrusive on first launch) — just point
// at how to find it, once, and remember that with localStorage.
try {
  if (!localStorage.getItem('mechmark.helpSeen')) {
    setTimeout(() => toast('按 F1 或點 ? 查看快捷鍵總覽', false, 4000), 800);
    localStorage.setItem('mechmark.helpSeen', '1');
  }
} catch { /* localStorage unavailable (e.g. privacy mode) — skip the nudge */ }

// expose for debugging / Electron host integration
window.mechmark = { app, scene, style, recent, filmstrip, copyPanel };

// Electron host bridge: accept captured images (Phase 2/3).
function dataUrlToBlob(src) {
  // Decode a data: URL without fetch(): the Electron shell's CSP (connect-src)
  // blocks fetching data: URLs, which would make captured images silently fail.
  const comma = src.indexOf(',');
  const meta = src.slice(5, comma);
  const mime = meta.split(';')[0] || 'image/png';
  const payload = src.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}
window.mechmark.loadImage = async (src) => {
  let blob = src;
  if (typeof src === 'string') {
    blob = src.startsWith('data:') ? dataUrlToBlob(src) : await (await fetch(src)).blob();
  }
  await loadImageInto(scene, blob);
  await afterImage();
};
window.mechmarkHost?.onCapture?.(async (dataUrl) => {
  // The outgoing scene (whatever the user was just annotating) must be saved
  // to its history entry BEFORE scene.reset() wipes it — otherwise a capture
  // fired while unsaved edits are still pending would lose them permanently.
  if (await recent.flush() === false) {
    toast('目前工作無法儲存，已取消截圖載入', true);
    return;
  }
  scene.reset();
  window.mechmark.loadImage(dataUrl).catch((err) => console.error('[mechmark] load capture failed:', err));
});
window.mechmarkHost?.onCaptureError?.((msg) => { console.error('[mechmark] capture error:', msg); alert(msg); });
window.mechmarkHost?.onOpenFile?.((payload) => loadOpenFilePayload(payload, {
  createScene: () => new Scene(),
  decode: loadImageInto,
  recent,
  adopt: adoptStagedScene,
  afterImage,
  toast,
  logError: (err) => console.error('[mechmark] open-file load failed:', err),
}), (payload) => toast(`${payload?.name || '圖片'}：${payload?.message || '讀取失敗'}`, true));

// Belt-and-suspenders autosave flush: beforeunload won't fire when Electron
// hides the window to the tray (it isn't a real close), so also flush on
// blur/hidden. All three are cheap no-ops when nothing is dirty.
window.addEventListener('beforeunload', () => { recent.flush(); });
window.addEventListener('blur', () => { recent.flush(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) recent.flush(); });

// ===== Capture-hotkey recorder (Electron only) =====
// Electron accelerator name lookup, keyed by e.key. Escape isn't in here — the
// recording loop below intercepts it as "cancel" before this table is consulted.
const ACCEL_NAMED = {
  ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Enter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  PrintScreen: 'PrintScreen', Pause: 'Pause',
};
// Keys allowed to be a global hotkey on their own, without Ctrl/Alt/Win — everything else
// would otherwise steal a plain typing key out from under every other window.
const BARE_OK = (k) => /^F\d{1,2}$/.test(k) || k === 'PrintScreen';

// The primary key must come from e.code, never e.key: on a US keyboard, Shift+2's e.key is
// '@', which used to produce the unparseable "Control+Shift+@" — the reason the default
// hotkey (Ctrl+Shift+2) couldn't even be re-recorded from what the pill displayed.
function accelBaseKey(e) {
  const c = e.code || '';
  if (/^Digit[0-9]$/.test(c)) return c.slice(5);   // Digit2 -> "2"
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);     // KeyS   -> "S"
  if (/^F\d{1,2}$/.test(e.key)) return e.key;
  return ACCEL_NAMED[e.key] || null;
}

// Classifies one keydown during recording:
//   { state:'pending' }        only modifier keys held so far, keep waiting
//   { state:'ok', accel }      usable global-hotkey accelerator string
//   { state:'bad', why }       a real key, but not acceptable — why is user-facing (zh)
function classifyAccelerator(e) {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return { state: 'pending' };
  const key = accelBaseKey(e);
  if (!key) return { state: 'bad', why: '這個按鍵不能當熱鍵' };
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  // Shift alone doesn't count as a "real" modifier: Shift+S etc. would still steal a typing key.
  const hasRealMod = e.ctrlKey || e.altKey || e.metaKey;
  if (!hasRealMod && !BARE_OK(key)) {
    return { state: 'bad', why: `${prettyAccel(mods.concat(key).join('+'))} 不能單獨使用，請加上 Ctrl、Alt 或 Win 鍵` };
  }
  return { state: 'ok', accel: mods.concat(key).join('+') };
}
function prettyAccel(a) { return accelTokens(a).join(' + '); } // pill display: spaced

async function setupHotkeyUI() {
  const ortho = document.getElementById('ortho-pill');
  if (!ortho) return;
  const st = (await window.mechmarkHost.getHotkey()) || {};
  let current = st.hotkey || st.default || 'Control+Shift+2';
  captureHotkeyAccel = current; refreshCaptureHotkeyDisplays(); // sync drop-hint + help panel
  let recording = false;
  const pill = document.createElement('button');
  pill.className = 'ortho-pill hotkey-pill';
  pill.title = '點一下，然後按下新的組合鍵來設定截圖快捷鍵';
  pill.innerHTML = '<span class="ortho-text">截圖快捷鍵</span><span class="ortho-key" id="hk-label"></span>';
  ortho.insertAdjacentElement('afterend', pill);
  const label = pill.querySelector('#hk-label');
  const show = (txt) => { label.textContent = txt; };
  show(prettyAccel(current));
  if (st.registered === false) {
    pill.classList.add('unbound');
    // Delayed past the first-run help toast (800ms trigger, 4000ms shown, see below): toast()
    // is a singleton element, so firing both close together would just have one clobber the
    // other. 5200ms clears the help toast's display window before this one takes over.
    setTimeout(() => toast(`截圖快捷鍵 ${prettyAccel(current)} 被其他程式佔用，點狀態列重新設定`, true, 5000), 5200);
  }

  pill.addEventListener('click', () => {
    recording = !recording;
    pill.classList.toggle('recording', recording);
    if (recording) {
      show('按組合鍵…');
      toast('按下新的組合鍵：需搭配 Ctrl / Alt / Win，或用 F1–F12、PrintScreen。Esc 取消', false, 3600);
    } else show(prettyAccel(current));
  });

  // Shared tail of the recording flow: exits recording state, pushes the accel to the main
  // process, and reports the outcome. Called from both the keydown path below and the
  // PrintScreen keyup workaround (see below) so they can't drift apart.
  async function finishRecording(accel) {
    recording = false; pill.classList.remove('recording');
    const res = await window.mechmarkHost.setHotkey(accel);
    if (res && res.ok) {
      current = res.hotkey; show(prettyAccel(current));
      captureHotkeyAccel = current; refreshCaptureHotkeyDisplays();
      pill.classList.remove('unbound');
      const collision = hotkeys.has(accel) || ['F1', 'F2', 'F8'].includes(accel);
      toast(collision
        ? `截圖快捷鍵已設為 ${prettyAccel(current)}（此鍵在視窗內原本的功能會被全域熱鍵蓋過）`
        : `截圖快捷鍵已設為 ${prettyAccel(current)}`);
    } else {
      show(prettyAccel(current));
      toast(res && res.reason === 'invalid' ? '這組按鍵格式無效，請重新設定' : `${prettyAccel(accel)} 已被其他程式佔用`, true);
    }
  }

  window.addEventListener('keydown', async (e) => {
    if (!recording || activeEditor) return;
    if (e.key === 'Escape') { recording = false; pill.classList.remove('recording'); show(prettyAccel(current)); e.preventDefault(); e.stopPropagation(); return; }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
      // Live feedback while modifiers are held, so recording doesn't look inert (#1).
      const mods = [];
      if (e.ctrlKey) mods.push('Ctrl');
      if (e.altKey) mods.push('Alt');
      if (e.shiftKey) mods.push('Shift');
      if (e.metaKey) mods.push('Win');
      show(mods.length ? mods.join(' + ') + ' + …' : '按組合鍵…');
      return; // not preventDefault: don't interfere with OS modifier handling
    }
    const r = classifyAccelerator(e);
    if (r.state === 'bad') {
      // Stay in recording state — the user can just press again immediately, instead of the
      // old silent no-op that made the recorder look broken.
      e.preventDefault(); e.stopPropagation();
      toast(r.why, true);
      return;
    }
    e.preventDefault(); e.stopPropagation();
    await finishRecording(r.accel);
  }, true); // capture phase: intercept before the tool/keyboard handlers

  window.addEventListener('keyup', async (e) => {
    if (!recording || activeEditor) return;
    // Chromium on Windows never fires 'keydown' for PrintScreen — only 'keyup'. It's the first
    // key a screenshot-tool user reaches for, so without this it looks exactly like the old
    // silent-no-op bug: press it during recording and nothing happens, because the keydown
    // listener above never sees it at all. Restricted to this one key so it can't double-fire
    // for keys the keydown listener already handled (recording is already false by then).
    if (e.code !== 'PrintScreen' && e.key !== 'PrintScreen') return;
    e.preventDefault(); e.stopPropagation();
    const r = classifyAccelerator(e);
    if (r.state === 'ok') await finishRecording(r.accel);
  }, true);
}

// ===== Launch-at-login toggle (Electron only) =====
async function setupStartupUI() {
  const anchor = document.getElementById('ortho-pill');
  if (!anchor || !window.mechmarkHost.getStartOnBoot) return;
  let on = !!(await window.mechmarkHost.getStartOnBoot());
  const pill = document.createElement('button');
  pill.className = 'ortho-pill startup-pill';
  pill.title = '開機時自動啟動 MechMark（最小化到系統匣）';
  pill.innerHTML =
    '<span class="ortho-dot" id="startup-dot"></span>' +
    '<span class="ortho-text" id="startup-text"></span>';
  anchor.insertAdjacentElement('afterend', pill);
  const dot = pill.querySelector('#startup-dot');
  const text = pill.querySelector('#startup-text');
  const render = () => { dot.classList.toggle('on', on); text.textContent = '開機啟動 ' + (on ? '開' : '關'); };
  render();
  pill.addEventListener('click', async () => {
    pill.disabled = true;
    try { on = !!(await window.mechmarkHost.setStartOnBoot(!on)); }
    finally { pill.disabled = false; render(); }
  });
}
// Both pills insertAdjacentElement('afterend', …) on the same #ortho-pill anchor, so whichever
// runs second ends up visually first. Sequencing them (rather than the old two independent
// fire-and-forget calls, whose relative await-resolve order was unpredictable) fixes that:
// running startup first, then hotkey, yields the stable left-to-right order
// 正交鎖定 → 截圖快捷鍵 → 開機啟動.
if (window.mechmarkHost?.isElectron) {
  (async () => { await setupStartupUI(); await setupHotkeyUI(); })();
}

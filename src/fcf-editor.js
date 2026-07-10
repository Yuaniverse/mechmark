// ===== Feature Control Frame structured editor =====
// A popup panel (built once into the static #fcf-editor container) for
// composing an FCF: geometric characteristic symbol, Ø prefix, tolerance
// value, Ⓜ/Ⓛ modifier, and up to 3 datum references. Deliberately NOT the
// generic inline text input (beginTextInput) — an FCF is structured data,
// not free text — so it gets its own commit/cancel/outside-click contract
// mirroring the inline editor's semantics (Enter=commit, Esc=cancel,
// clicking the canvas while open commits).

import { GDT_SYMBOLS, symbolThumbnail } from './gdt-symbols.js';

const MOD_LABEL = { '': '–', M: 'Ⓜ', L: 'Ⓛ' };

export function initFcfEditor() {
  const root = document.getElementById('fcf-editor');
  let state = null; // { symbol, diameter, modifier, onCommit, onCancel }
  let isOpen_ = false;

  const symGrid = document.createElement('div');
  symGrid.className = 'fcf-sym-grid';
  const symButtons = new Map();
  for (const s of GDT_SYMBOLS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fcf-sym-btn';
    btn.title = s.label;
    btn.appendChild(symbolThumbnail(s.id, 20, '#1f2430'));
    btn.addEventListener('click', () => setSymbol(s.id));
    symButtons.set(s.id, btn);
    symGrid.appendChild(btn);
  }

  const tolRow = document.createElement('div');
  tolRow.className = 'fcf-row';
  const diaBtn = document.createElement('button');
  diaBtn.type = 'button';
  diaBtn.className = 'fcf-toggle';
  diaBtn.textContent = 'Ø';
  diaBtn.title = '直徑前綴';
  diaBtn.addEventListener('click', () => {
    state.diameter = !state.diameter;
    diaBtn.classList.toggle('active', state.diameter);
  });
  const tolInput = document.createElement('input');
  tolInput.type = 'text';
  tolInput.className = 'fcf-input fcf-tol-input';
  tolInput.placeholder = '0.1';
  tolInput.inputMode = 'decimal';
  const modGroup = document.createElement('div');
  modGroup.className = 'fcf-mod-group';
  const modButtons = {};
  for (const key of ['', 'M', 'L']) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = MOD_LABEL[key];
    b.title = key === 'M' ? '最大實體條件 (M)' : key === 'L' ? '最小實體條件 (L)' : '無修飾';
    b.addEventListener('click', () => { state.modifier = key || null; reflectModifier(); });
    modButtons[key] = b;
    modGroup.appendChild(b);
  }
  tolRow.append(diaBtn, tolInput, modGroup);

  const datumContainer = document.createElement('div');
  datumContainer.className = 'fcf-datum-rows';
  const datumRows = [];
  for (let i = 0; i < 3; i++) {
    const row = document.createElement('div');
    row.className = 'fcf-row fcf-datum-row';
    const label = document.createElement('span');
    label.className = 'fcf-datum-label';
    label.textContent = `基準 ${i + 1}`;
    const letterInput = document.createElement('input');
    letterInput.type = 'text';
    letterInput.className = 'fcf-input fcf-datum-letter';
    letterInput.maxLength = 1;
    letterInput.addEventListener('input', () => {
      letterInput.value = letterInput.value.toUpperCase().slice(0, 1);
    });
    const modBtn = document.createElement('button');
    modBtn.type = 'button';
    modBtn.className = 'fcf-datum-mod';
    modBtn.dataset.mod = '';
    modBtn.textContent = MOD_LABEL[''];
    modBtn.addEventListener('click', () => {
      const order = ['', 'M', 'L'];
      const next = order[(order.indexOf(modBtn.dataset.mod) + 1) % order.length];
      modBtn.dataset.mod = next;
      modBtn.textContent = MOD_LABEL[next];
    });
    row.append(label, letterInput, modBtn);
    datumContainer.appendChild(row);
    datumRows.push({ letterInput, modBtn });
  }

  const footer = document.createElement('div');
  footer.className = 'fcf-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'fcf-btn fcf-cancel';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => doCancel());
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'fcf-btn fcf-ok';
  okBtn.textContent = '確定';
  okBtn.addEventListener('click', () => doCommit());
  footer.append(cancelBtn, okBtn);

  root.append(symGrid, tolRow, datumContainer, footer);

  function setSymbol(id) {
    state.symbol = id;
    for (const [sid, btn] of symButtons) btn.classList.toggle('active', sid === id);
  }
  function reflectModifier() {
    for (const [key, b] of Object.entries(modButtons)) b.classList.toggle('active', (state.modifier || '') === key);
  }

  function doCommit() {
    if (!state) return;
    const frame = {
      symbol: state.symbol,
      diameter: !!state.diameter,
      tolerance: tolInput.value.trim() || '0',
      modifier: state.modifier || null,
      datums: datumRows
        .map((r) => ({ letter: r.letterInput.value.trim().toUpperCase(), modifier: r.modBtn.dataset.mod || null }))
        .filter((d) => d.letter),
    };
    const { onCommit } = state;
    close();
    onCommit?.(frame);
  }
  function doCancel() {
    if (!state) return;
    const { onCancel } = state;
    close();
    onCancel?.();
  }

  root.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); doCommit(); }
    else if (e.key === 'Escape') { e.preventDefault(); doCancel(); }
  });

  function onOutsidePointerDown(e) {
    if (!isOpen_ || root.contains(e.target)) return;
    doCommit();
  }

  function open({ worldPos, frame, onCommit, onCancel, env }) {
    if (isOpen_) doCommit(); // opening a second editor commits whatever was pending
    state = { symbol: frame.symbol, diameter: !!frame.diameter, modifier: frame.modifier || null, onCommit, onCancel };
    setSymbol(frame.symbol);
    diaBtn.classList.toggle('active', !!frame.diameter);
    tolInput.value = frame.tolerance ?? '';
    reflectModifier();
    for (let i = 0; i < 3; i++) {
      const d = frame.datums?.[i];
      datumRows[i].letterInput.value = d?.letter || '';
      datumRows[i].modBtn.dataset.mod = d?.modifier || '';
      datumRows[i].modBtn.textContent = MOD_LABEL[d?.modifier || ''];
    }
    root.hidden = false;
    isOpen_ = true;
    const wrap = document.getElementById('canvas-wrap');
    const wrapRect = wrap.getBoundingClientRect();
    const screen = env.toScreen(worldPos);
    root.style.left = screen.x + 'px';
    root.style.top = (screen.y + 16) + 'px';
    // Clamp into the canvas viewport once we know the panel's real size.
    requestAnimationFrame(() => {
      const pr = root.getBoundingClientRect();
      let left = screen.x, top = screen.y + 16;
      if (left + pr.width > wrapRect.width - 8) left = Math.max(8, wrapRect.width - pr.width - 8);
      if (top + pr.height > wrapRect.height - 8) top = Math.max(8, screen.y - pr.height - 16);
      root.style.left = left + 'px';
      root.style.top = top + 'px';
    });
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    setTimeout(() => tolInput.focus(), 0);
  }
  function close() {
    root.hidden = true;
    isOpen_ = false;
    state = null;
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  }

  return { open, close, isOpen: () => isOpen_ };
}

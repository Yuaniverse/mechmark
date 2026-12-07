const host = window.floatingHost;
const image = document.getElementById('image');
const viewport = document.getElementById('viewport');
const opacity = document.getElementById('opacity');
const opacityValue = document.getElementById('opacity-value');
const opacityPanel = document.getElementById('opacity-panel');
const opacityToggle = document.getElementById('opacity-toggle');
let state = null;
let gesture = null;
let gestureFrame = 0;
let opacityFrame = 0;
let pendingOpacity = null;
let opacityPointerId = null;
let feedbackTimer = 0;
let desiredZoom = null;
let inFlightZoom = null;
let zoomRunning = false;

function feedback(message) {
  const el = document.getElementById('feedback');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { el.hidden = true; }, 1500);
}
function applyState(value) {
  if (!value || !Number.isFinite(value.zoom)) return;
  state = { ...state, ...value };
  const zoom = Math.round(state.zoom * 100);
  document.getElementById('zoom-value').textContent = `${zoom}%`;
  image.style.width = `${state.width * state.zoom / state.dpr}px`;
  image.style.height = `${state.height * state.zoom / state.dpr}px`;
  const percent = Math.round(state.opacity * 100);
  if (document.activeElement !== opacity) opacity.value = String(percent);
  opacityValue.textContent = `${percent}%`;
}
function togglePanel(open) {
  opacityPanel.hidden = !open;
  opacityToggle.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('panel-open', open);
  if (open) opacity.focus();
  else if (opacityPanel.contains(document.activeElement)) document.activeElement.blur();
}
async function requestZoom(value) {
  desiredZoom = Math.min(8, Math.max(0.01, value));
  if (zoomRunning) return;
  zoomRunning = true;
  try {
    while (desiredZoom !== null) {
      const next = desiredZoom;
      desiredZoom = null;
      inFlightZoom = next;
      const result = await host.zoom(next);
      if (result.ok) applyState(result); else feedback(result.error);
    }
  } catch { feedback('縮放失敗'); }
  finally { zoomRunning = false; inFlightZoom = null; }
}
function changeZoom(multiplier) {
  if (state && !gesture) void requestZoom((desiredZoom ?? inFlightZoom ?? state.zoom) * multiplier);
}
async function toggleFit() {
  if (!state) return;
  if (Math.abs(state.zoom - state.fitZoom) < 0.001 && state.fitZoom < 0.999) {
    await requestZoom(1);
  } else {
    await requestZoom(state.fitZoom);
    viewport.scrollTo(0, 0);
  }
}
async function copy() {
  try { const result = await host.copy(); feedback(result.ok ? '已複製完整圖片' : result.error); }
  catch { feedback('複製失敗'); }
}
document.getElementById('zoom-out').addEventListener('click', () => changeZoom(1 / 1.15));
document.getElementById('zoom-in').addEventListener('click', () => changeZoom(1.15));
document.getElementById('fit').addEventListener('click', () => { void toggleFit(); });
document.getElementById('copy').addEventListener('click', () => { void copy(); });
document.getElementById('close').addEventListener('click', () => { void host.close(); });
opacityToggle.addEventListener('click', () => togglePanel(opacityPanel.hidden));
opacityPanel.addEventListener('pointerleave', () => {
  if (opacityPointerId === null) togglePanel(false);
});
opacity.addEventListener('pointerdown', event => { opacityPointerId = event.pointerId; });
function endOpacityDrag(event) {
  if (event.pointerId !== opacityPointerId) return;
  opacityPointerId = null;
  const rect = opacityPanel.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) togglePanel(false);
}
document.addEventListener('pointerup', endOpacityDrag);
document.addEventListener('pointercancel', endOpacityDrag);
opacity.addEventListener('lostpointercapture', endOpacityDrag);
window.addEventListener('blur', () => { opacityPointerId = null; togglePanel(false); });
opacity.addEventListener('input', () => {
  opacityValue.textContent = `${opacity.value}%`;
  pendingOpacity = Number(opacity.value) / 100;
  if (opacityFrame) return;
  opacityFrame = requestAnimationFrame(async () => {
    opacityFrame = 0;
    const value = pendingOpacity;
    pendingOpacity = null;
    try {
      const result = await host.opacity(value);
      if (!result.ok) feedback(result.error);
    } catch { feedback('透明度調整失敗'); }
  });
});
viewport.addEventListener('wheel', event => {
  event.preventDefault();
  if (event.shiftKey) viewport.scrollTop += event.deltaY;
  else if (event.deltaY) changeZoom(event.deltaY < 0 ? 1.1 : 1 / 1.1);
}, { passive: false });
viewport.addEventListener('dblclick', () => { void toggleFit(); });
viewport.addEventListener('pointerdown', event => {
  if (event.button !== 0 || gesture) return;
  // Native scrollbars keep their normal behavior on large/long pictures.
  const rect = viewport.getBoundingClientRect();
  if (event.clientX - rect.left >= viewport.clientWidth || event.clientY - rect.top >= viewport.clientHeight) return;
  void startGesture(event, viewport, 'drag');
});
for (const handle of document.querySelectorAll('.resize-handle')) {
  handle.addEventListener('pointerdown', event => {
    if (event.button === 0 && !gesture) void startGesture(event, handle, 'resize');
  });
}
async function startGesture(event, element, kind) {
  togglePanel(false);
  document.body.classList.remove('discover');
  const active = { kind, element, pointerId: event.pointerId };
  gesture = active;
  element.setPointerCapture(event.pointerId);
  document.body.classList.add(kind === 'resize' ? 'resizing' : 'dragging');
  if (kind === 'resize') document.body.dataset.resizeCorner = element.dataset.corner;
  event.preventDefault();
  try {
    const result = await (kind === 'resize' ? host.startResize(element.dataset.corner) : host.startDrag());
    if (gesture === active && !result.ok) { endGesture(); feedback(result.error); }
  } catch { if (gesture === active) endGesture(); }
}
function moveGesture() {
  if (gesture?.kind === 'resize') host.moveResize();
  else if (gesture) host.moveDrag();
}
function endGesture(event) {
  if (!gesture || (event?.pointerId !== undefined && event.pointerId !== gesture.pointerId)) return;
  cancelAnimationFrame(gestureFrame);
  gestureFrame = 0;
  // Flush the release point even if it arrived before the next animation frame.
  if (event?.type === 'pointerup') moveGesture();
  const active = gesture;
  gesture = null;
  if (active.kind === 'resize') host.endResize(); else host.endDrag();
  document.body.classList.remove('dragging', 'resizing');
  delete document.body.dataset.resizeCorner;
  if (active.element.hasPointerCapture(active.pointerId)) active.element.releasePointerCapture(active.pointerId);
}
document.addEventListener('pointermove', event => {
  if (!gesture || event.pointerId !== gesture.pointerId || gestureFrame) return;
  gestureFrame = requestAnimationFrame(() => { gestureFrame = 0; moveGesture(); });
});
document.addEventListener('pointerup', endGesture);
document.addEventListener('pointercancel', endGesture);
document.addEventListener('lostpointercapture', endGesture);
window.addEventListener('blur', () => endGesture());
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (!opacityPanel.hidden) { togglePanel(false); opacityToggle.focus(); }
    else void host.close();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
    event.preventDefault(); void copy();
  }
});
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('#opacity-panel, #opacity-toggle') && !opacityPanel.hidden) togglePanel(false);
});
host.onState(applyState);
try {
  const initial = await host.getState();
  if (!initial.ok) throw new Error(initial.error);
  applyState(initial);
  image.alt = initial.name || '懸浮參考圖片';
  document.title = `${image.alt} — MechMark 懸浮貼圖`;
  image.src = initial.imageURL;
  await image.decode();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  document.body.classList.add('discover');
  setTimeout(() => document.body.classList.remove('discover'), 2200);
  const result = await host.ready();
  if (!result.ok) throw new Error(result.error);
} catch (error) {
  console.error('[mechmark] floating image:', error);
  void host.failed();
}

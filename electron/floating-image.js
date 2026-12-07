import { randomUUID } from 'node:crypto';
import { imageLayout, cornerLayout, RESIZE_CORNERS, clampZoom, clampOpacity } from './floating-image-geometry.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 64 * 1024 * 1024;

// Dependencies are injected so lifecycle, ownership, and capture restoration
// can also be verified without creating windows or writing the OS clipboard.
export function createFloatingImageManager({ BrowserWindow, screen, nativeImage, clipboard, preload, hardenNavigation, onChange = () => {} }) {
  const entries = new Map();
  const bySender = new Map();
  const captureHolds = new Set();
  let hidden = false;
  let disposed = false;
  const notify = () => { if (!disposed) onChange(); };
  const displayFor = win => screen.getDisplayMatching(win.getBounds());
  const owner = event => {
    const entry = bySender.get(event.sender);
    return entry && !entry.win.isDestroyed() && event.senderFrame === event.sender.mainFrame ? entry : null;
  };
  const state = entry => ({
    imageURL: `app://pins/${entry.id}`, name: entry.name,
    width: entry.width, height: entry.height, zoom: entry.layout.zoom,
    fitZoom: entry.layout.fitZoom, dpr: entry.layout.dpr, opacity: entry.opacity,
  });
  function sendState(entry) {
    if (entry.ready && !entry.win.isDestroyed()) entry.win.webContents.send('floating:state', state(entry));
  }
  function show(entry) {
    if (!disposed && entry.ready && !hidden && captureHolds.size === 0 && !entry.win.isDestroyed()) entry.win.showInactive();
  }
  function remove(entry, error) {
    if (!entries.delete(entry.id)) return;
    bySender.delete(entry.sender);
    clearTimeout(entry.timeout);
    if (entry.pending) entry.pending({ ok: false, error: error || '懸浮視窗已關閉' });
    entry.pending = null;
    entry.png = null;
    entry.drag = null;
    entry.resize = null;
    notify();
  }
  function resize(entry, zoom, display = displayFor(entry.win)) {
    const bounds = entry.win.getBounds();
    entry.layout = imageLayout(entry.width, entry.height, zoom, display, { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
    entry.win.setBounds(entry.layout.bounds);
    sendState(entry);
    return state(entry);
  }
  async function open(payload, mainWindow) {
    if (disposed) return { ok: false, error: '程式正在結束' };
    let win, entry;
    try {
      if (!(payload?.png instanceof Uint8Array) || payload.png.byteLength < 33 || payload.png.byteLength > MAX_BYTES) throw new Error('圖片資料無效或過大');
      const png = Buffer.from(payload.png);
      if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('圖片必須是 PNG');
      const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
      if (!width || !height || width > 16384 || height > 16384 || width * height > MAX_PIXELS) throw new Error('圖片過大，請先裁切再懸浮');
      const decoded = nativeImage.createFromBuffer(png);
      const size = decoded.getSize();
      if (decoded.isEmpty() || size.width !== width || size.height !== height) throw new Error('PNG 圖片無法讀取');
      const display = mainWindow && !mainWindow.isDestroyed() ? displayFor(mainWindow) : screen.getPrimaryDisplay();
      const layout = imageLayout(width, height, null, display);
      const shift = (entries.size % 5) * 24;
      layout.bounds.x = Math.min(display.workArea.x + display.workArea.width - layout.bounds.width - 12, layout.bounds.x + shift);
      layout.bounds.y = Math.min(display.workArea.y + display.workArea.height - layout.bounds.height - 12, layout.bounds.y + shift);
      win = new BrowserWindow({
        ...layout.bounds, frame: false, resizable: false, show: false,
        alwaysOnTop: true, skipTaskbar: true, hasShadow: true,
        backgroundColor: '#ffffff', title: 'MechMark 懸浮貼圖',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, preload },
      });
      hardenNavigation(win);
      const name = typeof payload.name === 'string' ? payload.name.slice(0, 200) : '懸浮圖片';
      entry = { id: randomUUID(), win, sender: win.webContents, png, width, height, name, layout, opacity: 1, ready: false, pending: null, timeout: null, drag: null, resize: null };
      entries.set(entry.id, entry);
      bySender.set(win.webContents, entry);
      win.on('closed', () => remove(entry));
      win.on('move', () => {
        if (win.isDestroyed() || entry.resize) return;
        const display = displayFor(win);
        if ((display.scaleFactor || 1) !== entry.layout.dpr) resize(entry, entry.layout.zoom, display);
      });
      const endGesture = () => { entry.drag = null; entry.resize = null; };
      win.on('blur', endGesture);
      win.on('hide', endGesture);
      win.webContents.on('render-process-gone', () => { remove(entry, '懸浮圖片顯示失敗'); if (!win.isDestroyed()) win.destroy(); });
      win.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
        if (!isMainFrame) return;
        remove(entry, '懸浮圖片載入失敗'); if (!win.isDestroyed()) win.destroy();
      });
      const ready = new Promise(resolve => {
        entry.pending = resolve;
        entry.timeout = setTimeout(() => { remove(entry, '懸浮圖片載入逾時'); if (!win.isDestroyed()) win.destroy(); }, 12000);
        entry.timeout.unref?.();
      });
      notify();
      win.loadURL('app://bundle/electron/floating-image.html').catch(() => {
        remove(entry, '懸浮圖片載入失敗'); if (!win.isDestroyed()) win.destroy();
      });
      return await ready;
    } catch (error) {
      if (entry) remove(entry, error.message);
      if (win && !win.isDestroyed()) win.destroy();
      return { ok: false, error: error.message || '懸浮貼圖失敗' };
    }
  }
  function handle(event, action, value) {
    const entry = owner(event);
    if (!entry) return { ok: false, error: '無法操作此懸浮圖片' };
    try {
      if (action === 'state') return { ok: true, ...state(entry) };
      if (action === 'ready') {
        if (!entry.ready) {
          entry.ready = true;
          clearTimeout(entry.timeout);
          show(entry);
          entry.pending?.({ ok: true, id: entry.id, hidden });
          entry.pending = null;
        }
        return { ok: true };
      }
      if (action === 'failed') { entry.win.close(); return { ok: true }; }
      if (action === 'close') { entry.win.close(); return { ok: true }; }
      if (action === 'zoom') return { ok: true, ...resize(entry, clampZoom(value)) };
      if (action === 'fit') return { ok: true, ...resize(entry, imageLayout(entry.width, entry.height, null, displayFor(entry.win)).fitZoom) };
      if (action === 'opacity') {
        entry.opacity = clampOpacity(value);
        entry.win.setOpacity(entry.opacity);
        sendState(entry);
        return { ok: true, opacity: entry.opacity };
      }
      if (action === 'copy') {
        const image = nativeImage.createFromBuffer(entry.png);
        if (image.isEmpty()) throw new Error('圖片複製失敗');
        clipboard.writeImage(image);
        return { ok: true };
      }
      if (action === 'drag-start') {
        entry.resize = null;
        entry.drag = { cursor: screen.getCursorScreenPoint(), bounds: entry.win.getBounds() };
        return { ok: true };
      }
      if (action === 'drag-move' && entry.drag) {
        const cursor = screen.getCursorScreenPoint(), initial = entry.drag;
        entry.win.setPosition(Math.round(initial.bounds.x + cursor.x - initial.cursor.x), Math.round(initial.bounds.y + cursor.y - initial.cursor.y));
        return { ok: true };
      }
      if (action === 'drag-end') { entry.drag = null; return { ok: true }; }
      if (action === 'resize-start') {
        if (!RESIZE_CORNERS.includes(value)) throw new Error('無效的縮放角落');
        entry.drag = null;
        entry.resize = { corner: value, cursor: screen.getCursorScreenPoint(), bounds: entry.win.getBounds(), display: displayFor(entry.win) };
        return { ok: true };
      }
      if (action === 'resize-move' && entry.resize) {
        const cursor = screen.getCursorScreenPoint(), initial = entry.resize;
        const delta = { x: cursor.x - initial.cursor.x, y: cursor.y - initial.cursor.y };
        // Clicking a corner alone must not change a 100% scroll viewport.
        if (!delta.x && !delta.y && !initial.moved) return { ok: true };
        initial.moved = true;
        entry.layout = cornerLayout(entry.width, entry.height, initial.bounds, initial.corner, delta, initial.display);
        entry.win.setBounds(entry.layout.bounds);
        sendState(entry);
        return { ok: true };
      }
      if (action === 'resize-end') { entry.resize = null; return { ok: true }; }
      return { ok: false, error: '不支援的懸浮操作' };
    } catch (error) { return { ok: false, error: error.message || '懸浮操作失敗' }; }
  }
  function suspendForCapture() {
    const token = Symbol('capture');
    captureHolds.add(token);
    for (const entry of entries.values()) { entry.drag = null; entry.resize = null; }
    // The capture module hides these with its compositor-settle gate, in
    // parallel with the main window. Merely marking a hold must not hide first.
    const windows = [...entries.values()].filter(e => !e.win.isDestroyed() && e.win.isVisible()).map(e => e.win);
    return { windows, release() {
      if (!captureHolds.delete(token) || disposed || captureHolds.size) return;
      for (const entry of entries.values()) show(entry);
    } };
  }
  function setHidden(value) {
    hidden = !!value;
    for (const entry of entries.values()) {
      if (entry.win.isDestroyed()) continue;
      if (hidden) entry.win.hide(); else show(entry);
    }
    notify();
  }
  function closeAll() {
    for (const entry of [...entries.values()]) if (!entry.win.isDestroyed()) entry.win.close();
  }
  function resetOpacity() {
    for (const entry of entries.values()) {
      entry.opacity = 1;
      if (!entry.win.isDestroyed()) { entry.win.setOpacity(1); sendState(entry); }
    }
  }
  const displayChanged = () => {
    for (const entry of entries.values()) if (!entry.win.isDestroyed()) {
      entry.drag = null; entry.resize = null;
      resize(entry, entry.layout.zoom);
    }
  };
  screen.on('display-removed', displayChanged);
  screen.on('display-metrics-changed', displayChanged);
  return {
    open, handle, suspendForCapture, setHidden, closeAll, resetOpacity,
    get hidden() { return hidden; }, get count() { return entries.size; },
    getImage(id) { return entries.get(id)?.png ?? null; },
    dispose() {
      disposed = true;
      screen.removeListener('display-removed', displayChanged);
      screen.removeListener('display-metrics-changed', displayChanged);
      for (const entry of [...entries.values()]) { remove(entry); if (!entry.win.isDestroyed()) entry.win.destroy(); }
      captureHolds.clear();
    },
  };
}

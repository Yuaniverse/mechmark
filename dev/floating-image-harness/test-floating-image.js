import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFloatingImageManager } from '../../electron/floating-image.js';
import { imageLayout, cornerLayout, RESIZE_CORNERS, clampOpacity, clampZoom } from '../../electron/floating-image-geometry.js';

const display = { workArea: { x: -1920, y: -120, width: 1920, height: 1080 }, scaleFactor: 2 };
let layout = imageLayout(1600, 1000, 1, display);
assert.equal(layout.imageWidth, 800, '100% uses physical pixels on a 200% monitor');
assert.equal(layout.imageHeight, 500);
assert.ok(layout.bounds.x >= -1908 && layout.bounds.x + layout.bounds.width <= -12, 'negative monitor coordinates remain inside work area');
layout = imageLayout(600, 16000, null, display);
assert.ok(layout.zoom < 1 && layout.bounds.height <= 1056, 'long images initially fit');
layout = imageLayout(600, 16000, 1, display, { x: -8000, y: 9000 });
assert.ok(layout.imageHeight > layout.bounds.height, '100% preserves a long image, with a bounded scroll viewport');
assert.ok(layout.bounds.x >= -1908 && layout.bounds.y + layout.bounds.height <= 948, 'off-screen center is clamped');
assert.equal(clampOpacity(0), 0.2);
assert.equal(clampOpacity(2), 1);
assert.throws(() => clampOpacity(NaN));
assert.throws(() => clampZoom(Infinity));

function checkCorner(value, initial, corner, monitor) {
  const east = corner.endsWith('e'), south = corner.startsWith('s');
  assert.equal(value.bounds.x + (east ? 0 : value.bounds.width), initial.x + (east ? 0 : initial.width), `${corner}: opposite x stays fixed`);
  assert.equal(value.bounds.y + (south ? 0 : value.bounds.height), initial.y + (south ? 0 : initial.height), `${corner}: opposite y stays fixed`);
  assert.ok(value.imageWidth <= value.bounds.width - 2 + 1e-8 && value.imageHeight <= value.bounds.height - 2 + 1e-8, `${corner}: entire image fits`);
  const area = monitor.workArea;
  assert.ok(value.bounds.x >= area.x + 12 && value.bounds.y >= area.y + 12);
  assert.ok(value.bounds.x + value.bounds.width <= area.x + area.width - 12 && value.bounds.y + value.bounds.height <= area.y + area.height - 12);
}
for (const dpr of [1, 1.25, 2]) {
  const monitor = { ...display, scaleFactor: dpr };
  for (const [w, h] of [[1600, 1000], [600, 16000], [16000, 600], [24, 24]]) {
    const initial = imageLayout(w, h, null, monitor).bounds;
    for (const corner of RESIZE_CORNERS) {
      const sx = corner.endsWith('e') ? 1 : -1, sy = corner.startsWith('s') ? 1 : -1;
      for (const distance of [100, 100000, -100000]) {
        const resized = cornerLayout(w, h, initial, corner, { x: sx * distance, y: sy * distance * .625 }, monitor);
        checkCorner(resized, initial, corner, monitor);
        assert.ok(Math.abs(resized.imageWidth / resized.imageHeight - w / h) < 1e-8, 'source aspect ratio is preserved');
        assert.ok(resized.bounds.width >= 260 && resized.bounds.height >= 110, 'controls remain accessible at minimum size');
      }
    }
  }
}
const scrolled = imageLayout(600, 16000, 1, display).bounds;
checkCorner(cornerLayout(600, 16000, scrolled, 'se', { x: -80, y: -100 }, display), scrolled, 'se', display);
assert.throws(() => cornerLayout(1600, 1000, scrolled, '__proto__', { x: 0, y: 0 }, display));

const windows = [];
class FakeWindow extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.webContents = new EventEmitter(); this.webContents.mainFrame = {};
    this.webContents.send = () => {}; this.visible = false; this.dead = false;
    this.opacity = 1; this.showCount = 0; windows.push(this);
  }
  getBounds() { return { ...this.bounds }; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  setPosition(x, y) { this.bounds.x = x; this.bounds.y = y; this.emit('move'); }
  setOpacity(value) { this.opacity = value; }
  isDestroyed() { return this.dead; }
  isVisible() { return this.visible; }
  loadURL() { return Promise.resolve(); }
  showInactive() { this.visible = true; this.showCount++; }
  hide() { this.visible = false; this.emit('hide'); }
  close() { this.dead = true; this.visible = false; this.emit('closed'); }
  destroy() { this.close(); }
}
const screen = new EventEmitter();
let cursor = { x: 40, y: 50 };
screen.getPrimaryDisplay = () => display;
screen.getDisplayMatching = () => display;
screen.getCursorScreenPoint = () => ({ ...cursor });
let copied = null, decodeFails = false;
const nativeImage = { createFromBuffer: png => ({
  isEmpty: () => decodeFails,
  getSize: () => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }),
  png,
}) };
const manager = createFloatingImageManager({ BrowserWindow: FakeWindow, screen, nativeImage,
  clipboard: { writeImage: image => { copied = image.png; } }, preload: 'test.cjs', hardenNavigation: () => {} });
const png = Buffer.alloc(40);
Buffer.from([137,80,78,71,13,10,26,10]).copy(png);
png.write('IHDR',12); png.writeUInt32BE(1600,16); png.writeUInt32BE(1000,20);
const payload = { png, name: 'snapshot.png' };
const eventFor = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
async function openReady() {
  const promise = manager.open(payload);
  const win = windows.at(-1);
  const event = eventFor(win);
  const state = manager.handle(event, 'state');
  assert.equal(state.ok, true);
  assert.equal(win.visible, false, 'never show before the image is decoded');
  assert.equal(manager.handle(event, 'ready').ok, true);
  assert.equal((await promise).ok, true);
  return { win, event, state };
}
try {
  const a = await openReady(), b = await openReady();
  assert.equal(manager.count, 2);
  assert.equal(a.win.options.skipTaskbar, true);
  assert.equal(a.win.options.alwaysOnTop, true);
  assert.equal(a.win.options.webPreferences.sandbox, true);
  assert.equal(a.win.options.parent, undefined, 'pins survive hiding the main window');
  const token = a.state.imageURL.split('/').at(-1);
  assert.deepEqual(manager.getImage(token), png);
  assert.equal(manager.handle({ sender: {}, senderFrame: {} }, 'opacity', .5).ok, false);
  assert.equal(manager.handle({ sender: a.event.sender, senderFrame: {} }, 'close').ok, false, 'subframes cannot operate a pin');
  manager.handle(a.event, 'opacity', .4);
  assert.equal(a.win.opacity, .4);
  assert.equal(b.win.opacity, 1, 'opacity is independent per image');
  manager.handle(a.event, 'copy');
  assert.deepEqual(copied, png, 'copy uses the original PNG, independent of opacity and zoom');
  const hold = manager.suspendForCapture();
  assert.equal(hold.windows.length, 2);
  hold.windows.forEach(win => win.hide());
  assert.equal(a.win.visible, false);
  const nested = manager.suspendForCapture();
  const c = await openReady();
  assert.equal(c.win.visible, false, 'a newly decoded pin stays hidden during capture');
  hold.release();
  assert.equal(a.win.visible, false, 'nested capture holds cannot restore early');
  nested.release();
  assert.equal(a.win.visible, true);
  assert.equal(c.win.visible, true);
  assert.equal(a.win.opacity, .4, 'capture restoration preserves opacity');
  const showCount = a.win.showCount;
  nested.release(); assert.equal(a.win.showCount, showCount, 'restoration is idempotent');
  manager.setHidden(true);
  const hiddenHold = manager.suspendForCapture();
  assert.equal(hiddenHold.windows.length, 0);
  hiddenHold.release();
  assert.equal(a.win.visible, false, 'user-hidden pins stay hidden after capture');
  manager.setHidden(false);
  const old = a.win.getBounds();
  manager.handle(a.event, 'drag-start');
  cursor = { x: 140, y: 80 };
  manager.handle(a.event, 'drag-move');
  assert.equal(a.win.bounds.x, old.x + 100);
  assert.equal(a.win.bounds.y, old.y + 30);
  manager.handle(a.event, 'drag-end');
  assert.equal(manager.handle({ sender: a.event.sender, senderFrame: {} }, 'resize-start', 'se').ok, false, 'subframes cannot resize');
  assert.equal(manager.handle(a.event, 'resize-start', 'bad').ok, false);
  manager.handle(a.event, 'fit');
  for (const corner of RESIZE_CORNERS) {
    const initial = a.win.getBounds();
    const beforeState = manager.handle(a.event, 'state');
    assert.equal(manager.handle(a.event, 'resize-start', corner).ok, true);
    manager.handle(a.event, 'resize-move');
    assert.deepEqual(a.win.getBounds(), initial, 'click without cursor movement does not resize');
    cursor = { x: cursor.x + (corner.endsWith('e') ? -30 : 30), y: cursor.y + (corner.startsWith('s') ? -20 : 20) };
    assert.equal(manager.handle(a.event, 'resize-move', { x: 100000, y: 100000 }).ok, true);
    const after = manager.handle(a.event, 'state');
    checkCorner({ bounds: a.win.getBounds(), imageWidth: after.width * after.zoom / after.dpr, imageHeight: after.height * after.zoom / after.dpr }, initial, corner, display);
    assert.ok(after.zoom < beforeState.zoom, 'resize uses trusted cursor position and updates image zoom');
    assert.equal(a.win.opacity, .4);
    assert.deepEqual(manager.getImage(token), png);
    manager.handle(a.event, 'resize-end');
    const stopped = a.win.getBounds();
    cursor.x += 50;
    manager.handle(a.event, 'resize-move');
    assert.deepEqual(a.win.getBounds(), stopped, 'release ends resize');
  }
  manager.handle(a.event, 'resize-start', 'se');
  a.win.emit('blur');
  const beforeBlurMove = a.win.getBounds(); cursor.x += 70;
  manager.handle(a.event, 'resize-move');
  assert.deepEqual(a.win.getBounds(), beforeBlurMove, 'focus loss ends resize');
  manager.handle(a.event, 'resize-start', 'se');
  const resizeHold = manager.suspendForCapture();
  cursor.x += 70;
  manager.handle(a.event, 'resize-move');
  assert.deepEqual(a.win.getBounds(), beforeBlurMove, 'capture cancels an active resize');
  resizeHold.release();
  manager.handle(a.event, 'copy'); assert.deepEqual(copied, png, 'corner scaling preserves original clipboard pixels');
  manager.resetOpacity(); assert.equal(a.win.opacity, 1);
  const closeHold = manager.suspendForCapture();
  manager.handle(a.event, 'close');
  assert.equal(manager.getImage(token), null, 'closing releases the in-memory image');
  closeHold.release(); assert.equal(a.win.visible, false, 'restoration cannot resurrect a closed pin');
  const failedPromise = manager.open(payload);
  windows.at(-1).webContents.emit('did-fail-load', {}, -1, 'failure', 'app://bundle/', true);
  assert.equal((await failedPromise).ok, false);
  assert.equal((await manager.open({ png: new Uint8Array(40) })).ok, false);
  decodeFails = true;
  assert.equal((await manager.open(payload)).ok, false, 'a valid-looking header is not enough to accept a corrupt PNG');
  decodeFails = false;
  manager.closeAll(); assert.equal(manager.count, 0);
  assert.equal(screen.listenerCount('display-removed'), 1);
  manager.dispose(); assert.equal(screen.listenerCount('display-removed'), 0);
  assert.equal((await manager.open(payload)).ok, false);
  console.log('PASS: four-corner proportional resizing/min/max/anchors, DPI/long-image geometry, independent opacity, IPC ownership, clipboard pixels, capture holds, drag, failure cleanup, disposal');
} finally { manager.dispose(); }

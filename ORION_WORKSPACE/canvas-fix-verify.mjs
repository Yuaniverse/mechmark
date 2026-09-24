import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Scene } from '../src/scene.js';
import { initRecent } from '../src/recent.js';
import { loadImageInto } from '../src/io.js';
import { encodeSceneChunk } from '../src/png-meta.js';
import { register, typeFor } from '../src/registry.js';
import rect from '../src/tools/rect.js';
import { tool as select } from '../src/tools/select.js';
import bg from '../src/tools/bgremove.js';

// Fake timers/DOM/images only. No real window, clipboard, file or history is touched.
const timers = new Map(); let timerId = 0;
globalThis.setTimeout = (fn, ms = 0) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
globalThis.clearTimeout = (id) => timers.delete(id);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
async function runTimers(ms) {
  for (const [id, t] of [...timers.entries()].filter(([, t]) => t.ms === ms)) { if (timers.delete(id)) await t.fn(); }
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
function makeCanvas() {
  const cv = { width: 4, height: 4, tag: 'canvas' };
  const ctx = new Proxy({ canvas: cv, measureText: (s) => ({ width: String(s).length * 10 }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255), width: w, height: h }) },
  { get(t, k) { return k in t ? t[k] : () => {}; } });
  cv.getContext = () => ctx;
  return cv;
}
const els = new Map();
const el = (id) => { if (!els.has(id)) els.set(id, { hidden: false, disabled: false, textContent: '', h: {}, addEventListener(e, fn) { this.h[e] = fn; } }); return els.get(id); };
globalThis.document = { createElement: makeCanvas, getElementById: el };
globalThis.ImageData = class { constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); } };
let imageSeq = 0;
globalThis.Image = class { constructor() { this.naturalWidth = 200; this.naturalHeight = 100; this.tag = 'img-' + (++imageSeq); } set src(v) { queueMicrotask(() => (globalThis.failImage ? this.onerror?.(new Error('undecodable')) : this.onload?.())); } };
URL.createObjectURL = () => 'blob:x';
register(rect);
const st = { lineWidth: 1.4, textSize: 15, color: '#E5342B' };
const box = () => ({ kind: 'rect', x: 0, y: 0, w: 100, h: 100, style: { ...st } });

function history(scene, { available = true, failFlush = false } = {}) {
  const writes = []; let n = 0;
  globalThis.window = available ? { mechmarkHost: { recent: { save: async (p) => {
    if (failFlush) return { ok: false };
    writes.push({ id: p.id, ...JSON.parse(new TextDecoder().decode(p.png)) });
    return { ok: true, entry: { id: p.id || 'e' + (++n) } };
  } } } } : {};
  const api = initRecent({ scene, loadFromBlob: async () => {}, getFilename: () => 'x.png',
    encodeScene: async ({ scene }) => ({ png: new TextEncoder().encode(JSON.stringify({ image: scene.baseImage?.tag, x: scene.objects.map((o) => o.x), count: scene.objects.length })), thumb: new Uint8Array(), orig: null }) });
  return { api, writes };
}

// Pull the real replace/adopt functions out of main.js and run them against a test scene.
const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const helperSrc = main.slice(main.indexOf('function adoptStagedScene'), main.indexOf('// Recent-capture-history manager'));
function mainHelpers(scene, recent) {
  const toasts = [];
  const ctx = { Scene, loadImageInto, scene, recent, toasts, console: { error() {} },
    app: { requestRender() {} }, toast: (m) => toasts.push(m), afterImage: () => recent.beginNew('new.png') };
  vm.runInNewContext(helperSrc + '\nthis.replace = replaceDocumentWithImage;', ctx);
  return { replace: ctx.replace, toasts };
}
const imageBlob = () => new Blob(['img'], { type: 'image/jpeg' });
const badBlob = () => new Blob([encodeSceneChunk(png, JSON.stringify({ app: 'mechmark', version: 1, image: null, objects: [null] }))], { type: 'image/png' });

const results = [];
async function check(name, fn) {
  timers.clear();
  try { results.push({ name, pass: true, evidence: await fn() }); }
  catch (e) { results.push({ name, pass: false, error: e.stack }); process.exitCode = 1; }
}

await check('1a 換圖前先存好舊標註，新圖不帶舊標註', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'old' }, 100, 100);
  const { api, writes } = history(scene); await api.beginNew('old.png');
  scene.commit(); scene.add(box()); // unsaved: still inside the 2 s autosave delay
  const { replace } = mainHelpers(scene, api);
  await replace(imageBlob(), '開啟圖片失敗');
  assert.equal(writes[1].image, 'old'); assert.equal(writes[1].count, 1);
  assert.equal(scene.objects.length, 0); assert.match(scene.baseImage.tag, /^img-/);
  assert.equal(writes.at(-1).count, 0);
  api.detach();
  return { oldEntrySavedAnnotations: writes[1].count, newImageAnnotations: scene.objects.length };
});
await check('1b 壞檔不動目前畫布', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'keep' }, 100, 100); scene.add(box());
  const { api } = history(scene); await api.beginNew('keep.png');
  const { replace, toasts } = mainHelpers(scene, api);
  globalThis.failImage = true;
  const ok = await replace(imageBlob(), '開啟圖片失敗');
  globalThis.failImage = false;
  assert.equal(ok, false); assert.equal(scene.baseImage.tag, 'keep'); assert.equal(scene.objects.length, 1);
  assert.deepEqual(toasts, ['開啟圖片失敗']);
  api.detach(); return { image: scene.baseImage.tag, objects: scene.objects.length, toasts };
});
await check('1c 存不了舊圖就取消換圖', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'keep' }, 100, 100); scene.add(box());
  const { api } = history(scene, { failFlush: true });
  scene.commit(); scene.add(box()); // pending edit that cannot be saved
  const { replace, toasts } = mainHelpers(scene, api);
  const ok = await replace(imageBlob(), '貼上圖片失敗');
  assert.equal(ok, false); assert.equal(scene.baseImage.tag, 'keep'); assert.equal(scene.objects.length, 2);
  return { image: scene.baseImage.tag, toasts };
});
await check('1d 瀏覽器版沒有歷史，換圖可以復原', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'old' }, 100, 100); scene.add(box());
  const { api } = history(scene, { available: false });
  const { replace } = mainHelpers(scene, api);
  await replace(imageBlob(), '貼上圖片失敗');
  assert.equal(scene.objects.length, 0);
  scene.undo();
  assert.equal(scene.baseImage.tag, 'old'); assert.equal(scene.objects.length, 1);
  return { afterUndo: scene.baseImage.tag, objects: scene.objects.length };
});
await check('1e 連續兩次貼上會依序完成', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'old' }, 100, 100);
  const { api } = history(scene); await api.beginNew('old.png');
  const { replace } = mainHelpers(scene, api);
  const a = imageBlob(), b = imageBlob();
  await Promise.all([replace(a, 'x'), replace(b, 'x')]);
  const last = scene.baseImage.tag;
  assert.equal(last, 'img-' + imageSeq);
  api.detach(); return { finalImage: last };
});
await check('2 長拖曳放開後，最後位置有存', async () => {
  const scene = new Scene(); const obj = scene.add(box());
  const { api, writes } = history(scene); await api.beginNew('drag.png');
  const ids = new Set([obj.id]);
  const env = { scene, typeFor, px: (n) => n, hitTest: () => ({ obj, part: 'body' }), requestRender() {},
    selection: { has: (id) => ids.has(id), list: () => [...ids], ids, set() {}, add() {}, clear() {} } };
  select.reset(); select.onPointerDown({ x: 50, y: 50 }, env, {});
  select.onPointerMove({ x: 60, y: 50 }, env, { altKey: true });
  await runTimers(2000); // autosave fires mid-drag
  select.onPointerMove({ x: 90, y: 50 }, env, { altKey: true }); select.onPointerUp({ x: 90, y: 50 }, env);
  await api.flush();
  assert.equal(writes.at(-1).x[0], 40);
  api.detach(); return { saved: writes.at(-1).x[0], live: obj.x };
});
await check('2b 方向鍵微調也會通知存檔', async () => {
  const scene = new Scene(); const obj = scene.add(box());
  const { api, writes } = history(scene); await api.beginNew('nudge.png');
  scene.commit(); obj.x = 1; await runTimers(2000); obj.x = 25; scene.notifyChanged();
  await api.flush();
  assert.equal(writes.at(-1).x[0], 25);
  api.detach(); return { saved: writes.at(-1).x[0] };
});
await check('3 去背預覽中存檔只存原圖；取消後畫面與存檔都是原圖', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'original' }, 4, 4);
  const { api, writes } = history(scene); await api.beginNew('bg.png');
  bg.api.mountPanel({ scene, app: { requestRender() {} }, toast() {} });
  scene.commit(); scene.add(box());
  el('bg-auto').h.click(); await runTimers(0);
  assert.equal(bg.api.isPreviewOpen(), true); assert.equal(scene.previewImage.tag, 'canvas');
  await api.flush();
  assert.equal(writes.at(-1).image, 'original');
  bg.api.cancelPreview();
  assert.equal(scene.previewImage, null); assert.equal(scene.baseImage.tag, 'original');
  api.detach(); return { savedDuringPreview: writes.at(-1).image, liveAfterCancel: scene.baseImage.tag };
});
await check('3b 去背套用後才存成去背圖，復原回原圖', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'original' }, 4, 4);
  const { api, writes } = history(scene); await api.beginNew('bg2.png');
  bg.api.mountPanel({ scene, app: { requestRender() {} }, toast() {} });
  el('bg-auto').h.click(); await runTimers(0);
  el('bg-apply').h.click();
  await api.flush();
  assert.equal(writes.at(-1).image, 'canvas'); assert.equal(scene.imageHasAlpha, true);
  scene.undo(); assert.equal(scene.baseImage.tag, 'original');
  api.detach(); return { savedAfterApply: writes.at(-1).image, undoTo: scene.baseImage.tag };
});
await check('3c 預覽中換成別張圖，預覽會丟掉', async () => {
  const scene = new Scene(); scene.setImage({ tag: 'original' }, 4, 4);
  bg.api.mountPanel({ scene, app: { requestRender() {} }, toast() {} });
  el('bg-auto').h.click(); await runTimers(0);
  scene.setImage({ tag: 'next' }, 4, 4);
  assert.equal(scene.previewImage, null); assert.equal(bg.api.isPreviewOpen(), false);
  return { image: scene.baseImage.tag, preview: scene.previewImage };
});
console.log(JSON.stringify(results, null, 2));

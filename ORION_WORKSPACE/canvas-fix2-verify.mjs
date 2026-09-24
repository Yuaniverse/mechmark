import assert from 'node:assert/strict';
import { Scene } from '../src/scene.js';
import { loadImageInto, renderToCanvas } from '../src/io.js';
import { encodeSceneChunk } from '../src/png-meta.js';
import { register, typeFor } from '../src/registry.js';
import rect from '../src/tools/rect.js';
import cloud from '../src/tools/revcloud.js';
import ellipse from '../src/tools/ellipse.js';
import linear from '../src/tools/linear.js';
import balloon from '../src/tools/balloon.js';
import { tool as select } from '../src/tools/select.js';

// Fake canvas/image only; no real files, windows or clipboard.
let arcs = [];
function makeCanvas() {
  const cv = { width: 4, height: 4 };
  const ctx = new Proxy({ canvas: cv, measureText: (s) => ({ width: String(s).length * 10 }), arc: (x, y, r) => arcs.push(r) },
    { get(t, k) { return k in t ? t[k] : () => {}; } });
  cv.getContext = () => ctx;
  cv.toBlob = (fn) => fn(new Blob([png], { type: 'image/png' }));
  return cv;
}
globalThis.document = { createElement: makeCanvas };
let seq = 0;
globalThis.Image = class { constructor() { this.naturalWidth = 200; this.naturalHeight = 100; this.tag = 'img-' + (++seq); } set src(v) { this.from = v.startsWith('data:') ? 'embedded' : 'flat'; queueMicrotask(() => this.onload?.()); } };
URL.createObjectURL = () => 'blob:x';
console.warn = () => {};
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
for (const m of [rect, cloud, ellipse, linear, balloon]) register(m);
const st = { lineWidth: 1.4, textSize: 15, color: '#E5342B' };

const results = [];
async function check(name, fn) {
  try { results.push({ name, pass: true, evidence: await fn() }); }
  catch (e) { results.push({ name, pass: false, error: e.stack }); process.exitCode = 1; }
}
function dimension() {
  return { kind: 'linear', style: { ...st }, a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, axis: 'horizontal', level: 30, text: '100', labelT: 140, extOver: null };
}
function dblEnv(scene, obj, id, log) {
  return { scene, typeFor, requestRender() {}, hitTest: () => ({ obj, part: 'handle', id }), beginTextInput: () => log.push('text-editor') };
}

await check('4a 雙擊數字歸位：可復原，也會通知存檔', () => {
  const scene = new Scene(); const obj = scene.add(dimension());
  let events = 0; scene.onChange(() => events++);
  select.onDoubleClick({ x: 140, y: 30 }, dblEnv(scene, obj, 'label', []));
  assert.equal(obj.labelT, null); assert.equal(scene.canUndo, true); assert.ok(events >= 2);
  assert.equal(scene.byId(obj.id), obj, 'same object stays selected');
  scene.undo(); assert.equal(scene.objects[0].labelT, 140);
  return { afterDblClick: null, afterUndo: scene.objects[0].labelT, changeEvents: events };
});
await check('4b 雙擊標尺線：照舊打開文字編輯，不多出復原紀錄', () => {
  const scene = new Scene(); const obj = scene.add(dimension()); const log = [];
  select.onDoubleClick({ x: 50, y: 30 }, dblEnv(scene, obj, 'mid', log));
  assert.deepEqual(log, ['text-editor']); assert.equal(scene.canUndo, false);
  return { opened: log, canUndo: scene.canUndo };
});
await check('4c 雙擊未調整過的延伸線：不改東西、不多出復原紀錄', () => {
  const scene = new Scene(); const obj = scene.add(dimension()); const log = [];
  select.onDoubleClick({ x: 0, y: 37 }, dblEnv(scene, obj, 'extA', log));
  assert.equal(scene.canUndo, false);
  return { canUndo: scene.canUndo, fellThroughTo: log };
});
await check('5 矩形／雲狀框／橢圓拉過對角，固定角不會跑掉', () => {
  const out = [];
  for (const [m, make, span] of [
    [rect, () => ({ kind: 'rect', style: { ...st }, x: 0, y: 0, w: 100, h: 100 }), (o) => [Math.min(o.x, o.x + o.w), Math.max(o.x, o.x + o.w)]],
    [cloud, () => ({ kind: 'revcloud', style: { ...st }, x: 0, y: 0, w: 100, h: 100, arc: 22 }), (o) => [Math.min(o.x, o.x + o.w), Math.max(o.x, o.x + o.w)]],
    [ellipse, () => ({ kind: 'ellipse', style: { ...st }, cx: 50, cy: 50, rx: 50, ry: 50 }), (o) => [o.cx - o.rx, o.cx + o.rx]],
  ]) {
    const o = make(); const drag = {};
    m.type.moveHandle(o, 'nw', { x: 120, y: 120 }, {}, drag);
    m.type.moveHandle(o, 'nw', { x: 130, y: 130 }, {}, drag);
    assert.deepEqual(span(o), [100, 130]);
    out.push({ kind: m.id, span: span(o) });
  }
  return out;
});
await check('5b 從選取工具實際拖曳矩形角落也正確', () => {
  const scene = new Scene(); const obj = scene.add({ kind: 'rect', style: { ...st }, x: 0, y: 0, w: 100, h: 100 });
  const ids = new Set([obj.id]);
  const env = { scene, typeFor, px: (n) => n, requestRender() {}, hitTest: () => ({ obj, part: 'handle', id: 'nw' }),
    selection: { has: (id) => ids.has(id), list: () => [...ids], ids, set() {}, add() {}, clear() {} } };
  select.reset(); select.onPointerDown({ x: 0, y: 0 }, env, {});
  for (const x of [60, 120, 130, 140]) select.onPointerMove({ x, y: x }, env, { altKey: true });
  select.onPointerUp({ x: 140, y: 140 }, env);
  const sp = [Math.min(obj.x, obj.x + obj.w), Math.max(obj.x, obj.x + obj.w)];
  assert.deepEqual(sp, [100, 140]);
  return { span: sp };
});
await check('6 長文字球標整顆都在匯出範圍內；短編號範圍不變', () => {
  arcs = [];
  const scene = new Scene();
  scene.add({ kind: 'balloon', style: { ...st }, center: { x: 100, y: 100 }, arrow: false, text: 'ABCDEFGHIJKLMNOPQRST' });
  const cv = renderToCanvas(scene);
  const diameter = arcs.at(-1) * 2;
  assert.ok(cv.width / 2 >= diameter, `export ${cv.width / 2} < balloon ${diameter}`);
  const short = balloon.type.bounds({ kind: 'balloon', style: { ...st }, center: { x: 0, y: 0 }, text: '1' });
  assert.equal(short.maxX, 15 * 1.25 + 0.7);
  return { exportWidth: cv.width / 2, balloonDiameter: diameter, shortRadius: short.maxX };
});
async function loadEditable(sceneJson) {
  const scene = new Scene(); scene.setImage({ tag: 'current' }, 4, 4);
  const blob = new Blob([encodeSceneChunk(png, JSON.stringify(sceneJson))], { type: 'image/png' });
  const img = await loadImageInto(scene, blob);
  return { scene, img };
}
await check('7a 壞掉的可編輯 PNG：改成只載入圖片，不塞壞資料', async () => {
  const { scene, img } = await loadEditable({ app: 'mechmark', version: 1, image: null, objects: [null] });
  assert.equal(scene.objects.length, 0); assert.equal(img.from, 'flat'); assert.equal(scene.baseImage, img);
  return { objects: scene.objects.length, loadedAs: img.from };
});
await check('7b 缺幾何資料／未知種類／尺寸錯誤都擋下', async () => {
  const bad = [
    { app: 'mechmark', version: 1, image: null, objects: [{ kind: 'rect', style: { ...st } }] },
    { app: 'mechmark', version: 1, image: null, objects: [{ kind: 'nope', style: { ...st } }] },
    { app: 'mechmark', version: 1, image: 'data:image/png;base64,x', imageSize: { w: -1, h: 5 }, objects: [] },
  ];
  const out = [];
  for (const j of bad) { const { scene, img } = await loadEditable(j); assert.equal(img.from, 'flat'); assert.equal(scene.objects.length, 0); out.push(img.from); }
  return out;
});
await check('7c 正常的可編輯 PNG 照樣還原標註', async () => {
  const { scene, img } = await loadEditable({ app: 'mechmark', version: 1, image: 'data:image/png;base64,x', imageSize: { w: 200, h: 100 },
    objects: [{ id: 'o5', kind: 'rect', style: { ...st }, x: 1, y: 2, w: 30, h: 40 }] });
  assert.equal(img.from, 'embedded'); assert.equal(scene.objects.length, 1); assert.equal(scene.objects[0].w, 30);
  return { loadedAs: img.from, objects: scene.objects.length };
});
console.log(JSON.stringify(results, null, 2));

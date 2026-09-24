'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
global.window = {};
for (const name of ['scroll-stitch.js', 'scroll-policy.js']) {
  const file = path.resolve(__dirname, '../../electron', name);
  vm.runInThisContext(fs.readFileSync(file, 'utf8'), { filename: file });
}
const { ScrollStepObserver, nextStep } = window.ScrollCapturePolicy;
const { ScrollStitcher } = window;
let passed = 0;
function test(name, run) { run(); console.log('PASS ' + name); passed++; }
function hash(n) {
  n = Math.imul(n ^ (n >>> 16), 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  return (n ^ (n >>> 16)) >>> 0;
}
function frame(y0, { width = 240, height = 240, top = 0, bottom = 0, white = false, salt = 0 } = {}) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const fixed = y < top || y >= height - bottom;
    const n = fixed && white ? 0xffffff : hash(x * 12347 + (fixed ? y - 10000 : y - top + y0) * 97531 + (fixed ? 0 : salt));
    const p = (y * width + x) * 4;
    data[p] = n & 255; data[p + 1] = (n >>> 8) & 255; data[p + 2] = (n >>> 16) & 255; data[p + 3] = 255;
  }
  return { data, width, height };
}
function settle(s, f) { s.ingest(f); return s.ingest(f); }
const idle = { state: 'stitched', pushStatus: 'idle', totalHeight: 240, atTail: true, contentChanged: false };
const append = { ...idle, pushStatus: 'appended', totalHeight: 300, contentChanged: true };

test('capture waits adapt to slow providers but remain bounded', () => {
  const { captureWaitMs } = window.ScrollCapturePolicy;
  assert.equal(captureWaitMs(20), 6000);
  assert.equal(captureWaitMs(0, true), 15000);
  assert.equal(captureWaitMs(6400), 27200);
  assert.equal(captureWaitMs(120000), 45000);
  assert.equal(captureWaitMs(NaN), 6000);
});

test('stale in-flight frames cannot settle a wheel step', () => {
  const o = new ScrollStepObserver(1000);
  o.observe(idle, 900, 1200); o.observe(idle, 999, 2500);
  o.observe(idle, undefined, 3000);
  assert.equal(o.settled(2500), null);
});
test('the height cap settles without waiting for a stopped capture loop', () => {
  const o = new ScrollStepObserver(1000);
  o.observe({ ...append, pushStatus: 'at-cap', atTail: false }, 1200, 1200);
  assert.equal(o.settled(1200).pushStatus, 'at-cap');
});
test('delayed application paint is awaited before bottom candidates', () => {
  const o = new ScrollStepObserver(0);
  o.observe(idle, 100, 100); o.observe(idle, 450, 450);
  assert.equal(o.settled(450), null);
  o.observe({ state: 'waiting' }, 700, 700);
  o.observe(append, 900, 900);
  assert.equal(o.settled(900), null);
  o.observe({ ...idle, totalHeight: 300 }, 1200, 1200);
  assert.equal(o.settled(1200).pushStatus, 'appended');
  assert.equal(o.settled(1200).moved, true);
});
test('frozen capture source cannot become stable through elapsed time', () => {
  const o = new ScrollStepObserver(0);
  o.observe(append, 100, 100); o.observe({ ...idle, totalHeight: 300 }, 200, 200);
  assert.equal(o.settled(o.observedAt), null);
});
test('multiple stages of smooth scrolling reset the quiet interval', () => {
  const o = new ScrollStepObserver(0);
  o.observe(append, 100, 100); o.observe({ state: 'waiting' }, 300, 300);
  o.observe({ ...append, totalHeight: 400 }, 500, 500);
  assert.equal(o.settled(500), null);
  o.observe({ ...idle, totalHeight: 400 }, 800, 800);
  assert.equal(o.settled(800).totalHeight, 400);
});
test('unchanged content requires fresh samples across the idle grace period', () => {
  const o = new ScrollStepObserver(0);
  o.observe(idle, 100, 100); o.observe(idle, 800, 800);
  assert.equal(o.settled(800), null);
  o.observe(idle, 1500, 1500);
  assert.equal(o.settled(1500).moved, false);
});
test('step sizing respects actual content height and recovery ceiling', () => {
  assert.equal(nextStep(null, 800), 1);
  assert.equal(nextStep(100, 250), 1);
  assert.equal(nextStep(100, 800), 4);
  assert.equal(nextStep(100, 800, 2), 2);
  assert.equal(nextStep(500, 200), 1);
});
test('fixed toolbars are separated once and every content pixel survives', () => {
  const s = new ScrollStitcher(240);
  const opts = { top: 16, bottom: 20 };
  for (const y of [0, 60, 120, 180, 240, 300]) settle(s, frame(y, opts));
  assert.deepEqual(s.fixedInsets, { top: 16, bottom: 20 });
  assert.equal(s.totalHeight, 540);
  const actual = Buffer.concat(s._chunks.map(c => Buffer.from(c.data)));
  const expected = frame(0, { height: 504 }).data;
  assert.deepEqual(actual, Buffer.from(expected));
});
test('coincident blank margins are not permanently cropped as toolbars', () => {
  const s = new ScrollStitcher(240);
  settle(s, frame(0, { top: 16, bottom: 20, white: true }));
  settle(s, frame(60, { top: 16, bottom: 20, white: true }));
  assert.deepEqual(s.fixedInsets, { top: 0, bottom: 0 });
});
test('fixed-edge detection rebuilds only the first accepted stable frame', () => {
  const s = new ScrollStitcher(240);
  const opts = { top: 16, bottom: 20 };
  s.ingest(frame(0, opts)); // rejected warm-up while scrolling
  settle(s, frame(100, opts));
  settle(s, frame(160, opts));
  assert.deepEqual(s.fixedInsets, { top: 16, bottom: 20 });
  assert.equal(s.totalHeight, 300);
  assert.deepEqual(Buffer.concat(s._chunks.map(c => Buffer.from(c.data))), Buffer.from(frame(100, { height: 264 }).data));
});
test('stationary animation does not activate fixed-edge cropping', () => {
  const s = new ScrollStitcher(240);
  settle(s, frame(0, { top: 16, bottom: 20 }));
  settle(s, frame(0, { top: 16, bottom: 20, salt: 678901 }));
  assert.deepEqual(s.fixedInsets, { top: 0, bottom: 0 });
});
test('a repeated unmatched frame preserves the unresolved gap', () => {
  const s = new ScrollStitcher(240);
  settle(s, frame(0));
  const gap = frame(1000);
  assert.equal(settle(s, gap).state, 'gap');
  assert.equal(s.ingest(gap).state, 'gap');
  assert.equal(s.totalHeight, 240);
  assert.equal(settle(s, frame(100)).state, 'stitched');
  assert.equal(s.totalHeight, 340);
});
test('backtracking remains a revisit on unchanged repeated frames', () => {
  const s = new ScrollStitcher(240);
  for (const y of [0, 80, 160, 240, 320, 400, 480]) settle(s, frame(y));
  const before = s.totalHeight;
  const back = frame(80);
  assert.equal(settle(s, back).state, 'revisit');
  assert.equal(s.ingest(back).state, 'revisit');
  assert.equal(s.ingest(back).atTail, false);
  assert.equal(s.totalHeight, before);
});
test('a settled short reverse move reports motion without new height', () => {
  const s = new ScrollStitcher(240);
  settle(s, frame(0)); settle(s, frame(100));
  const result = settle(s, frame(60));
  assert.equal(result.contentChanged, true);
  assert.equal(result.atTail, false);
  assert.equal(result.state, 'revisit');
  assert.equal(result.totalHeight, 340);
});
test('fixed chrome is included in the output height cap', () => {
  const s = new ScrollStitcher(240);
  settle(s, frame(0, { top: 16, bottom: 20 }));
  settle(s, frame(60, { top: 16, bottom: 20 }));
  // Exercise the real append boundary without allocating a 32k test page.
  const match = fs.readFileSync(path.resolve(__dirname, '../../electron/scroll-stitch.js'), 'utf8').match(/const MAX_HEIGHT = (\d+)/);
  const cap = Number(match[1]);
  s._totalHeight = cap - 36 - 10;
  const f = frame(0, { height: 20 });
  assert.equal(s._appendRows(f.data, 20, 'appended', null, s._computeRowSignatures(f.data, 20)), 'at-cap');
  assert.equal(s.totalHeight, cap);
});

function localPatch(base, sequence, { scrolling = false, wide = false } = {}) {
  const f = { ...base, data: base.data.slice() };
  const x0 = wide ? 0 : 90, x1 = wide ? f.width : 146;
  for (let y = 60; y < 170; y++) for (let x = x0; x < x1; x++) {
    const n = hash(x * 12347 + (scrolling ? y + sequence * 10 : y) * 97531 + (scrolling ? 0 : sequence * 456789));
    const p = (y * f.width + x) * 4;
    f.data[p] = n & 255; f.data[p + 1] = (n >>> 8) & 255; f.data[p + 2] = (n >>> 16) & 255;
  }
  return f;
}
test('localized advertising across trim-group boundaries can settle', () => {
  const s = new ScrollStitcher(240);
  let result;
  for (let i = 0; i < 12; i++) result = s.ingest(localPatch(frame(0), i));
  assert.equal(result.state, 'stitched');
  assert.equal(s.totalHeight, 240);
  assert.ok(s._volatility.some(v => v > 8));
  for (let i = 12; i < 24; i++) result = s.ingest(localPatch(frame(60), i));
  assert.equal(result.state, 'stitched');
  assert.equal(s.totalHeight, 300);
});
test('a scrolling nested panel is never learned as a localized advertisement', () => {
  const s = new ScrollStitcher(240);
  for (let i = 0; i < 8; i++) {
    const result = s.ingest(localPatch(frame(0), i, { scrolling: true }));
    assert.equal(result.state, 'waiting');
  }
  assert.ok(s._volatility.every(v => v === 0));
  assert.equal(s.totalHeight, 0);
});
test('blank surroundings cannot justify masking changing document content', () => {
  const s = new ScrollStitcher(240);
  const blank = frame(0); blank.data.fill(255);
  for (let i = 0; i < 8; i++) s.ingest(localPatch(blank, i));
  assert.ok(s._volatility.every(v => v === 0));
  assert.equal(s.totalHeight, 0);
});
test('full-width animation keeps waiting instead of fabricating a stable page', () => {
  const s = new ScrollStitcher(240);
  for (let i = 0; i < 8; i++) assert.equal(s.ingest(localPatch(frame(0), i, { wide: true })).state, 'waiting');
  assert.ok(s._volatility.every(v => v === 0));
  assert.equal(s.totalHeight, 0);
});
function floatingFrame(y0, { alpha = 1, top = 0, sidebar = 0 } = {}) {
  const f = frame(y0, { width: 640, height: 360, top });
  for (let y = top; y < f.height; y++) for (let x = 0; x < sidebar; x++) {
    const p = (y * f.width + x) * 4;
    f.data[p] = f.data[p + 1] = f.data[p + 2] = y % 30 < 8 ? 35 : 240;
  }
  for (let y = 300; y < 344; y++) for (let x = 508; x < 632; x++) {
    const p = (y * f.width + x) * 4;
    const foreground = y % 13 < 4 && x % 17 < 10 ? 245 : 100;
    for (let c = 0; c < 3; c++) f.data[p + c] = Math.round(f.data[p + c] * (1 - alpha) + foreground * alpha);
  }
  return f;
}
for (const alpha of [1, 0.65]) for (const step of [20, 60, 150]) {
  test(`bottom-floating button has only its final copy (alpha ${alpha}, step ${step})`, () => {
    const s = new ScrollStitcher(640);
    const last = step * 6;
    for (let y = 0; y <= last; y += step) settle(s, floatingFrame(y, { alpha, top: 32, sidebar: 8 }));
    assert.equal(s.totalHeight, 360 + last);
    const actual = Buffer.concat([
      ...(s._fixedTopPixels ? [Buffer.from(s._fixedTopPixels)] : []),
      ...s._chunks.map(c => Buffer.from(c.data)),
    ]);
    const expected = frame(0, { width: 640, height: 360 + last, top: 32 }).data;
    const final = floatingFrame(last, { alpha, top: 32, sidebar: 8 });
    const indexed = s._computeRowSignatures(actual.subarray(s.fixedInsets.top * 640 * 4), s._totalHeight);
    assert.deepEqual(s._fullSigs, indexed, 'relocalization index matches the composited pixels');
    for (let y = 0; y < 360 + last; y++) {
      for (let x = 8; x < 640; x++) {
        const p = (y * 640 + x) * 4;
        const covered = y >= last + 300 && y < last + 344 && x >= 508 && x < 632;
        const src = covered ? final.data : expected;
        const q = covered ? ((y - last) * 640 + x) * 4 : p;
        for (let c = 0; c < 4; c++) assert.equal(actual[p + c], src[q + c], `pixel ${x},${y},${c}`);
      }
    }
  });
}
test('interior matching rejects unrelated, backward and periodic content', () => {
  for (const offset of [1000, -60]) {
    const s = new ScrollStitcher(640);
    settle(s, floatingFrame(0));
    const next = floatingFrame(offset);
    const sigs = s._computeRowSignatures(next.data, next.height);
    assert.equal(s._tryInteriorForwardMatch(sigs, next.data, next.height, next.width), null);
  }
  const s = new ScrollStitcher(640);
  const periodic = y0 => {
    const f = frame(0, { width: 640, height: 360 });
    const source = f.data.slice();
    for (let y = 0; y < 360; y++) f.data.set(source.subarray(((y + y0) % 40) * 2560, ((y + y0) % 40 + 1) * 2560), y * 2560);
    return f;
  };
  settle(s, periodic(0));
  const f = periodic(20);
  assert.equal(s._tryInteriorForwardMatch(s._computeRowSignatures(f.data, 360), f.data, 360, 640), null);
});
test('interior anchors with conflicting displacements cannot authorize an append', () => {
  const s = new ScrollStitcher(640);
  settle(s, floatingFrame(0));
  const next = floatingFrame(60);
  next.data.set(floatingFrame(80).data.subarray(0, 140 * 640 * 4), 0);
  assert.equal(s._tryInteriorForwardMatch(s._computeRowSignatures(next.data, 360), next.data, 360, 640), null);
});
console.log(`All ${passed} robustness scenarios passed.`);

import assert from 'node:assert/strict';

class FakeEventTarget {
  constructor() { this.listeners = new Map(); }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type, init = {}) {
    const event = {
      type,
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
      shiftKey: false,
      preventDefault() {},
      ...init,
    };
    for (const listener of this.listeners.get(type) || []) listener(event);
    return event;
  }
}

class FakeCanvas extends FakeEventTarget {
  constructor() {
    super();
    this.clientWidth = 640;
    this.clientHeight = 480;
  }

  getContext() { return {}; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 480 }; }
  setPointerCapture() {}
}

const fakeWindow = new FakeEventTarget();
fakeWindow.devicePixelRatio = 1;
globalThis.window = fakeWindow;
globalThis.document = {
  getElementById() { return { classList: { toggle() {} } }; },
};
globalThis.ResizeObserver = class { observe() {} };
let rafId = 0;
globalThis.requestAnimationFrame = () => ++rafId;

const [{ App }, { register }, { default: linear }] = await Promise.all([
  import('../../src/app.js'),
  import('../../src/registry.js'),
  import('../../src/tools/linear.js'),
]);
register(linear);

class FakeScene {
  constructor() {
    this.objects = [];
    this._onChange = null;
  }

  onChange(listener) { this._onChange = listener; }
  commit() {}
  add(object) { this.objects.push(object); this._onChange?.(); }
  byId(id) { return this.objects.find((object) => object.id === id); }
}

const canvas = new FakeCanvas();
const scene = new FakeScene();
const ui = {
  beginTextInput(options) { options.onCommit('100'); },
};
const app = new App(canvas, scene, ui);

console.log('blur clears transient input after a lost keyup/pointerup');
app.onKeyDown({ key: 'Shift', code: 'ShiftLeft' });
app.onKeyDown({ key: ' ', code: 'Space' });
app._panning = { x: 1, y: 2, panX: 3, panY: 4 };
assert.equal(app.orthoLock, true);
assert.equal(app.env.orthoLock, false, 'Shift should temporarily invert the base ortho setting');

let renderRequests = 0;
app.requestRender = () => { renderRequests += 1; };
fakeWindow.emit('blur');
assert.equal(app.shiftDown, false, 'blur left Shift stuck');
assert.equal(app._space, false, 'blur left Space stuck');
assert.equal(app._panning, null, 'blur left panning active');
assert.equal(app.env.orthoLock, true, 'blur did not restore the base ortho setting');
assert.equal(renderRequests, 1, 'blur did not request a refreshed preview');

console.log('pointer modifiers recover stale state and preserve temporary inversion');
let orthoSeenByTool = null;
app.tool = {
  onPointerDown(_point, env) { orthoSeenByTool = env.orthoLock; },
};
app.onKeyDown({ key: 'Shift', code: 'ShiftLeft' });
canvas.emit('pointerdown', { clientX: 5, clientY: 5, shiftKey: false });
assert.equal(app.shiftDown, false, 'pointerdown did not recover a stale Shift state');
assert.equal(orthoSeenByTool, true, 'tool saw stale inverted ortho on pointerdown');

canvas.emit('pointerdown', { clientX: 6, clientY: 6, shiftKey: true });
assert.equal(app.shiftDown, true, 'pointerdown did not adopt the live Shift state');
assert.equal(orthoSeenByTool, false, 'live Shift no longer temporarily inverted ortho');

canvas.emit('pointermove', { clientX: 7, clientY: 7, shiftKey: false });
assert.equal(app.shiftDown, false, 'pointermove did not recover a stale Shift state');
assert.equal(app.env.orthoLock, true);

console.log('linear creation stays orthogonal after blur loses Shift keyup');
app.setTool('linear');
app.onKeyDown({ key: 'Shift', code: 'ShiftLeft' });
fakeWindow.emit('blur');
assert.equal(app.env.orthoLock, true);

canvas.emit('pointerdown', { clientX: 10, clientY: 10, shiftKey: false });
canvas.emit('pointerdown', { clientX: 90, clientY: 50, shiftKey: false });
canvas.emit('pointerdown', { clientX: 90, clientY: 80, shiftKey: false });

assert.equal(scene.objects.length, 1, 'linear tool did not commit an object');
assert.ok(
  scene.objects[0].axis === 'horizontal' || scene.objects[0].axis === 'vertical',
  `expected an orthogonal axis, got ${scene.objects[0].axis}`,
);
assert.equal(scene.objects[0].axis, 'horizontal', 'the diagonal points should choose their dominant axis');

console.log('PASS: transient input regression harness');

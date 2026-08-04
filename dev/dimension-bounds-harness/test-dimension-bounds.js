// Node regression harness for BUG-001 (dimension export cropping).
// Run: node dev/dimension-bounds-harness/test-dimension-bounds.js
import assert from 'node:assert/strict';
import { type as linear } from '../../src/tools/linear.js';
import radiusModule, { type as radius } from '../../src/tools/radius.js';
import { type as diameter } from '../../src/tools/diameter.js';
import { type as angle } from '../../src/tools/angle.js';
import { register } from '../../src/registry.js';
import { renderToCanvas } from '../../src/io.js';

// Deterministic stand-in for Canvas text metrics: 10 px per code point.
const env = {
  ctx: { font: '', measureText: (text) => ({ width: Array.from(String(text)).length * 10 }) },
  px: (n) => n,
};
const style = { lineWidth: 1.4, textSize: 16, dimArrowEnds: 'both' };

console.log('radius/diameter: a label dragged to x=100 remains in export bounds');
{
  const circle = {
    style, p1: { x: 20, y: 0 }, p2: { x: 0, y: 20 }, p3: { x: -20, y: 0 },
    angle: 0, labelPos: { x: 100, y: 0 },
  };
  const rb = radius.bounds({ ...circle, text: 'R20' }, env);
  const db = diameter.bounds({ ...circle, text: 'Ø40' }, env);
  // Three glyphs = 30 px, plus drawLabel's 4 px horizontal white padding.
  assert.ok(rb.maxX >= 119, `radius label cropped: maxX=${rb.maxX}`);
  assert.ok(db.maxX >= 119, `diameter label cropped: maxX=${db.maxX}`);
}

console.log('angle: 45° to 135° arc includes its y=100 cardinal extremum');
{
  const b = angle.bounds({
    style,
    p1: { x: 0, y: 0 }, p2: { x: 1, y: 1 },
    p3: { x: 0, y: 0 }, p4: { x: -1, y: 1 },
    sA: 1, sB: 1, radius: 100, text: '90°',
  }, env);
  assert.ok(b.maxY >= 100, `arc top cropped: maxY=${b.maxY}`);
}

console.log('linear: degrade-2 line and number beyond end B remain in bounds');
{
  const o = {
    style, a: { x: 0, y: 0 }, b: { x: 10, y: 0 },
    axis: 'horizontal', level: 20, text: '12345', extOver: null, labelT: null,
  };
  const b = linear.bounds(o, env);
  // The old endpoint-only bound stopped at x=10.  The rendered degrade-2
  // number/background reaches x=90.5 with these deterministic font metrics.
  assert.ok(b.maxX >= 90.5, `degrade-2 label/leader cropped: maxX=${b.maxX}`);
}

console.log('linear: a manually dragged number beyond end B remains in bounds');
{
  const b = linear.bounds({
    style, a: { x: 0, y: 0 }, b: { x: 10, y: 0 },
    axis: 'horizontal', level: 20, text: '12345', extOver: null, labelT: 100,
  }, env);
  assert.ok(b.maxX >= 129, `manual label cropped: maxX=${b.maxX}`);
}

console.log('renderToCanvas: final export canvas grows to include the displaced label');
{
  // Minimal Canvas 2D stand-in: this integration case verifies that io.js
  // passes a measurement context into type.bounds() and sizes the FINAL export
  // canvas from that result. Drawing calls are intentionally no-ops.
  function makeCanvas() {
    const canvas = { width: 0, height: 0 };
    const noop = () => {};
    const ctx = new Proxy({
      canvas, measureText: (text) => ({ width: Array.from(String(text)).length * 10 }),
      save: noop, restore: noop, setTransform: noop, clearRect: noop,
      fillRect: noop, drawImage: noop, beginPath: noop, closePath: noop,
      moveTo: noop, lineTo: noop, arc: noop, stroke: noop, fill: noop,
      translate: noop, rotate: noop, fillText: noop, setLineDash: noop,
    }, { get: (target, key) => key in target ? target[key] : noop });
    canvas.getContext = () => ctx;
    return canvas;
  }
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: (tag) => {
    assert.equal(tag, 'canvas');
    return makeCanvas();
  } };
  try {
    register(radiusModule);
    const scene = {
      baseImage: null, imageSize: null, imageHasAlpha: false,
      objects: [{
        kind: 'radius', style,
        p1: { x: 20, y: 0 }, p2: { x: 0, y: 20 }, p3: { x: -20, y: 0 },
        angle: 0, text: 'R20', labelPos: { x: 100, y: 0 },
      }],
    };
    const canvas = renderToCanvas(scene, { scale: 1, pad: 0 });
    assert.ok(canvas.width >= 140, `final export canvas still clips displaced label: width=${canvas.width}`);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
}

console.log('PASS: dimension export bounds regression harness');

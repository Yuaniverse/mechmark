// Builds a hand-made Art::GVML package (line, arrow, rect, ellipse, text,
// freeform, picture, nested group) to check PowerPoint accepts our format.
// node dev/ppt-clip/make-spike.mjs <png> <out.zip>
import { readFileSync, writeFileSync } from 'node:fs';
import { buildGvmlPackage } from '../../src/ppt-xml.js';

const [png, out] = process.argv.slice(2);
const red = { color: 'E5342B', alpha: 1 };
const ln = (w, extra = {}) => ({ color: 'E5342B', alpha: 1, width: w, dash: null, cap: 'butt', join: 'round', ...extra });
const shapes = [
  { t: 'pic', x: 0, y: 0, w: 400, h: 300, media: 0, name: 'Screenshot' },
  { t: 'group', name: 'Marks', children: [
    { t: 'line', a: { x: 20, y: 20 }, b: { x: 150, y: 80 }, ln: ln(2.5), name: 'Line' },
    { t: 'line', a: { x: 300, y: 40 }, b: { x: 200, y: 120 }, ln: ln(2.5, { tail: { type: 'triangle', w: 'med', len: 'lg' } }), name: 'Arrow' },
    { t: 'rect', x: 40, y: 150, w: 120, h: 60, rot: 0.3, fill: null, ln: ln(2.5, { join: 'miter', dash: [6, 4] }) },
    { t: 'ellipse', x: 220, y: 160, w: 120, h: 70, rot: 0, fill: { color: 'FACC15', alpha: 0.4 }, ln: ln(2) },
    { t: 'path', subpaths: [{ cmds: [{ op: 'M', pts: [{ x: 50, y: 260 }] }, { op: 'C', pts: [{ x: 80, y: 230 }, { x: 120, y: 290 }, { x: 150, y: 260 }] }], closed: false }], fill: null, ln: ln(3, { cap: 'round' }) },
    { t: 'path', subpaths: [{ cmds: [{ op: 'M', pts: [{ x: 300, y: 250 }] }, { op: 'L', pts: [{ x: 285, y: 244 }] }, { op: 'L', pts: [{ x: 285, y: 256 }] }], closed: true }], fill: red, ln: null },
    { t: 'text', x: 170, y: 100, w: 90, h: 24, rot: 0, fill: { color: 'FFFFFF', alpha: 1 }, lines: ['Ø12.5 測試'], fontPx: 15, color: 'E5342B', alpha: 1, align: 'center', lineH: 18.75 },
    { t: 'text', x: 250, y: 200, w: 80, h: 44, rot: -0.4, fill: null, lines: ['two', 'lines'], fontPx: 15, color: '000000', alpha: 1, align: 'left', lineH: 18.75, lIns: 3 },
  ] },
];
const bounds = { minX: 0, minY: 0, maxX: 400, maxY: 300 };
writeFileSync(out, buildGvmlPackage(shapes, bounds, [readFileSync(png)]));
console.log('wrote', out);

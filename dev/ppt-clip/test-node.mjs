// Node-only checks for the 複製給 PPT building blocks (no browser, no Office).
// node dev/ppt-clip/test-node.mjs
import assert from 'node:assert/strict';
import { crc32, zipStore } from '../../src/zip.js';
import { RecordingContext, parseColor, cleanShapes } from '../../src/ppt-record.js';
import { buildGvmlPackage, drawingXml, emuScale, EMU_PER_PX } from '../../src/ppt-xml.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('PASS:', name); };

ok('crc32 known value', () => assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926));
ok('zip has local headers, central dir and end record', () => {
  const z = zipStore([{ name: 'a.txt', data: 'hi' }, { name: 'b/c.xml', data: '<x/>' }]);
  const dv = new DataView(z.buffer);
  assert.equal(dv.getUint32(0, true), 0x04034b50);
  assert.equal(dv.getUint32(z.length - 22, true), 0x06054b50);
  assert.equal(dv.getUint16(z.length - 12, true), 2);
});
ok('colours', () => {
  assert.deepEqual(parseColor('#E5342B'), { color: 'E5342B', alpha: 1 });
  assert.deepEqual(parseColor('#fff'), { color: 'FFFFFF', alpha: 1 });
  assert.deepEqual(parseColor('rgba(37,99,235,0.3)'), { color: '2563EB', alpha: 0.3 });
  assert.equal(parseColor('transparent'), null);
});
ok('single straight stroke becomes a line', () => {
  const r = new RecordingContext();
  r.strokeStyle = '#ff0000'; r.lineWidth = 2;
  r.beginPath(); r.moveTo(0, 0); r.lineTo(10, 5); r.stroke();
  assert.equal(r.shapes.length, 1); assert.equal(r.shapes[0].t, 'line');
  assert.equal(r.shapes[0].ln.width, 2);
});
ok('transform is applied (translate + rotate + scale)', () => {
  const r = new RecordingContext();
  r.translate(100, 50); r.rotate(Math.PI / 2); r.scale(2, 2); r.lineWidth = 1;
  r.beginPath(); r.moveTo(0, 0); r.lineTo(10, 0); r.stroke();
  const s = r.shapes[0];
  assert.ok(Math.abs(s.b.x - 100) < 1e-9 && Math.abs(s.b.y - 70) < 1e-9);
  assert.equal(s.ln.width, 2);
});
ok('fill then stroke of one path is one shape', () => {
  const r = new RecordingContext();
  r.fillStyle = '#00ff00'; r.strokeStyle = '#ff0000';
  r.beginPath(); r.ellipse(50, 50, 20, 10, 0, 0, Math.PI * 2); r.fill(); r.stroke();
  assert.equal(r.shapes.length, 1); assert.ok(r.shapes[0].fill && r.shapes[0].ln);
  const cmds = r.shapes[0].subpaths[0].cmds;
  assert.equal(cmds.filter((c) => c.op === 'C').length, 4);
  const end = cmds.at(-1).pts[2];
  assert.ok(Math.abs(end.x - 70) < 1e-9 && Math.abs(end.y - 50) < 1e-9);
});
ok('white pad + two fillText lines become one text box', () => {
  const r = new RecordingContext({ measure: (f, t) => t.length * 8 });
  r.save(); r.translate(200, 100);
  r.fillStyle = '#ffffff'; r.fillRect(-30, -20, 60, 40);
  r.fillStyle = '#E5342B'; r.textAlign = 'center'; r.textBaseline = 'middle'; r.font = '16px sans-serif';
  r.fillText('A1', 0, -10); r.fillText('B2', 0, 10); r.restore();
  const s = cleanShapes(r.shapes);
  assert.equal(s.length, 1); assert.equal(s[0].t, 'text');
  assert.deepEqual(s[0].lines, ['A1', 'B2']);
  assert.equal(s[0].fill.color, 'FFFFFF'); assert.equal(s[0].lineH, 20);
  assert.ok(Math.abs(s[0].x - 170) < 1e-9 && Math.abs(s[0].w - 60) < 1e-9);
});
ok('stroke then fill stays two shapes (fill on top, as on canvas)', () => {
  const r = new RecordingContext();
  r.beginPath(); r.rect(0, 0, 10, 10); r.stroke(); r.fill();
  assert.equal(r.shapes.length, 2); assert.ok(r.shapes[0].ln && !r.shapes[0].fill); assert.ok(r.shapes[1].fill && !r.shapes[1].ln);
});
ok('drawing after closePath continues from the subpath start', () => {
  const r = new RecordingContext();
  r.beginPath(); r.moveTo(5, 5); r.lineTo(20, 5); r.lineTo(20, 20); r.closePath(); r.lineTo(40, 40); r.stroke();
  const sp = r.shapes[0].subpaths;
  assert.equal(sp.length, 2); assert.deepEqual(sp[1].cmds[0].pts[0], { x: 5, y: 5 });
});
ok('non-finite arguments are ignored like on canvas', () => {
  const r = new RecordingContext();
  r.translate(NaN, 3);
  r.beginPath(); r.moveTo(0, 0); r.lineTo(NaN, 4); r.lineTo(10, 0); r.stroke();
  r.fillRect(0, 0, Infinity, 3); r.fillText('x', NaN, 1);
  assert.equal(r.shapes.length, 1); assert.equal(r.shapes[0].t, 'line');
  assert.deepEqual(r.shapes[0].b, { x: 10, y: 0 });
});
ok('fillRect fallback keeps the current path', () => {
  const r = new RecordingContext();
  r.transform(1, 0, 0.5, 1, 0, 0); // skew → no box, drawn as a path
  r.beginPath(); r.moveTo(0, 0); r.lineTo(10, 0);
  r.fillRect(0, 0, 5, 5);
  r.stroke();
  assert.equal(r.shapes.length, 2); assert.equal(r.shapes[1].t, 'line');
});
const { arrowEnd } = await import('../../src/ppt-export.js');
ok('PowerPoint arrow end sizes follow MechMark head size', () => {
  assert.deepEqual(arrowEnd(2.5, false), { type: 'triangle', w: 'lg', len: 'lg' });
  assert.deepEqual(arrowEnd(20, false), { type: 'triangle', w: 'sm', len: 'med' });
  assert.equal(arrowEnd(2.5, true).type, 'oval');
});
ok('drawing XML: no NaN, text escaped, EMU scale', () => {
  const xml = drawingXml([{ t: 'text', x: 0, y: 0, w: 50, h: 20, rot: 0, fill: null, lines: ['a<b & "c"'], fontPx: 15, color: '000000', alpha: 1, align: 'center', lineH: 18.75 }],
    { minX: 0, minY: 0, maxX: 100, maxY: 50 });
  assert.ok(!xml.includes('NaN'));
  assert.ok(xml.includes('a&lt;b &amp; &quot;c&quot;'));
  assert.ok(xml.includes('sz="1125"')); // 15 px at 96 dpi = 11.25 pt
  assert.equal(emuScale(100, 50), EMU_PER_PX);
  assert.ok(emuScale(4000, 1000) < EMU_PER_PX);
});
ok('package lists the picture only when there is one', () => {
  const pkg = new TextDecoder('latin1').decode(buildGvmlPackage([], { minX: 0, minY: 0, maxX: 10, maxY: 10 }));
  assert.ok(!pkg.includes('image/png'));
});
console.log(`\n${n} checks passed`);

# -*- coding: utf-8 -*-
"""Copy-for-PowerPoint end-to-end check.

1. Builds a scene with one object of every annotation kind (headless Chrome,
   needs `npm run dev` on localhost:5174).
2. Calls sceneToGvml() and checks the package: valid zip, well-formed XML,
   no NaN/Infinity, every object produced at least one shape.
3. Puts the package on the real Windows clipboard and pastes it into a hidden
   PowerPoint slide (paste-check.ps1) — PowerPoint must accept it.
4. Writes out/mechmark.png (MechMark's own export) and out/powerpoint.png
   (the pasted slide rendered by PowerPoint) for a side-by-side look.

Uses the real clipboard in step 3 (overwrites it). Needs PowerPoint installed.
Run:  python dev/ppt-clip/test-ppt-export.py
"""
import base64, io, os, subprocess, sys, zipfile
import xml.etree.ElementTree as ET
from playwright.sync_api import sync_playwright

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'out')
os.makedirs(OUT, exist_ok=True)

SETUP = r"""
async () => {
  const { scene, style } = window.mechmark;
  const cv = document.createElement('canvas'); cv.width = 480; cv.height = 260;
  const c = cv.getContext('2d'); c.fillStyle = '#eef2f7'; c.fillRect(0, 0, 480, 260);
  c.strokeStyle = '#c5cdd8'; for (let x = 0; x <= 480; x += 40) { c.beginPath(); c.moveTo(x + .5, 0); c.lineTo(x + .5, 260); c.stroke(); }
  for (let y = 0; y <= 260; y += 40) { c.beginPath(); c.moveTo(0, y + .5); c.lineTo(480, y + .5); c.stroke(); }
  scene.reset(); scene.setImage(cv, 480, 260, false);
  const S = (d) => style.snapshot(d), P = (x, y) => ({ x, y });
  const hl = { ...S(false), color: '#FACC15', lineWidth: 14 };
  const objs = [
    { kind: 'highlighter', style: hl, points: [P(20, 235), P(80, 238), P(140, 232)] },
    { kind: 'line', style: S(false), a: P(20, 30), b: P(120, 60) },
    { kind: 'arrow', style: S(false), a: P(30, 40), b: P(90, 150) },
    { kind: 'arrow', style: { ...S(false), arrowEnds: 'both', lineStyle: 'dashed' }, a: P(400, 20), b: P(460, 90) },
    { kind: 'arrow', style: { ...S(false), arrowHead: 'dot' }, a: P(400, 120), b: P(460, 160) },
    { kind: 'rect', style: S(false), x: 50, y: 40, w: 80, h: 30 },
    { kind: 'rect', style: { ...S(false), fillColor: '#2563EB', fillAlpha: 0.3 }, x: 300, y: 150, w: -60, h: -40, angle: 0.35 },
    { kind: 'revcloud', style: S(false), x: 200, y: 20, w: 90, h: 50, arc: 22 },
    { kind: 'ellipse', style: S(false), cx: 250, cy: 100, rx: 40, ry: 15 },
    { kind: 'pen', style: S(false), points: [P(10, 10), P(30, 15), P(50, 40)] },
    { kind: 'text', style: S(false), x: 150, y: 120, text: 'NOTE\n兩行文字', angle: 0 },
    { kind: 'text', style: S(false), x: 360, y: 200, text: 'tilted', angle: -0.3 },
    { kind: 'linear', style: S(true), a: P(40, 100), b: P(160, 110), axis: 'horizontal', level: 170, text: '120', extOver: null, labelT: 30, arrowEnd: 'b' },
    { kind: 'linear', style: S(true), a: P(200, 50), b: P(210, 150), axis: 'vertical', level: 260, text: '100', extOver: null, labelT: null, arrowEnd: 'b' },
    { kind: 'linear', style: S(true), a: P(220, 60), b: P(320, 120), axis: 'aligned', level: 0, alignedAngle: Math.atan2(60, 100), text: '117', extOver: null, labelT: null, arrowEnd: 'b' },
    { kind: 'angle', style: S(true), p1: P(100, 100), p2: P(200, 100), p3: P(100, 100), p4: P(180, 40), sA: 1, sB: 1, radius: 40, text: '37°' },
    { kind: 'radius', style: S(true), p1: P(300, 60), p2: P(340, 100), p3: P(300, 140), angle: 0.3, text: 'R40' },
    { kind: 'diameter', style: S(true), p1: P(300, 60), p2: P(340, 100), p3: P(300, 140), angle: -0.5, text: 'Ø80', labelPos: P(370, 30) },
    { kind: 'leader', style: S(false), tip: P(80, 80), elbow: P(120, 40), shoulderEnd: P(170, 40), text: 'SEE A' },
    { kind: 'balloon', numberingMode: 'number', style: S(false), center: P(330, 40), target: P(280, 90), arrow: true, text: '1' },
    { kind: 'datum', style: S(true), anchor: P(150, 180), box: P(150, 140), letter: 'A' },
    { kind: 'fcf', style: S(true), leader: true, tip: P(60, 150), elbow: P(90, 120), shoulderEnd: P(110, 120),
      frame: { symbol: 'position', diameter: true, tolerance: '0.1', modifier: null, datums: [{ letter: 'A' }] } },
    { kind: 'fcf', style: S(true), leader: false, tip: P(260, 170), elbow: P(250, 180), shoulderEnd: P(270, 180),
      frame: { symbol: 'flatness', diameter: false, tolerance: '0.05', modifier: null, datums: [] } },
  ];
  for (const o of objs) scene.add(o);
  return objs.length;
}
"""

EXPORT = r"""
async () => {
  const { scene } = window.mechmark;
  const { sceneToGvml, sceneShapes } = await import('/src/ppt-export.js');
  const { renderToCanvas } = await import('/src/io.js');
  const before = JSON.stringify(scene.objects);
  const r = await sceneToGvml(scene);
  const perObj = scene.objects.map((o) => ({ kind: o.kind, n: sceneShapes({ objects: [o] }).length }));
  let bin = ''; for (let i = 0; i < r.bytes.length; i += 0x8000) bin += String.fromCharCode(...r.bytes.subarray(i, i + 0x8000));
  return { zip: btoa(bin), perObj, shapeCount: r.shapeCount, png: renderToCanvas(scene).toDataURL('image/png'),
           unchanged: before === JSON.stringify(scene.objects) };
}
"""

checks = []
def ok(value, name):
    if not value:
        print('FAIL:', name); sys.exit(1)
    checks.append(name); print('PASS:', name)

with sync_playwright() as p:
    b = p.chromium.launch(channel='chrome', headless=True)
    page = b.new_page()
    page.goto('http://localhost:5174/')
    page.wait_for_function('() => window.mechmark && window.mechmark.scene')
    page.wait_for_timeout(500)
    n = page.evaluate(SETUP)
    page.wait_for_timeout(300)
    res = page.evaluate(EXPORT)
    b.close()

ok(res['unchanged'], 'export does not change the scene')
missing = [o['kind'] for o in res['perObj'] if o['n'] < 1]
ok(not missing, f'every object gives a shape (missing: {missing})')
ok(res['shapeCount'] == n, f'shape entries == objects ({res["shapeCount"]}/{n})')

zpath = os.path.join(OUT, 'gvml.zip')
with open(zpath, 'wb') as f: f.write(base64.b64decode(res['zip']))
with open(os.path.join(OUT, 'mechmark.png'), 'wb') as f: f.write(base64.b64decode(res['png'].split(',')[1]))
with zipfile.ZipFile(zpath) as z:
    ok(z.testzip() is None, 'zip CRCs valid')
    names = z.namelist()
    ok('clipboard/drawings/drawing1.xml' in names and 'clipboard/media/image1.png' in names, 'package parts present')
    xml = z.read('clipboard/drawings/drawing1.xml').decode('utf-8')
    for part in names:
        if part.endswith(('.xml', '.rels')): ET.fromstring(z.read(part))
    ok(True, 'all XML parts well-formed')
    ok('NaN' not in xml and 'Infinity' not in xml, 'no NaN / Infinity in drawing XML')

pptx = os.path.join(OUT, 'pasted.pptx')
r = subprocess.run(['powershell', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', os.path.join(HERE, 'paste-check.ps1'),
                    '-GvmlZip', zpath, '-SavePptx', pptx], capture_output=True, text=True, encoding='utf-8', errors='replace')
print(r.stdout)
ok(r.returncode == 0 and 'pasted top-level shapes: 1' in r.stdout, 'PowerPoint pastes it as one group')
r = subprocess.run(['powershell', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', os.path.join(HERE, 'export-slide.ps1'),
                    '-Pptx', pptx, '-Png', os.path.join(OUT, 'powerpoint.png'), '-Width', '1600'], capture_output=True, text=True)
ok(r.returncode == 0, 'PowerPoint rendered the slide')
print(f'\n{len(checks)} checks passed. Compare out/mechmark.png with out/powerpoint.png.')

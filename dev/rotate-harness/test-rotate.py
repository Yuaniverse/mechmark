"""Image-rotation (向左轉/向右轉 90°) checks.

Run with `npm run dev` on localhost:5174:  python dev/rotate-harness/test-rotate.py
Uses an isolated headless Chrome; never touches the real clipboard.
"""
from playwright.sync_api import sync_playwright

checks = []

def ok(value, name):
    assert value, name
    checks.append(name)
    print('PASS:', name)

# Builds a 400x200 image with one red pixel at (10, 20) plus one object of
# every kind, then exposes helpers on window.__rot.
SETUP = r"""
async () => {
  const { app, scene, style } = window.mechmark;
  const { typeFor } = await import('/src/registry.js');
  const { resolveLinearEnds } = await import('/src/tools/linear.js');
  const { quarterTurnMap } = await import('/src/rotate.js');
  const cv = document.createElement('canvas'); cv.width = 400; cv.height = 200;
  const c = cv.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, 400, 200);
  c.fillStyle = '#f00'; c.fillRect(10, 20, 1, 1);
  scene.reset(); scene.setImage(cv, 400, 200, false);
  const S = (d) => style.snapshot(d), P = (x, y) => ({ x, y });
  const objs = [
    { kind: 'line', style: S(false), a: P(20, 30), b: P(120, 60) },
    { kind: 'arrow', style: S(false), a: P(30, 40), b: P(90, 150) },
    { kind: 'rect', style: S(false), x: 50, y: 40, w: 80, h: 30 },
    { kind: 'rect', style: S(false), x: 300, y: 150, w: -60, h: -40 },
    { kind: 'revcloud', style: S(false), x: 200, y: 20, w: 90, h: 50, arc: 22 },
    { kind: 'ellipse', style: S(false), cx: 250, cy: 100, rx: 40, ry: 15 },
    { kind: 'pen', style: S(false), points: [P(10, 10), P(30, 15), P(50, 40)] },
    { kind: 'text', style: S(false), x: 150, y: 120, text: 'NOTE', angle: 0 },
    { kind: 'linear', style: S(true), a: P(40, 100), b: P(160, 110), axis: 'horizontal', level: 170, text: '120', extOver: null, labelT: 30, arrowEnd: 'b' },
    { kind: 'linear', style: S(true), a: P(200, 50), b: P(210, 150), axis: 'vertical', level: 260, text: '100', extOver: null, labelT: null, arrowEnd: 'b' },
    { kind: 'linear', style: S(true), a: P(220, 60), b: P(320, 120), axis: 'aligned', level: 0, alignedAngle: Math.atan2(60, 100), text: '117', extOver: null, labelT: null, arrowEnd: 'b' },
    { kind: 'linear', style: S(true), a: P(60, 60), b: P(140, 90), axis: 'aligned', level: 25, text: 'old', extOver: null, labelT: null, arrowEnd: 'b' },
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
  app.requestRender();
  const measureEnv = { ctx: document.createElement('canvas').getContext('2d'), px: (n) => n, zoom: 1 };
  const centre = (o) => { const b = typeFor(o.kind).bounds(o, measureEnv); return P((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2); };
  const pixel = (x, y) => {
    const img = scene.baseImage, k = document.createElement('canvas');
    k.width = scene.imageSize.w; k.height = scene.imageSize.h;
    const kc = k.getContext('2d'); kc.drawImage(img, 0, 0);
    return [...kc.getImageData(x, y, 1, 1).data];
  };
  window.__rot = { typeFor, resolveLinearEnds, quarterTurnMap, centre, pixel };
  return objs.length;
}
"""

SNAP = r"""
() => {
  const { scene } = window.mechmark, { resolveLinearEnds, centre } = window.__rot;
  return {
    size: scene.imageSize,
    objs: JSON.parse(JSON.stringify(scene.objects.map((o) => { const { _labelPos, _frameBox, ...rest } = o; return rest; }))),
    centres: scene.objects.map((o) => centre(o)),
    linearEnds: scene.objects.map((o) => o.kind === 'linear' ? resolveLinearEnds(o) : null),
    rectCorners: scene.objects.map((o) => (o.kind === 'rect' || o.kind === 'revcloud')
      ? [{ x: o.x, y: o.y }, { x: o.x + o.w, y: o.y }, { x: o.x + o.w, y: o.y + o.h }, { x: o.x, y: o.y + o.h }] : null),
    undo: scene._undo.length,
  };
}
"""

def close(a, b, tol=1e-6):
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(close(a[k], b[k], tol) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(close(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) <= tol
    return a == b

def R(dir, w, h, p):
    return {'x': h - p['y'], 'y': p['x']} if dir > 0 else {'x': p['y'], 'y': w - p['x']}

def angle_norm(o):
    """Compare angles modulo 2π."""
    import math
    o = dict(o)
    for k in ('angle', 'alignedAngle'):
        if isinstance(o.get(k), (int, float)):
            o[k] = round(math.atan2(math.sin(o[k]), math.cos(o[k])), 9)
    return o

def check_turn(before, after, dir, label):
    w, h = before['size']['w'], before['size']['h']
    ok(after['size'] == {'w': h, 'h': w}, f'{label}: image size swaps to {h}x{w}')
    # Every object's visual centre follows the image (text stays upright, so
    # labelled objects are allowed a few px of slack from label width/height swap).
    bad = []
    for i, (cb, ca) in enumerate(zip(before['centres'], after['centres'])):
        exp = R(dir, w, h, cb)
        kind = before['objs'][i]['kind']
        if kind in ('leader', 'fcf') and before['objs'][i].get('leader', True):
            # The text box is rebuilt upright beside the turned elbow, so its
            # centre legitimately moves; the arrow tip and bend must be exact.
            ob, oa = before['objs'][i], after['objs'][i]
            if not (close(R(dir, w, h, ob['tip']), oa['tip']) and close(R(dir, w, h, ob['elbow']), oa['elbow'])):
                bad.append((kind, 'tip/elbow'))
            continue
        tol = 1e-6 if kind in ('line', 'arrow', 'rect', 'revcloud', 'ellipse', 'pen', 'text') else 40
        if abs(exp['x'] - ca['x']) > tol or abs(exp['y'] - ca['y']) > tol:
            bad.append((kind, exp, ca))
    ok(not bad, f'{label}: every annotation moves with the image {bad}')
    # Dimension lines: both end points of the drawn line land exactly on the turned spot.
    for i, eb in enumerate(before['linearEnds']):
        if not eb:
            continue
        ea = after['linearEnds'][i]
        ok(close(R(dir, w, h, eb['A']), ea['A']) and close(R(dir, w, h, eb['B']), ea['B']),
           f"{label}: linear #{i} ({before['objs'][i]['axis']}) dimension line turns exactly")
    # Rect / revcloud: same 4 corners in the same order (winding kept).
    for i, cb in enumerate(before['rectCorners']):
        if not cb:
            continue
        ca = after['rectCorners'][i]
        turned = [R(dir, w, h, p) for p in cb]
        ok(any(close(turned[k:] + turned[:k], ca) for k in range(4)),
           f"{label}: {before['objs'][i]['kind']} #{i} corners + winding preserved")
    # Leader shoulder stays horizontal.
    for o in after['objs']:
        if o['kind'] == 'leader':
            ok(abs(o['elbow']['y'] - o['shoulderEnd']['y']) < 1e-9, f'{label}: leader shoulder stays horizontal')
        if o['kind'] == 'text':
            ok(o['angle'] == 0, f'{label}: text stays upright')

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    page.route('**/favicon.ico', lambda route: route.fulfill(status=204))
    page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async () => {}, write: async () => {} }
    }); localStorage.setItem('mechmark.helpSeen', '1');""")
    page.goto('http://localhost:5174')
    page.wait_for_load_state('networkidle')
    page.wait_for_function('!!window.mechmark')

    panel = page.locator('#grp-rotate')
    # --- UI placement ---
    ok(panel.is_hidden(), 'rotate panel hidden outside the crop tool')
    page.evaluate("() => window.mechmark.app.setTool('crop')")
    ok(panel.is_visible(), 'rotate panel shows on the crop tool')
    ok(page.locator('#rot-left').is_disabled() and page.locator('#rot-right').is_disabled(),
       'rotate buttons disabled with no image')
    ok(page.locator('#rot-left').inner_text().strip() == '向左轉 90°'
       and page.locator('#rot-right').inner_text().strip() == '向右轉 90°', 'buttons carry text labels')
    ok(page.locator('.sb-right #rot-left, .sb-right #rot-right').count() == 0,
       'rotate buttons are not in the top bar next to undo/redo')
    ok(page.locator('.stylebar .sb-scroll #grp-rotate').count() == 1, 'rotate buttons live in the left style bar')
    ok(page.locator('#crop-panel').count() == 0, 'no floating rotate panel any more')

    n = page.evaluate(SETUP)
    ok(n == 20, 'scene built with every annotation kind')
    ok(page.locator('#rot-right').is_enabled(), 'rotate buttons enabled once an image is loaded')
    ok(page.evaluate('() => window.__rot.pixel(10, 20)')[:3] == [255, 0, 0], 'marker pixel at (10,20) before')

    s0 = page.evaluate(SNAP)
    page.locator('#rot-right').click()
    s1 = page.evaluate(SNAP)
    check_turn(s0, s1, 1, 'right')
    ok(page.evaluate('() => window.__rot.pixel(179, 10)')[:3] == [255, 0, 0], 'right: marker pixel lands at (179,10)')
    ok(s1['undo'] == s0['undo'] + 1, 'right: exactly one undo step')
    ok('已向右旋轉 90°' in page.locator('#toast').inner_text(), 'right: toast names the action and Ctrl+Z')
    ok(page.evaluate("() => window.mechmark.app.activeToolId") == 'crop', 'stays on the crop tool after turning')

    page.locator('#rot-left').click()
    s2 = page.evaluate(SNAP)
    check_turn(s1, s2, -1, 'left')
    for i, (a, b) in enumerate(zip(s2['objs'], s0['objs'])):
        if i != 11 and not close(angle_norm(a), angle_norm(b), 1e-6):
            print('DIFF', i, a, b)
    ok(close([angle_norm(o) for o in s2['objs'][:11]], [angle_norm(o) for o in s0['objs'][:11]], 1e-6)
       and close([angle_norm(o) for o in s2['objs'][12:]], [angle_norm(o) for o in s0['objs'][12:]], 1e-6),
       'right then left restores every object exactly (legacy aligned dimension is upgraded, checked below)')
    ok(close(s2['linearEnds'], s0['linearEnds'], 1e-6), 'right then left: every dimension line back in place')

    for _ in range(4):
        page.locator('#rot-left').click()
    s3 = page.evaluate(SNAP)
    ok(close(s3['centres'], s0['centres'], 1e-6) and close(s3['linearEnds'], s0['linearEnds'], 1e-6),
       'four left turns return to the start')
    ok(page.evaluate('() => window.__rot.pixel(10, 20)')[:3] == [255, 0, 0], 'four left turns: marker pixel back at (10,20)')

    # Undo: one Ctrl+Z per turn, back to the very first state.
    for _ in range(6):
        page.evaluate('() => window.mechmark.scene.undo()')
    s4 = page.evaluate(SNAP)
    ok(close(s4['objs'], s0['objs']) and s4['size'] == s0['size'], 'six undos restore the original image + objects')

    page.evaluate("() => window.mechmark.app.setTool('select')")
    ok(panel.is_hidden(), 'rotate panel hides again when leaving the crop tool')
    page.evaluate("() => window.mechmark.app.setTool('breakline')")
    ok(panel.is_hidden(), 'rotate panel not shown on the break-line sibling tool')

    ok(not errors, f'no page errors {errors}')
    browser.close()

print(f'\n{len(checks)} checks passed')

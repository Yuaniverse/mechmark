"""Custom-angle rotation (裁切 → 角度) checks.

Run with `npm run dev` on localhost:5174:  python dev/rotate-harness/test-free-rotate.py [screenshot-dir]
Uses an isolated headless Chrome; never touches the real clipboard.
"""
import math
import pathlib
import re
import sys
from playwright.sync_api import sync_playwright

SHOTS = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
checks = []

def ok(value, name):
    assert value, name
    checks.append(name)
    print('PASS:', name)

# Same 20-object scene as test-rotate.py.
SETUP = re.search(r'SETUP = r"""(.*?)"""',
                  (pathlib.Path(__file__).parent / 'test-rotate.py').read_text(encoding='utf-8'), re.S).group(1)

SNAP = r"""
() => {
  const { scene } = window.mechmark, { resolveLinearEnds } = window.__rot;
  return {
    size: scene.imageSize,
    objs: JSON.parse(JSON.stringify(scene.objects.map((o) => { const { _labelPos, _frameBox, ...rest } = o; return rest; }))),
    ends: scene.objects.map((o) => o.kind === 'linear' ? resolveLinearEnds(o) : null),
    undo: scene._undo.length,
    corners: scene.objects.map((o) => ['rect', 'revcloud', 'ellipse'].includes(o.kind)
      ? window.__rot.typeFor(o.kind).handles(o).map((h) => ({ x: h.x, y: h.y })) : null),
  };
}
"""

def near(a, b, tol=1e-6):
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(near(a[k], b[k], tol) for k in a)
    if isinstance(a, list):
        return isinstance(b, list) and len(a) == len(b) and all(near(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) <= tol
    return a == b

def turn(deg, before, after):
    t = math.radians(deg)
    c, s = math.cos(t), math.sin(t)
    w, h, W, H = before['size']['w'], before['size']['h'], after['size']['w'], after['size']['h']
    return lambda p: {'x': W / 2 + (p['x'] - w / 2) * c - (p['y'] - h / 2) * s,
                      'y': H / 2 + (p['x'] - w / 2) * s + (p['y'] - h / 2) * c}

def check_free(deg, b, a, label):
    R = turn(deg, b, a)
    t = math.radians(deg)
    w, h = b['size']['w'], b['size']['h']
    ew = math.ceil(abs(w * math.cos(t)) + abs(h * math.sin(t)) - 1e-6)
    eh = math.ceil(abs(w * math.sin(t)) + abs(h * math.cos(t)) - 1e-6)
    ok(a['size'] == {'w': ew, 'h': eh}, f'{label}: canvas grows to {ew}x{eh}, nothing cut off')
    for i, (ob, oa) in enumerate(zip(b['objs'], a['objs'])):
        for k in ('a', 'b', 'p1', 'p2', 'p3', 'p4', 'tip', 'elbow', 'center', 'target', 'anchor', 'box', 'labelPos'):
            if isinstance(ob.get(k), dict) and 'x' in ob[k] and not (ob['kind'] == 'fcf' and not ob['leader']):
                assert near(R(ob[k]), oa[k]), (label, i, ob['kind'], k, R(ob[k]), oa[k])
        if ob['kind'] == 'pen':
            assert near([R(p) for p in ob['points']], oa['points']), (label, 'pen')
        if ob['kind'] == 'linear':
            assert near(R(b['ends'][i]['A']), a['ends'][i]['A']) and near(R(b['ends'][i]['B']), a['ends'][i]['B']), (label, 'linear', i)
        if b['corners'][i]:
            assert near([R(p) for p in b['corners'][i]], a['corners'][i]), (label, ob['kind'], R(b['corners'][i][0]), a['corners'][i][0])
        if ob['kind'] in ('radius', 'diameter'):
            d = oa['angle'] - ob['angle'] - t
            assert abs(math.atan2(math.sin(d), math.cos(d))) < 1e-9, (label, ob['kind'])
        if ob['kind'] == 'leader':
            assert abs(oa['elbow']['y'] - oa['shoulderEnd']['y']) < 1e-9
        if ob['kind'] == 'text':
            assert oa['angle'] == 0
    ok(True, f'{label}: all 20 annotations sit on the turned spot')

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

    rng, num = page.locator('#rot-range'), page.locator('#rot-num')
    snap = lambda: page.evaluate(SNAP)
    def click_num():
        num.click(); page.wait_for_timeout(30)  # the click selects the old value
    preview_open = lambda: page.evaluate('() => !!window.mechmark.app.docPreview')
    shot = lambda n: SHOTS and page.screenshot(path=str(SHOTS / f'{n}.png'))
    tool = lambda: page.evaluate('() => window.mechmark.app.activeToolId')

    ok(rng.is_hidden() and num.is_hidden(), 'angle controls hidden outside the crop tool')
    page.evaluate("() => window.mechmark.app.setTool('crop')")
    ok(rng.is_visible() and num.is_visible(), 'angle controls show on the crop tool')
    ok(rng.is_disabled() and num.is_disabled(), 'angle controls disabled with no image')
    ok(page.evaluate(SETUP) == 20, 'scene built')
    page.evaluate("() => { const { app } = window.mechmark; app.view = { zoom: 1, panX: 300, panY: 200 }; }")
    ok(rng.is_enabled() and num.is_enabled(), 'angle controls enabled once an image is loaded')
    s0 = snap()
    img0 = page.evaluate('() => { window.__img0 = window.mechmark.scene.baseImage; return true; }')

    # --- typing: preview first, Enter makes it real ---
    click_num()
    page.keyboard.type('12.5')
    ok(preview_open() and snap() == s0, 'typing only previews; document untouched')
    ok(num.input_value() == '12.5', 'typed text is not rewritten while typing')
    ok(tool() == 'crop', 'typing digits does not trigger tool hotkeys')
    page.wait_for_timeout(100); shot('preview-12.5')
    centre_before = page.evaluate("() => { const {app, scene} = window.mechmark; return app.env.toScreen({x: scene.imageSize.w/2, y: scene.imageSize.h/2}); }")
    page.keyboard.press('Enter')
    s1 = snap()
    ok(not preview_open(), 'Enter closes the preview')
    check_free(12.5, s0, s1, '12.5°')
    ok(s1['undo'] == s0['undo'] + 1, '12.5°: one undo step')
    ok('已旋轉 12.5°' in page.locator('#toast').inner_text(), '12.5°: toast names the angle')
    centre_after = page.evaluate("() => { const {app, scene} = window.mechmark; return app.env.toScreen({x: scene.imageSize.w/2, y: scene.imageSize.h/2}); }")
    ok(near(centre_before, centre_after), 'picture turns in place on screen')
    ok(page.evaluate('() => window.__rot.pixel(0, 0)') == [255, 255, 255, 255], 'corners of an opaque screenshot are filled white')
    rp = turn(12.5, s0, s1)({'x': 10.5, 'y': 20.5})
    px = page.evaluate('([x, y]) => window.__rot.pixel(x, y)', [int(rp['x']), int(rp['y'])])
    ok(px[0] > 230 and px[1] < 200, f'marker pixel lands on the turned spot {px}')
    page.wait_for_timeout(100); shot('applied-12.5')

    # --- re-adjusting starts from the original, stays one undo step ---
    click_num(); page.keyboard.type('-30'); page.keyboard.press('Enter')
    s2 = snap()
    check_free(-30, s0, s2, '-30° after 12.5°')
    ok(s2['undo'] == s0['undo'] + 1, 're-adjusting stays one undo step')
    ok(rng.input_value() == '-30', 'slider follows the number')

    # --- 0 gives the original back exactly ---
    click_num(); page.keyboard.type('0'); page.keyboard.press('Enter')
    s3 = snap()
    ok(s3['objs'] == s0['objs'] and s3['size'] == s0['size'] and s3['undo'] == s0['undo']
       and page.evaluate('() => window.mechmark.scene.baseImage === window.__img0'), '0° restores the exact original, no leftover undo step')

    # --- 90 / 180 typed take the lossless path of the buttons ---
    click_num(); page.keyboard.type('90'); page.keyboard.press('Enter')
    typed = snap()
    page.evaluate('() => window.mechmark.scene.undo()')
    page.locator('#rot-right').click()
    ok(near(typed['objs'], snap()['objs']) and typed['size'] == snap()['size'], 'typing 90 = 向右轉 90°')
    ok(num.input_value() == '0', 'a 90° button press starts a new angle run at 0')
    page.evaluate('() => window.mechmark.scene.undo()')
    click_num(); page.keyboard.type('180'); page.keyboard.press('Enter')
    ok(page.evaluate('() => window.__rot.pixel(389, 179)')[:3] == [255, 0, 0] and snap()['size'] == s0['size'], '180° is pixel exact')
    page.keyboard.press('Control+z')
    ok(snap()['objs'] == s0['objs'] and num.input_value() == '0', 'Ctrl+Z in the field undoes the turn and resets it to 0')
    click_num(); page.keyboard.type('350'); page.keyboard.press('Enter')
    ok(num.input_value() == '-10', '350 is shown as -10')
    page.evaluate('() => window.mechmark.scene.undo()')

    # --- slider drag ---
    box = rng.bounding_box()
    mid_y = box['y'] + box['height'] / 2
    page.mouse.move(box['x'] + box['width'] / 2, mid_y); page.mouse.down()
    page.mouse.move(box['x'] + box['width'] / 2 + 20, mid_y, steps=4)
    ok(preview_open() and snap() == s0, 'slider drag only previews')
    deg = float(num.input_value())
    ok(deg > 0 and float(rng.input_value()) == deg, f'number follows the slider ({deg}°)')
    page.mouse.up(); page.wait_for_timeout(50)
    s4 = snap()
    ok(not preview_open() and s4['undo'] == s0['undo'] + 1, 'releasing the slider applies it as one undo step')
    check_free(deg, s0, s4, 'slider')
    page.keyboard.press('ArrowRight'); page.wait_for_timeout(50)
    ok(float(num.input_value()) == deg + 0.5 and snap()['undo'] == s0['undo'] + 1, 'arrow key fine-tunes by 0.5°, same undo step')
    rng.dblclick(); page.wait_for_timeout(50)
    ok(num.input_value() == '0' and snap()['objs'] == s0['objs'], 'double-click on the slider resets to 0')
    # away and back to 0 in one drag
    page.mouse.move(box['x'] + box['width'] / 2, mid_y); page.mouse.down()
    page.mouse.move(box['x'] + box['width'] / 2 + 20, mid_y, steps=3)
    page.mouse.move(box['x'] + box['width'] / 2, mid_y, steps=3)
    page.mouse.up(); page.wait_for_timeout(50)
    ok(not preview_open(), 'drag away and back leaves no preview behind')
    click_num(); page.keyboard.type('0'); page.keyboard.press('Enter')
    ok(snap()['objs'] == s0['objs'] and snap()['undo'] == s0['undo'], 'back at the original')

    # --- arrow keys and full-width digits in the field ---
    click_num(); page.keyboard.press('ArrowUp'); page.keyboard.press('Shift+ArrowUp')
    ok(num.input_value() == '1.1' and snap()['undo'] == s0['undo'] + 1, 'arrow keys in the field: 0.1° / Shift 1°')
    num.fill('－２．５'); page.keyboard.press('Enter')
    ok(num.input_value() == '-2.5', 'full-width digits from an IME are accepted')
    num.fill('0'); page.keyboard.press('Enter')

    # --- leaving a preview ---
    click_num(); page.keyboard.type('20'); page.keyboard.press('Escape')
    ok(not preview_open() and snap() == s0 and num.input_value() == '0', 'Esc drops the preview')
    click_num(); page.keyboard.type('20'); page.keyboard.press('Control+z')
    ok(not preview_open() and snap() == s0, 'Ctrl+Z during a preview only drops the preview')
    num.fill(''); page.keyboard.press('Tab')
    ok(snap() == s0 and num.input_value() == '0', 'emptied field falls back to the current angle')

    # --- typed angle, then straight to a crop drag: applied first, one step each ---
    page.evaluate("() => { window.mechmark.app.view = { zoom: 1, panX: 300, panY: 200 }; }")
    click_num(); page.keyboard.type('7')
    page.mouse.move(420, 300); page.mouse.down(); page.mouse.move(600, 380, steps=4); page.mouse.up()
    s5 = snap()
    ok(s5['undo'] == s0['undo'] + 2 and tool() == 'select', 'crop drag right after typing: turn applied, then cropped')
    page.keyboard.press('Control+z');
    ok(snap()['undo'] == s0['undo'] + 1, 'undo takes back the crop only')
    page.keyboard.press('Control+z')
    ok(snap()['objs'] == s0['objs'] and snap()['size'] == s0['size'], 'second undo takes back the turn')
    page.evaluate("() => window.mechmark.app.setTool('crop')")

    # --- transparent picture keeps transparent corners ---
    page.evaluate("""() => { const { scene } = window.mechmark; const c = document.createElement('canvas'); c.width = 100; c.height = 60;
        const k = c.getContext('2d'); k.fillStyle = '#00f'; k.fillRect(0, 0, 100, 60); scene.reset(); scene.setImage(c, 100, 60, true); }""")
    click_num(); page.keyboard.type('15'); page.keyboard.press('Enter')
    ok(page.evaluate('() => window.__rot.pixel(0, 0)')[3] == 0 and page.evaluate('() => window.mechmark.scene.imageHasAlpha'),
       'transparent picture: corners stay transparent')
    # --- too big is refused ---
    page.evaluate("""() => { const { scene } = window.mechmark; const c = document.createElement('canvas'); c.width = 1920; c.height = 16000; scene.reset(); scene.setImage(c, 1920, 16000); }""")
    click_num(); page.keyboard.type('45'); page.keyboard.press('Enter')
    ok(page.evaluate('() => window.mechmark.scene.imageSize.h') == 16000 and '太大' in page.locator('#toast').inner_text()
       and num.input_value() == '0', 'a turn that would be too big is refused with a message')

    # --- narrow window: controls reachable by scrolling, right cluster untouched ---
    page.set_viewport_size({'width': 1000, 'height': 700})
    num.scroll_into_view_if_needed()
    ok(num.is_visible() and page.locator('#btn-save').is_visible(), 'usable in a 1000 px window')
    shot('narrow')

    ok(not errors, f'no page errors {errors}')
    browser.close()

print(f'\n{len(checks)} checks passed')

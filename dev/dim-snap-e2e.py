# -*- coding: utf-8 -*-
# E2E: linear tool snaps its two points to existing dimensions.
# Needs `npm run dev` (localhost:5174).
import sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
from playwright.sync_api import sync_playwright

fails = []
def check(ok, msg):
    print(('PASS: ' if ok else 'FAIL: ') + msg)
    if not ok: fails.append(msg)

with sync_playwright() as pw:
    b = pw.chromium.launch(channel='chrome', headless=True)
    page = b.new_page(viewport={'width': 1400, 'height': 900})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto('http://localhost:5174')
    page.wait_for_timeout(1500)
    page.evaluate("""async () => {
      const c = document.createElement('canvas'); c.width = 900; c.height = 600;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 900, 600);
      await window.mechmark.loadImage(c.toDataURL());
    }""")
    page.wait_for_timeout(500)
    page.evaluate("() => { const a = mechmark.app; a.view.zoom = 1; a.view.panX = 0; a.view.panY = 0; a.requestRender(); }")
    box = page.locator('#canvas').bounding_box()
    P = lambda x, y: (box['x'] + x, box['y'] + y)
    objs = lambda: page.evaluate("() => mechmark.scene.objects.filter(o => o.kind === 'linear')")
    def click(x, y):
        page.mouse.move(*P(x - 3, y)); page.mouse.move(*P(x, y)); page.mouse.click(*P(x, y))
    def dimension(p1, p2, p3, text):
        click(*p1); click(*p2); click(*p3)
        page.wait_for_timeout(150); page.keyboard.type(text); page.keyboard.press('Enter'); page.wait_for_timeout(150)
    def accent_pixels(x, y):
        return page.evaluate("""([x, y]) => { const a = mechmark.app; a._render(); const k = a.dpr;
          const d = a.ctx.getImageData((x - 10) * k, (y - 10) * k, 20 * k, 20 * k).data; let n = 0;
          for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i]-0x4f)<30 && Math.abs(d[i+1]-0x46)<30 && Math.abs(d[i+2]-0xe5)<30) n++;
          return n; }""", [x, y])

    page.keyboard.press('d')
    dimension((200, 300), (500, 320), (350, 200), '100')
    o = objs()[0]
    check(o['axis'] == 'horizontal' and o['text'] == '100', 'first dimension drawn')
    ax, ay = o['a']['x'], o['a']['y']; bx, by = o['b']['x'], o['b']['y']; lv = o['level']

    page.mouse.move(*P(700, 500))
    check(accent_pixels(ax, ay) == 0, 'no marker when far away')
    page.mouse.move(*P(ax + 4, ay + 3)); page.wait_for_timeout(100)
    check(accent_pixels(ax, ay) > 20, 'marker shown before click 1')
    page.screenshot(path='output/dim-snap-point.png')
    page.mouse.move(*P(bx + 5, 260)); page.wait_for_timeout(100)
    check(accent_pixels(bx, 260) > 20, 'marker shown on an extension line')
    page.screenshot(path='output/dim-snap-line.png')

    dimension((ax + 4, ay + 3), (bx - 5, 260), (350, 150), '7')
    o = objs()[1]
    check(o['a'] == {'x': ax, 'y': ay}, f"point 1 snapped to measured point {o['a']}")
    check(o['b']['x'] == bx and abs(o['b']['y'] - 260) < 1, f"point 2 snapped to extension line {o['b']}")

    page.keyboard.down('Alt')
    dimension_pts = [(ax + 4, ay + 3), (bx + 5, 260), (350, 100)]
    for q in dimension_pts: click(*q)
    page.keyboard.up('Alt')
    page.wait_for_timeout(150); page.keyboard.type('8'); page.keyboard.press('Enter'); page.wait_for_timeout(150)
    o = objs()[2]
    check(o['a']['x'] != ax and o['b']['x'] != bx, f"Alt = no snap {o['a']} {o['b']}")

    # Undo everything under a still cursor: the marker must not stay behind.
    page.mouse.move(*P(ax + 2, ay + 2)); page.wait_for_timeout(100)
    for _ in range(3): page.keyboard.press('Control+z')
    page.wait_for_timeout(100)
    check(len(objs()) == 0 and accent_pixels(ax, ay) == 0, 'marker gone after undo')

    # Chain mode: next point snaps too.
    page.keyboard.press('d')
    dimension((200, 450), (300, 450), (250, 400), '1')
    page.evaluate("() => { mechmark.app.tool.mode = 'chain'; }")
    dimension((600, 300), (700, 300), (650, 250), '2')
    click(304, 430)  # extension line of the first dimension (x = 300)
    page.wait_for_timeout(150); page.keyboard.type('3'); page.keyboard.press('Enter'); page.wait_for_timeout(150)
    page.keyboard.press('Escape')
    o = objs()[-1]; first = objs()[0]
    check(o['b']['x'] == first['b']['x'], f"chain point snapped {o['b']}")

    # Undo stack intact: one undo per dimension.
    n = len(objs()); page.keyboard.press('Control+z'); page.wait_for_timeout(100)
    check(len(objs()) == n - 1, 'one undo per dimension')
    check(not errors, f'no page errors {errors}')
    b.close()
print('FAILED' if fails else 'ALL PASSED'); sys.exit(bool(fails))

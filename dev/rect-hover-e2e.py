# -*- coding: utf-8 -*-
# E2E: hover cursor + rotation on a rect. Needs `npm run dev` (localhost:5174).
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
    box = page.locator('#canvas').bounding_box()
    ox, oy = box['x'], box['y']
    cur = lambda: page.evaluate("document.getElementById('canvas').style.cursor")

    # Draw a rect with the R tool: (400,300) → (600,400) in canvas px.
    page.mouse.click(ox + 50, oy + 50)
    page.keyboard.press('r')
    page.mouse.move(ox + 400, oy + 300); page.mouse.down()
    page.mouse.move(ox + 500, oy + 350, steps=5); page.mouse.move(ox + 600, oy + 400, steps=5)
    page.mouse.up()
    page.keyboard.press('v')

    page.mouse.move(ox + 500, oy + 350)
    check(cur() == '', f'hover body (unselected) → default [{cur()}]')
    page.mouse.click(ox + 500, oy + 350)  # select
    page.mouse.move(ox + 500, oy + 352)
    check(cur() == '', f'hover body (selected) → default [{cur()}]')
    page.mouse.move(ox + 600, oy + 400)
    check(cur() == 'nwse-resize', f'hover se corner → nwse-resize [{cur()}]')
    page.mouse.move(ox + 600, oy + 300)
    check(cur() == 'nesw-resize', f'hover ne corner → nesw-resize [{cur()}]')
    page.mouse.move(ox + 500, oy + 276)  # 24 px above top-mid
    check('url(' in cur(), f'hover rotate handle → rotate cursor [{cur()[:40]}]')
    page.mouse.move(ox + 900, oy + 700)
    check(cur() == '', f'hover empty → default [{cur()}]')

    # Drag the rotate handle to the right of centre → 90°.
    page.mouse.move(ox + 500, oy + 276); page.mouse.down()
    page.mouse.move(ox + 560, oy + 300, steps=5); page.mouse.move(ox + 700, oy + 350, steps=5)
    check('url(' in cur(), 'rotate cursor kept while dragging')
    page.mouse.up()
    page.screenshot(path='output/rect-hover-e2e.png')
    # After a 90° turn the old se corner direction is now sw-ish: cursor over
    # the turned corner must be a resize arrow (exact shape checked in unit test).
    page.mouse.move(ox + 900, oy + 700)
    page.mouse.move(ox + 550, oy + 450)  # turned box spans x 450..550, y 250..450
    check(cur().endswith('-resize'), f'hover turned corner → resize arrow [{cur()}]')

    page.keyboard.press('r')
    check(cur() == '', f'switching tool clears cursor [{cur()}]')
    check(not errors, f'no page errors {errors}')
    b.close()

print(f'{len(fails)} failed' if fails else 'all passed')
sys.exit(1 if fails else 0)

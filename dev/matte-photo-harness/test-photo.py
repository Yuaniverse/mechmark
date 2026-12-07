"""自動去背 on photos vs CAD screenshots, driven through the real UI.

Run with `npm run dev` on localhost:5174:
    python dev/matte-photo-harness/test-photo.py [optional-photo.png]
Uses an isolated headless Chrome; never touches the real clipboard.
With a photo path it also loads that file, applies the auto matte and writes
the result composited on white to output/matte-photo-result.png.
"""
import base64, os, sys
from playwright.sync_api import sync_playwright

checks = []

def ok(value, name):
    assert value, name
    checks.append(name)
    print('PASS:', name.encode('ascii', 'backslashreplace').decode())

# Same synthetic scene as dev/matte-photo-test.mjs: pale part with a dark
# pocket and a dark cable on a striped dark carpet. kind map kept on window.
SETUP_PHOTO = r"""
() => {
  const { app, scene } = window.mechmark;
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const w = 360, h = 360, cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(w, h), kind = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, n = (rand() - 0.5) * 40;
    let c = ((x + y) % 14 < 3) ? [120 + n, 50 + n / 2, 55 + n / 2] : [55 + n, 50 + n, 48 + n];
    const inPart = x >= 90 && x < 270 && y >= 80 && y < 280;
    if (inPart) {
      const pn = (rand() - 0.5) * 12; c = [235 + pn, 215 + pn, 140 + pn]; kind[i] = 1;
      if (x >= 140 && x < 220 && y >= 130 && y < 200) { c = [70 + pn, 55 + pn, 40 + pn]; kind[i] = 2; }
    }
    const cx = 240 + (y - 80) * 0.25;
    if (y > 180 && Math.abs(x - cx) < 4) { c = [25, 25, 25]; kind[i] = inPart ? 3 : 4; }
    img.data.set([c[0], c[1], c[2], 255], i * 4);
  }
  ctx.putImageData(img, 0, 0);
  scene.reset(); scene.setImage(cv, w, h, false);
  window.__kind = kind;
  app.requestRender();
}
"""

SETUP_CAD = r"""
() => {
  const { app, scene } = window.mechmark;
  const w = 400, h = 300, cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = 'rgb(230,232,236)'; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = 'rgb(40,120,130)'; ctx.fillRect(100, 80, 200, 140);
  scene.reset(); scene.setImage(cv, w, h, false);
  app.requestRender();
}
"""

# alpha statistics of an image source (preview canvas or base image)
STATS = r"""
(which) => {
  const { scene } = window.mechmark;
  const src = which === 'preview' ? scene.previewImage : scene.baseImage;
  if (!src) return null;
  const { w, h } = scene.imageSize, k = document.createElement('canvas'); k.width = w; k.height = h;
  const c = k.getContext('2d'); c.drawImage(src, 0, 0);
  const d = c.getImageData(0, 0, w, h).data, kind = window.__kind, t = {};
  let clear = 0;
  for (let i = 0; i < w * h; i++) {
    if (d[i * 4 + 3] <= 5) clear++;
    if (!kind) continue;
    const x = i % w, y = (i / w) | 0;
    if (x < 3 || y < 3 || x >= w - 3 || y >= h - 3) continue;
    let pure = true;
    for (let dy = -2; dy <= 2 && pure; dy++) for (let dx = -2; dx <= 2; dx++) if (kind[i + dy * w + dx] !== kind[i]) { pure = false; break; }
    if (!pure) continue;
    const s = (t[kind[i]] ??= { n: 0, opaque: 0, clear: 0 });
    s.n++; if (d[i * 4 + 3] >= 250) s.opaque++; if (d[i * 4 + 3] <= 5) s.clear++;
  }
  return { clearFrac: clear / (w * h), kinds: t };
}
"""

def frac(s, key):
    return s[key] / s['n']

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto('http://localhost:5174')
    page.wait_for_load_state('networkidle')
    page.wait_for_function('!!window.mechmark')
    # record every toast: the startup F1 hint can overwrite ours at any time
    page.evaluate("""() => { window.__toasts = []; const el = document.getElementById('toast');
      new MutationObserver(() => window.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true }); }""")
    toasts = lambda: ' | '.join(page.evaluate('window.__toasts'))

    # ---- photo: detection, quality, toast ----
    page.evaluate(SETUP_PHOTO)
    page.keyboard.press('Escape')
    page.keyboard.press('w')
    page.locator('#bg-auto').click()
    page.wait_for_selector('#bg-apply', state='visible')
    ok('照片' in toasts(), 'photo detected, toast says so')
    s = page.evaluate(STATS, 'preview')['kinds']
    ok(frac(s['0'], 'clear') > 0.99, f"carpet cleared in preview ({frac(s['0'], 'clear'):.3f})")
    ok(frac(s['1'], 'opaque') > 0.99, f"part kept ({frac(s['1'], 'opaque'):.3f})")
    ok(frac(s['2'], 'opaque') > 0.99, f"dark pocket kept ({frac(s['2'], 'opaque'):.3f})")
    ok(frac(s['3'], 'opaque') > 0.95, f"cable across the part kept ({frac(s['3'], 'opaque'):.3f})")
    base = page.evaluate(STATS, 'base')
    ok(base['clearFrac'] == 0, 'preview leaves baseImage untouched')

    # slider move then immediate Enter: the debounced re-run must land before apply
    page.evaluate("""() => { const s = document.getElementById('bg-tol'); s.value = '60'; s.dispatchEvent(new Event('input')); document.activeElement.blur(); }""")
    page.keyboard.press('Enter')
    ok(page.evaluate('!window.mechmark.scene.previewImage'), 'Enter applies and closes the preview')
    applied = page.evaluate(STATS, 'base')['kinds']
    ok(frac(applied['0'], 'clear') > 0.99 and frac(applied['1'], 'opaque') > 0.99,
       'applied image (after slider change) is clean and keeps the part')
    page.keyboard.press('Control+z')
    ok(page.evaluate(STATS, 'base')['clearFrac'] == 0, 'one Ctrl+Z restores the original photo')

    # ---- CAD: unchanged flood behaviour, no photo toast ----
    page.evaluate("() => { window.__toasts = []; window.__kind = null; }")
    page.evaluate(SETUP_CAD)
    page.locator('#bg-auto').click()
    page.wait_for_selector('#bg-apply', state='visible')
    page.evaluate('document.activeElement.blur()')
    ok('照片' not in toasts(), 'CAD screenshot is not treated as a photo')
    cad = page.evaluate(STATS, 'preview')
    ok(abs(cad['clearFrac'] - (1 - 200 * 140 / (400 * 300))) < 0.01, f"CAD flood matte as before ({cad['clearFrac']:.3f})")
    page.keyboard.press('Escape')

    # ---- optional real photo ----
    if len(sys.argv) > 1:
        data = base64.b64encode(open(sys.argv[1], 'rb').read()).decode()
        page.evaluate("""async (b64) => {
          const { app, scene } = window.mechmark;
          const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
          const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
          cv.getContext('2d').drawImage(img, 0, 0);
          scene.reset(); scene.setImage(cv, img.width, img.height, false); app.requestRender();
        }""", data)
        page.evaluate('window.__toasts = []')
        page.locator('#bg-auto').click()
        page.wait_for_selector('#bg-apply', state='visible')
        print('real photo detected as photo:', '照片' in toasts())
        page.evaluate('document.activeElement.blur()')
        page.keyboard.press('Enter')
        png = page.evaluate("""() => {
          const { scene } = window.mechmark, { w, h } = scene.imageSize;
          const k = document.createElement('canvas'); k.width = w; k.height = h;
          const c = k.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); c.drawImage(scene.baseImage, 0, 0);
          return k.toDataURL('image/png').split(',')[1];
        }""")
        os.makedirs('output', exist_ok=True)
        open('output/matte-photo-result.png', 'wb').write(base64.b64decode(png))
        print('wrote output/matte-photo-result.png')

    ok(not errors, f'no page errors {errors}')
    browser.close()

print(f'\n{len(checks)} checks passed')

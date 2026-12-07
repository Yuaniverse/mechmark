"""Run with npm run dev on localhost:5174; uses an isolated headless Chrome."""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[2]
checks = []

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    page.route('**/favicon.ico', lambda route: route.fulfill(status=204))
    # Object-copy tests must not write to the user's Windows clipboard.
    page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async () => {}, write: async () => {} }
    }); localStorage.setItem('mechmark.helpSeen', '1');""")
    page.goto('http://localhost:5174')
    page.wait_for_load_state('networkidle')
    page.wait_for_function('!!window.mechmark')
    mode = page.get_by_role('combobox', name='球標編號模式')
    editor = page.locator('#inline-input')

    def ok(value, name):
        assert value, name
        checks.append(name)
        print('PASS:', name)

    def objects():
        return page.evaluate('window.mechmark.scene.objects')

    def labels():
        return [o['text'] for o in objects()]

    def reset():
        page.evaluate("""() => {
            const { scene, app } = window.mechmark;
            scene.reset(); app.env.selection.clear();
            app.view = { zoom: 1, panX: 0, panY: 0 };
            app.setTool('select'); app.requestRender();
        }""")

    def choose(value):
        page.locator('.tool-btn[data-tool="balloon"]').click()
        mode.select_option(value)

    def point(x, y):
        box = page.locator('#canvas').bounding_box()
        return box['x'] + x, box['y'] + y

    def place(x, y=170, expected=None, text=None):
        page.mouse.click(*point(x, y))
        expect(editor).to_be_visible()
        if expected is not None:
            expect(editor).to_have_value(expected)
        if text is not None:
            editor.fill(text)
        editor.press('Enter')
        expect(editor).to_be_hidden()
        return objects()[-1]

    def select(index):
        page.locator('.tool-btn[data-tool="select"]').click()
        obj = objects()[index]
        screen = page.evaluate('(p) => window.mechmark.app.env.toScreen(p)', obj['center'])
        page.mouse.click(*point(screen['x'], screen['y']))
        return obj

    expect(mode).to_be_hidden()
    choose('number')
    place(180, expected='1'); place(300, expected='2')
    choose('alpha')
    place(420, expected='A'); place(540, expected='B')
    choose('number'); place(660, expected='3')
    ok(labels() == ['1', '2', 'A', 'B', '3'], 'actual clicks keep numeric/letter sequences independent')
    state = page.evaluate('JSON.stringify(window.mechmark.scene._snapshot())')
    choose('alpha')
    ok(page.evaluate('JSON.stringify(window.mechmark.scene._snapshot())') == state,
       'changing mode preserves all objects and undo history')
    place(780, expected='C', text='z')
    place(900, expected='AA')
    ok(labels()[-2:] == ['Z', 'AA'], 'typed lowercase Z normalizes and next balloon is AA')

    reset(); choose('alpha')
    a = place(200, expected='A'); place(420, expected='B')
    select(0)
    page.mouse.dblclick(*point(a['center']['x'], a['center']['y']))
    expect(editor).to_be_visible(); editor.fill('k'); editor.press('Enter')
    ok(labels() == ['K', 'B'], 'double-click editing normalizes letters')
    page.keyboard.press('Control+z')
    choose('alpha'); c = place(640, expected='C')
    ok(c['text'] == 'C', 'undo of manual edit restores next letter exactly')
    select(0)
    page.mouse.dblclick(*point(200, 170))
    editor.fill('b'); editor.press('Enter')
    expect(page.locator('#toast')).to_contain_text('球標編號 B 重複')
    ok(labels()[:2] == ['B', 'B'], 'manual duplicate is allowed with a visible warning')

    reset(); choose('alpha')
    place(200); place(420); place(640)
    choose('number')
    select(0); page.keyboard.press('Control+d')
    ok(labels() == ['A', 'B', 'C', 'D'] and objects()[-1]['numberingMode'] == 'alpha',
       'Ctrl+D uses source alpha mode even when numeric mode is active')
    page.keyboard.press('Control+z')
    ok(labels() == ['A', 'B', 'C'], 'undo removes duplicated balloon')
    page.keyboard.press('Control+y')
    ok(labels() == ['A', 'B', 'C', 'D'], 'redo restores duplicated label and mode')
    select(1); page.keyboard.press('Delete')
    ok(labels() == ['A', 'C', 'D'], 'Delete keeps later letters unchanged')
    choose('alpha'); place(800, expected='B')
    ok(labels() == ['A', 'C', 'D', 'B'], 'next placement refills deleted letter')

    reset(); choose('alpha')
    place(200); place(420); place(640)
    choose('number'); place(800)
    select(1); page.keyboard.press('Shift+Delete')
    ok(labels() == ['A', 'B', '1'], 'Shift+Delete closes alpha gap without changing numbers')
    page.keyboard.press('Control+z')
    ok(labels() == ['A', 'B', 'C', '1'], 'one undo restores both deletion and renumbering')
    page.keyboard.press('Control+y')
    ok(labels() == ['A', 'B', '1'], 'redo reapplies deletion and renumbering')
    choose('alpha'); place(920, expected='C', text='P-01')
    select(3); page.keyboard.press('Control+d')
    ok(labels()[-2:] == ['P-01', 'P-01'], 'custom part code copies verbatim')

    reset(); choose('alpha')
    # Real drag gesture keeps the existing leader-arrow interaction.
    page.mouse.move(*point(200, 250)); page.mouse.down()
    page.mouse.move(*point(320, 160), steps=6); page.mouse.up()
    expect(editor).to_have_value('A')
    # Clicking the mode control while editing cannot commit or change mode.
    mode.click()
    expect(editor).to_be_visible(); expect(mode).to_have_value('alpha')
    editor.press('Escape')
    obj = objects()[0]
    ok(obj['text'] == 'A' and obj['arrow'] and obj['target'] == {'x': 200, 'y': 250},
       'drag makes arrow balloon; Escape retains its suggested letter')
    place(460, expected='B'); place(620, expected='C')
    select(0); page.keyboard.press('Delete')

    # Exercise actual export + file picker + staged-scene adoption, rather
    # than merely round-tripping a JSON snapshot in the numbering module.
    with page.expect_download() as download_info:
        page.locator('#btn-save').click()
    saved = root / 'output' / 'balloon-roundtrip.png'
    download_info.value.save_as(str(saved))
    reset()
    page.locator('#file-open').set_input_files(str(saved))
    page.wait_for_function('window.mechmark.scene.objects.length === 2')
    ok(labels() == ['B', 'C'] and all(o['numberingMode'] == 'alpha' for o in objects()),
       'editable PNG restores alpha modes through file-open flow')
    choose('alpha')
    # The reopened drawing is fit to view. Use an empty part of its canvas.
    place(820, 350, expected='A')
    ok(labels()[-1] == 'A', 'editable PNG restores deleted gap, not just maximum letter')

    # Check ordinary image replacement starts a fresh sequence.
    plain = page.evaluate("""() => {
        const c = document.createElement('canvas'); c.width = 400; c.height = 300;
        c.getContext('2d').fillRect(0, 0, 400, 300); return c.toDataURL('image/png');
    }""")
    plain_path = root / 'output' / 'balloon-plain.png'
    import base64
    plain_path.write_bytes(base64.b64decode(plain.split(',')[1]))
    page.locator('#file-open').set_input_files(str(plain_path))
    page.wait_for_function('!!window.mechmark.scene.baseImage && window.mechmark.scene.objects.length === 0')
    choose('alpha'); place(820, 350, expected='A')
    ok(labels() == ['A'], 'opening a plain image starts a fresh alphabetic sequence')

    page.set_viewport_size({'width': 820, 'height': 650})
    page.wait_for_timeout(100)
    layout = page.evaluate("""() => {
        const left = document.querySelector('.sb-scroll').getBoundingClientRect();
        const right = document.querySelector('.sb-right').getBoundingClientRect();
        return { overlap: left.right > right.left, overflow: document.documentElement.scrollWidth > innerWidth };
    }""")
    ok(not layout['overlap'] and not layout['overflow'], 'narrow window retains usable style scroll and action buttons')
    ok(not errors, 'no browser console or renderer errors: ' + repr(errors))
    browser.close()

report = root / 'output' / 'balloon-browser-results.json'
report.write_text(json.dumps({'passed': len(checks), 'checks': checks}, indent=2), encoding='utf-8')
print(f'{len(checks)} checks passed; {report}')

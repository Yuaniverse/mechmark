from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[2]
output = root / 'output' / 'balloon-preview.png'
output.parent.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 800}, device_scale_factor=1)
    page.add_init_script("localStorage.setItem('mechmark.helpSeen', '1')")
    page.goto('http://localhost:5174')
    page.wait_for_load_state('networkidle')
    page.wait_for_function('!!window.mechmark')
    page.get_by_title('球標 (B)', exact=True).click()
    page.get_by_role('combobox', name='球標編號模式').select_option('alpha')
    for x in [420, 590, 760]:
        page.mouse.click(x, 290)
        page.locator('#inline-input').press('Enter')
    page.wait_for_function("!document.getElementById('copy-size').textContent.includes('計算中')")
    page.locator('#balloon-mode').focus()
    page.screenshot(path=str(output))
    print(output)
    browser.close()

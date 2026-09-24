"""Real overlay UI + deterministic capture/input host; no desktop input is sent."""
import base64
import argparse
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).with_name("overlay-host-fixture.js").read_text(encoding="utf-8")
OUT = Path(__file__).with_name("out")
OUT.mkdir(exist_ok=True)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--scenario", action="append", help="Run only the named scenario (repeatable)")
args = parser.parse_args()


def advance_until(page, predicate, limit=60000):
    for _ in range(limit // 100):
        if page.evaluate(predicate):
            return
        page.clock.fast_forward(100)
    raise AssertionError(json.dumps(page.evaluate("({state:captureTest,warning:document.querySelector('#st-warn').textContent})"), ensure_ascii=False)[:2000])


with sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge", headless=True)
    scenarios = [
        ("delayed-render", {"delay": 900}),
        ("fixed-toolbars", {"chrome": True}),
        ("animated-ad", {"ads": True}),
        ("floating-button", {"floating": True}),
        ("slow-capture", {"grabDelay": 6400, "autoStart": True, "pageHeight": 500}),
        ("hung-capture", {"hang": True}),
        ("legacy-wheel-fallback", {"legacy": True}),
        ("overshoot-recovery", {"overshoot": True}),
        ("blocked-scroll", {"blocked": True}),
        ("capture-outage", {"failures": True}),
        ("cancel-and-rearm", {"delay": 900}),
        ("resize-during-capture", {"resize": True}),
        ("never-settles", {"neverSettles": True}),
        ("cancel-scheduled-finish", {}),
        ("narrow-toolbar", {"blocked": True, "viewportWidth": 540, "right": True}),
    ]
    results = []
    try:
        for name, config in scenarios:
            if args.scenario and name not in args.scenario:
                continue
            context = browser.new_context(viewport={"width": config.get("viewportWidth", 1000), "height": 700})
            context.add_init_script("window.__captureTestConfig = " + json.dumps(config) + ";\n" + FIXTURE)
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.clock.install()
            page.goto((ROOT / "electron" / "overlay.html").as_uri())
            page.wait_for_load_state("networkidle")
            advance_until(page, "document.querySelector('#st-height').textContent === '300 px'")
            if not config.get("autoStart"):
                page.locator("#st-auto").click()
            if name == "slow-capture":
                advance_until(page, "captureTest.commits.length === 1", limit=300000)
                ticks = page.evaluate("captureTest.ticks")
                assert ticks[0]["at"] >= config["grabDelay"] * 2, ticks
                assert all(b["at"] - a["at"] >= config["grabDelay"] * 2 for a, b in zip(ticks, ticks[1:])), ticks
            elif name in ("resize-during-capture", "never-settles", "hung-capture"):
                advance_until(page, "captureTest.ticks.length > 0 && document.querySelector('#st-auto').textContent === '自動捲動'")
                assert page.evaluate("captureTest.commits.length") == 0
                expected = "擷取尺寸已改變" if config.get("resize") else "畫面更新尚未穩定"
                assert expected in page.locator("#st-warn").inner_text()
                assert page.evaluate("captureTest.ticks.length") == 1
            elif name == "cancel-scheduled-finish":
                advance_until(page, "document.querySelector('#st-warn').textContent.includes('自動完成中')")
                page.locator("#st-cancel").click()
                page.evaluate("captureTest.rearm()")
                advance_until(page, "document.querySelector('#st-height').textContent === '300 px'")
                for _ in range(10):
                    page.clock.fast_forward(100)
                assert page.evaluate("captureTest.commits.length") == 0
            elif name in ("blocked-scroll", "narrow-toolbar"):
                advance_until(page, "captureTest.ticks.length >= 6 && document.querySelector('#st-auto').textContent === '自動捲動'")
                assert page.evaluate("captureTest.commits.length") == 0
                assert "未偵測到內容捲動" in page.locator("#st-warn").inner_text()
                assert page.evaluate("""[...document.querySelectorAll('#scroll-toolbar button, #st-warn')].every(el => {
                  const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
                })"""), "warning and all buttons must remain inside the viewport"
            elif name == "capture-outage":
                advance_until(page, "captureTest.failedGrabs >= 7 && captureTest.grabs >= 13")
                assert page.evaluate("captureTest.commits.length") == 0
                assert page.locator("#st-auto").inner_text() == "自動捲動"
                page.locator("#st-auto").click()
                advance_until(page, "captureTest.commits.length === 1")
            elif name == "cancel-and-rearm":
                advance_until(page, "captureTest.ticks.length > 0")
                page.locator("#st-cancel").click()
                count = page.evaluate("captureTest.ticks.length")
                for _ in range(20):
                    page.clock.fast_forward(100)
                assert page.evaluate("captureTest.commits.length") == 0
                assert page.evaluate("captureTest.ticks.length") == count
                page.evaluate("captureTest.rearm()")
                advance_until(page, "document.querySelector('#st-height').textContent === '300 px'")
                page.locator("#st-auto").click()
                advance_until(page, "captureTest.commits.length === 1")
            else:
                advance_until(page, "captureTest.commits.length === 1")
            state = page.evaluate("captureTest")
            if state["commits"]:
                result = state["commits"][0]
                assert result["height"] == config.get("pageHeight", 1000) + (36 if config.get("chrome") else 0), (name, result["height"])
                assert result["mismatches"] == 0, (name, result["mismatches"])
                if name in ("fixed-toolbars", "animated-ad", "floating-button"):
                    (OUT / (name + ".png")).write_bytes(base64.b64decode(result["dataUrl"].split(",", 1)[1]))
            if name == "overshoot-recovery":
                recoveries = [i for i, tick in enumerate(state["ticks"]) if tick["notches"] > 0]
                assert recoveries, "fixture must exercise recovery"
                assert all(abs(tick["notches"]) <= 1 for tick in state["ticks"][recoveries[-1]+1:]), state["ticks"]
            assert not errors, (name, errors)
            page.screenshot(path=str(OUT / (name + "-overlay.png")))
            results.append({"scenario": name, "ticks": len(state["ticks"]), "commits": len(state["commits"]), "pass": True})
            print("PASS", name, flush=True)
            context.close()
    finally:
        browser.close()
    assert results, "No matching scenarios"
    report = "overlay-integration-results" + ("-" + "-".join(args.scenario) if args.scenario else "") + ".json"
    (OUT / report).write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"All {len(results)} overlay integration scenarios passed.")

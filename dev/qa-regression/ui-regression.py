from __future__ import annotations

import argparse
import shutil
import tempfile
import traceback
from pathlib import Path
from typing import Callable

from playwright.sync_api import Page, sync_playwright


STYLE = {
    "lineWidth": 2.5,
    "textSize": 15,
    "color": "#E5342B",
    "lineStyle": "solid",
    "arrowEnds": "one",
    "arrowHead": "arrow",
    "dimArrowEnds": "both",
    "fillColor": None,
    "fillAlpha": 1,
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="MechMark high-risk Web UI regression tests")
    parser.add_argument("--base-url", default="http://127.0.0.1:5174")
    return parser.parse_args()


def reset_page(page: Page) -> None:
    # A failed case may leave an inline editor owning the keyboard. Cancel it
    # before resetting scene state so later cases remain independent.
    for selector in ("#inline-input", "#inline-textarea"):
        editor = page.locator(selector)
        if editor.is_visible():
            editor.press("Escape")
    page.evaluate(
        """
        () => {
          const { app, scene } = window.mechmark;
          scene.reset();
          scene.setImage(null, 0, 0, false);
          app.env.selection.clear();
          app.view = { zoom: 1, panX: 0, panY: 0 };
          app.setTool('select');
          document.getElementById('drop-hint').classList.add('hidden');
          app.requestRender();
        }
        """
    )
    page.wait_for_timeout(50)


def canvas_point(page: Page, x: float, y: float) -> tuple[float, float]:
    box = page.locator("#canvas").bounding_box()
    if box is None:
        raise AssertionError("canvas has no rendered bounding box")
    return box["x"] + x, box["y"] + y


def click_world(page: Page, x: float, y: float, *, count: int = 1) -> None:
    screen_x, screen_y = canvas_point(page, x, y)
    page.mouse.click(screen_x, screen_y, click_count=count)


def test_balloon_new_document(page: Page) -> None:
    reset_page(page)
    page.evaluate("window.mechmark.app.setTool('balloon')")

    click_world(page, 120, 120)
    editor = page.locator("#inline-input")
    editor.wait_for(state="visible")
    if editor.input_value() != "1":
        raise AssertionError(f"first balloon should be 1, got {editor.input_value()!r}")
    editor.press("Enter")

    click_world(page, 180, 120)
    editor.wait_for(state="visible")
    if editor.input_value() != "2":
        raise AssertionError(f"second balloon should be 2, got {editor.input_value()!r}")
    editor.press("Enter")

    second_id = page.evaluate("window.mechmark.scene.objects.find(o => o.kind === 'balloon' && o.text === '2').id")
    page.evaluate(
        """id => {
          const { app } = window.mechmark;
          app.setTool('select');
          app.env.selection.set([id]);
        }""",
        second_id,
    )
    page.keyboard.press("Delete")

    page.once("dialog", lambda dialog: dialog.accept())
    page.locator("#btn-new").click()
    page.evaluate("window.mechmark.app.setTool('balloon')")
    click_world(page, 240, 120)
    editor.wait_for(state="visible")
    actual = editor.input_value()
    editor.press("Escape")
    if actual != "1":
        raise AssertionError(f"new document balloon should restart at 1, got {actual!r}")


def test_baseline_duplicate_groups(page: Page) -> None:
    reset_page(page)
    original_ids = page.evaluate(
        """style => {
          const { app, scene } = window.mechmark;
          const groupId = 'qa-baseline';
          const edge = scene.add({
            kind: 'baseline', groupId, style: { ...style },
            a: { x: 100, y: 100 }, b: { x: 100, y: 200 },
          });
          const segment = scene.add({
            kind: 'linear', groupId, style: { ...style, lineWidth: 1.4, dimArrowEnds: 'one' },
            a: { x: 100, y: 150 }, b: { x: 200, y: 150 },
            axis: 'horizontal', level: 230, text: '100', extOver: null,
            labelT: null, arrowEnd: 'b',
          });
          app.setTool('select');
          app.env.selection.set([edge.id, segment.id]);
          app.requestRender();
          return [edge.id, segment.id];
        }""",
        STYLE,
    )
    page.keyboard.press("Control+d")
    page.evaluate("ids => window.mechmark.app.env.selection.set(ids)", original_ids)
    page.keyboard.press("Control+d")

    groups = page.evaluate(
        """
        () => Object.fromEntries(
          [...new Set(window.mechmark.scene.objects.map(o => o.groupId))]
            .map(groupId => [groupId, window.mechmark.scene.objects.filter(o => o.groupId === groupId).length])
        )
        """
    )
    if len(groups) != 3:
        raise AssertionError(f"original plus two duplicates need 3 unique groups, got {groups}")
    if sorted(groups.values()) != [2, 2, 2]:
        raise AssertionError(f"each baseline copy must contain exactly 2 members, got {groups}")

    page.evaluate("window.mechmark.app.env.selection.clear()")
    click_world(page, 116, 140)
    selected_count = page.evaluate("window.mechmark.app.selection.size")
    if selected_count != 2:
        raise AssertionError(f"clicking one duplicate must select only its 2 members, got {selected_count}")


def test_cancel_text_preserves_redo(page: Page) -> None:
    reset_page(page)
    state = page.evaluate(
        """style => {
          const { app, scene } = window.mechmark;
          scene.add({ kind: 'text', style: { ...style }, x: 220, y: 180, text: 'QA text', angle: 0 });
          scene.commit();
          scene.add({ kind: 'rect', style: { ...style }, x: 350, y: 180, w: 60, h: 40 });
          scene.undo();
          app.setTool('select');
          app.requestRender();
          return { canRedo: scene.canRedo, redoDisabled: document.getElementById('btn-redo').disabled };
        }""",
        STYLE,
    )
    if state != {"canRedo": True, "redoDisabled": False}:
        raise AssertionError(f"test precondition failed: {state}")

    # Click the body below the top-centre position handle, then cancel unchanged.
    click_world(page, 220, 190, count=2)
    editor = page.locator("#inline-textarea")
    editor.wait_for(state="visible")
    editor.press("Escape")

    after = page.evaluate(
        """() => ({
          canRedo: window.mechmark.scene.canRedo,
          redoDisabled: document.getElementById('btn-redo').disabled,
          editorHidden: document.getElementById('inline-textarea').hidden,
        })"""
    )
    expected = {"canRedo": True, "redoDisabled": False, "editorHidden": True}
    if after != expected:
        raise AssertionError(f"Esc without edits must preserve Redo, got {after}")


def test_mixed_selection_color(page: Page) -> None:
    reset_page(page)
    ids = page.evaluate(
        """style => {
          const { app, scene } = window.mechmark;
          const highlighter = scene.add({
            kind: 'highlighter', style: { ...style, color: '#FACC15', lineWidth: 15 },
            points: [{ x: 100, y: 100 }, { x: 180, y: 100 }],
          });
          const rectangle = scene.add({
            kind: 'rect', style: { ...style }, x: 240, y: 80, w: 80, h: 50,
          });
          app.setTool('select');
          return { highlighter: highlighter.id, rectangle: rectangle.id };
        }""",
        STYLE,
    )

    page.evaluate("ids => window.mechmark.app.env.selection.set([ids.highlighter, ids.rectangle])", ids)
    page.locator('.swatch[data-color="#2563EB"]').click()
    first = page.evaluate("() => window.mechmark.scene.objects.map(o => o.style.color)")
    if first != ["#2563EB", "#2563EB"]:
        raise AssertionError(f"highlighter-first selection did not update both objects: {first}")

    page.evaluate(
        """ids => {
          const { app, scene } = window.mechmark;
          scene.byId(ids.highlighter).style.color = '#FACC15';
          scene.byId(ids.rectangle).style.color = '#E5342B';
          app.env.selection.set([ids.rectangle, ids.highlighter]);
        }""",
        ids,
    )
    page.locator('.swatch[data-color="#16A34A"]').click()
    second = page.evaluate("() => window.mechmark.scene.objects.map(o => o.style.color)")
    if second != ["#16A34A", "#16A34A"]:
        raise AssertionError(f"rectangle-first selection did not update both objects: {second}")


def test_capture_hidden_on_web(page: Page) -> None:
    capture = page.locator("#btn-capture")
    state = capture.evaluate(
        """el => ({
          hidden: el.hidden,
          display: getComputedStyle(el).display,
          rects: el.getClientRects().length,
        })"""
    )
    if capture.is_visible() or state["display"] != "none" or state["rects"] != 0:
        raise AssertionError(f"Electron-only capture control is visible in Web mode: {state}")


def main() -> int:
    args = parse_args()
    profile_dir = Path(tempfile.mkdtemp(prefix="mechmark-qa-profile-"))
    artifact_dir = Path(tempfile.mkdtemp(prefix="mechmark-qa-artifacts-"))
    failures: list[str] = []
    browser_errors: list[str] = []

    cases: list[tuple[str, str, Callable[[Page], None]]] = [
        ("BUG-002", "Balloon numbering resets for a new document", test_balloon_new_document),
        ("BUG-003", "repeated Baseline duplicates receive isolated groupIds", test_baseline_duplicate_groups),
        ("BUG-005", "Esc from unchanged text edit preserves Redo", test_cancel_text_preserves_redo),
        ("BUG-006", "mixed Highlighter selection color is order-independent", test_mixed_selection_color),
        ("BUG-007", "Electron capture control stays hidden in Web mode", test_capture_hidden_on_web),
    ]

    try:
        with sync_playwright() as playwright:
            # Persistent context provides a real, isolated Chromium profile.
            launch_options = {
                "headless": True,
                "viewport": {"width": 1280, "height": 850},
                "args": ["--disable-extensions"],
            }
            try:
                context = playwright.chromium.launch_persistent_context(
                    str(profile_dir), **launch_options
                )
            except Exception as error:
                # Some developer machines have the Python Playwright package
                # but not its separately downloaded browser. Playwright's
                # system-Chrome channel is still Chromium and preserves the
                # same isolated profile/headless guarantees.
                if "Executable doesn't exist" not in str(error):
                    raise
                context = playwright.chromium.launch_persistent_context(
                    str(profile_dir), channel="chrome", **launch_options
                )
            page = context.pages[0] if context.pages else context.new_page()
            page.on("pageerror", lambda error: browser_errors.append(str(error)))
            page.goto(args.base_url, wait_until="networkidle")
            page.wait_for_load_state("networkidle")

            # Reconnaissance precedes all actions and establishes selectors from
            # the rendered state rather than guessing against the source alone.
            page.screenshot(path=str(artifact_dir / "reconnaissance.png"), full_page=True)
            discovered = page.locator("button, canvas, input, textarea").evaluate_all(
                "els => els.map(el => ({ id: el.id, tool: el.dataset.tool || '', color: el.dataset.color || '' }))"
            )
            discovered_ids = {item["id"] for item in discovered if item["id"]}
            required_ids = {"canvas", "btn-new", "btn-redo", "btn-capture", "inline-input", "inline-textarea"}
            missing = sorted(required_ids - discovered_ids)
            if missing:
                raise AssertionError(f"reconnaissance did not find required controls: {missing}")
            page.wait_for_function("() => !!window.mechmark?.app && !!window.mechmark?.scene")

            for case_id, label, test in cases:
                try:
                    test(page)
                    print(f"PASS {case_id} {label}")
                except Exception as error:  # one defect must not hide later cases
                    failures.append(case_id)
                    print(f"FAIL {case_id} {label}")
                    print("     " + str(error))
                    traceback.print_exc()
                    page.screenshot(path=str(artifact_dir / f"failure-{case_id}.png"), full_page=True)

            context.close()
    except Exception as error:
        failures.append("HARNESS")
        print("FAIL HARNESS Playwright startup/reconnaissance")
        print("     " + str(error))
        traceback.print_exc()
    finally:
        shutil.rmtree(profile_dir, ignore_errors=True)
        if failures:
            print(f"UI artifacts retained at {artifact_dir}")
        else:
            shutil.rmtree(artifact_dir, ignore_errors=True)

    if browser_errors:
        print("Browser page errors observed:")
        for error in browser_errors:
            print(f"  - {error}")
    harness_failed = "HARNESS" in failures
    bug_failures = [failure for failure in failures if failure != "HARNESS"]
    passed = 0 if harness_failed else len(cases) - len(bug_failures)
    print(f"UI SUMMARY {passed}/{len(cases)} bug cases passed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

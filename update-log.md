# Update Log

## 2026-07-16
- Linear dimension (and chain dimension, which shares the same tool): while dragging the offset after the second click, press Tab to toggle the dimension axis horizontal ↔ vertical, without needing to redo the two measured-point clicks (if the dimension started aligned/diagonal with ortho off, the first Tab snaps it to horizontal, then further Tabs alternate normally). The offset re-snaps to the same cursor position under the new axis, so the preview updates live. Status bar hint and the F1 keyboard-shortcuts overlay now mention this Tab shortcut too.

## 2026-07-13
- Added a screenshot button to the top toolbar (right cluster, before the open-file icon), styled as a prominent indigo pill so it stands out from the neutral icon buttons. Clicking it runs the same capture flow as the global hotkey / tray screenshot item: it hides the MechMark window, dims the screen with a drag-select overlay, and loads whatever region you frame back into the canvas. The button only appears in the Electron desktop build (hidden in the browser dev build, which has no capture capability).
- Fixed the main window getting baked into the capture surface: the desktopCapturer snapshot that becomes the overlay frozen background was being taken *before* the window was hidden, so framing anything captured MechMark own window. The window is now hidden first (and given a short beat to actually leave the screen, since hide() is asynchronous on Windows) before the snapshot is taken. This affected the hotkey/tray capture too, not just the new button.

## 2026-07-12
- Added long-screenshot (scroll capture) support. Press `L` while a normal capture overlay is open (or use the tray menu) to switch into scroll mode: drag-select a region, then either scroll the target window yourself or click "自動捲動" to have MechMark drive the scrolling for you — it injects wheel ticks, waits for the page to settle, stitches, and repeats until it detects the bottom (or the height cap), then finishes automatically with no further clicks.
- The stitching engine only ever stitches frames it has first confirmed are motionless (two consecutive identical grabs) — a frame caught mid-scroll-animation is dropped and re-grabbed rather than stitched, which eliminates the ghosting/duplicate-content bands that mid-motion frames used to cause on real pages with smooth-scroll or animated content.
- Scrolling back to re-read something you already captured no longer duplicates that content: the stitcher recognizes when the current view matches a region it already stitched (whole-image relocalization) and silently tracks your position instead of re-appending, then resumes normal stitching once you scroll past where you left off.
- The cursor is now excluded from matching decisions (not just from the final image) within a small halo around its position, so hovering over links/cards/tooltips while scrolling — which changes pixels near the cursor — no longer breaks alignment.
- Auto-scroll no longer takes over your mouse: wheel ticks are delivered directly to the target window without moving the cursor. (On targets that don't accept that delivery, dragging jumps to a brief flicker-and-restore of the cursor instead of parking it in the capture region for the whole session.)
- Bumped app version to 0.1.4.

## 2026-07-10
- Raised the text size upper limit from 28 to 80 (user feedback: too low for large-format annotations).
- The line width and text size steppers now support typing a value directly — click the number to edit it in place, Enter to apply, Esc to cancel; out-of-range input is clamped to the same limits the +/− buttons enforce.
- Removed the default Electron application menu (File/Edit/View/Window/Help), which had no functional use in this app; the tray menu and capture hotkey are unaffected, and F12 still opens DevTools in dev builds.
- Added onboarding/discoverability for gestures new users previously had to be told about: the empty-canvas screen now lists the capture hotkey, middle-drag/Space-drag panning, wheel zoom, and F8 ortho lock; a new "?" button (or F1) opens a full shortcuts overlay built live from the tool registry so it can't drift out of date; first-time users get a one-time toast pointing at F1.
- Bumped app version to 0.1.3.
- Added background removal (去背 tool, hotkey W) with two modes: "自動去背" samples the image border, clusters the background colors, and shows a live preview whose tolerance slider (4–96) re-tunes the result instantly without recomputing; or, with no preview open, click anywhere on the image to magic-wand that color directly — each click is its own undo step. Enter/套用 commits the preview, Esc/取消 discards it. The matte uses a bottleneck-distance flood fill (multi-source Dijkstra over green-weighted RGB distance) with smoothstep alpha falloff and edge defringing, so anti-aliased line edges don't keep a grey halo.
- Transparency now survives the whole pipeline: the scene tracks whether the base image has alpha, PNG export/copy skips the white backdrop for transparent images, and cropping a transparent image keeps it transparent.
- Undo/redo pressed while a background-removal preview is open cancels the preview first instead of corrupting the base image; capturing, opening, or pasting a new image also auto-cancels any open preview.
- The left tool rail now wraps into a second column when the window is too short to fit all 15 tools in one column — on 13-inch laptops the last few tools (pen, highlighter, balloon) previously required scrolling. Tall windows keep the original single-column look; the existing shrink tiers for shorter windows are unchanged.

## 2026-07-08
- Highlighter tool now shows a circular cursor sized to the current highlighter width (instead of the generic crosshair), so you can see the stroke's footprint before drawing; the ring scales with both width and zoom since it's drawn in world space.
- Added GD&T (geometric dimensioning & tolerancing) annotation: a feature control frame tool (形位公差框, hotkey F) and a datum feature symbol tool (基準符號, hotkey M).
- The FCF is placed with the same 3-click bent-leader gesture as the leader tool, then filled in through a structured popup editor (pick the geometric characteristic, tolerance value, Ø prefix, Ⓜ/Ⓛ modifier, and up to 3 datum references) rather than free text. Press R on a selected frame to hide/show its leader; double-click to reopen the editor.
- All 14 ISO 1101 / ASME characteristic symbols, the Ⓜ/Ⓛ modifiers, and the datum triangle are drawn as canvas vector paths (not Unicode glyphs), so they render identically on screen and in exported PNGs regardless of installed fonts.
- Datum symbol: drag from the feature edge to place the letter box (plain click drops it above the anchor); the letter auto-fills the next unused letter (I/O/Q skipped per ASME Y14.5). Placement respects ortho lock.
- Fixed the position characteristic symbol so its crosshair extends past the circle on all four sides (the correct ⊕), and gave the FCF rail icon the same treatment.
- Dev server now sends no-cache headers so edits to source files always take effect on reload — previously the browser cached ES modules, silently masking changes during Phase-1 development.
- Decluttered the left tool rail by merging related tools into flyout "combo" buttons: 半徑/直徑, 形位公差/基準符號, 文字/引線, 線性/連續標尺, and 雙/單箭頭. Clicking the main button activates its last-used sub-tool; a small corner caret opens a flyout to switch. Original hotkeys (D linear, F FCF, M datum, T text, L leader; E toggles single/double arrow) are preserved and keep the combo face in sync.
- Moved the linear chain-mode and dimension arrow-ends toggles out of the style bar and into the new rail combos.
- Standardized the hotkey badge to the bottom-left corner on all tool buttons so it never overlaps the combo caret (which owns the bottom-right).
- Fixed linear/chain dimensions flipping between horizontal and vertical while dragging an endpoint — the axis now stays fixed once the dimension is created.
- Bumped app version to 0.1.1 and added a version number display in the title bar.
- Added magnetic edge snapping when drawing, moving, or resizing rectangles — edges snap to nearby shapes' edges (and the screenshot border) within a small pixel tolerance; hold Alt to disable. Center-line snapping was tried and removed per feedback (edge-only).

## 2026-07-06
- Changed the quick-input "R" glyph button in the style bar to a right-pointing arrow (→).

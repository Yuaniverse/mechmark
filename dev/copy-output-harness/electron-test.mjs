// Isolated real renderer test; OS clipboard writes are mocked to preserve user data.
import '../../electron/main.js';
import { app, BrowserWindow } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timeout = setTimeout(() => { console.error('FAIL: timed out'); app.exit(1); }, 90000);
(async () => {
  await app.whenReady();
  let win;
  for (let i = 0; i < 100; i++) {
    win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'));
    if (win && await win.webContents.executeJavaScript('!!window.mechmark').catch(() => false)) break;
    await sleep(200);
  }
  if (!win) throw new Error('No main window');
  const run = (fn) => win.webContents.executeJavaScript(`(${fn.toString()})()`, true);
  const errors = [];
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 3) errors.push(msg); });
  const results = await run(async () => {
    const checks = [];
    const ok = (value, name) => { if (!value) throw new Error(name); checks.push(name); };
    const wait = async (pred) => {
      for (let i = 0; i < 100; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 30)); }
      throw new Error('Wait timeout');
    };
    const { scene, copyPanel, recent, app: editor } = window.mechmark;
    const io = await import('./src/io.js');
    const pngMeta = await import('./src/png-meta.js');
    const { formatBytes } = await import('./src/copy-panel.js');
    const $ = (id) => document.getElementById(id);
    ok($('btn-copy').disabled, 'empty copy disabled');
    const cv = document.createElement('canvas'); cv.width = 1600; cv.height = 1000;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1600, 1000);
    ctx.strokeStyle = '#334155'; ctx.lineWidth = 2;
    for (let x = 80; x < 1500; x += 60) { ctx.strokeRect(x, 160, 45, 650); }
    ctx.font = '26px sans-serif'; ctx.fillStyle = '#1f2430';
    ctx.fillText('MECHANICAL DRAWING / 120.00 ±0.05 mm', 80, 80);
    ctx.font = '14px sans-serif'; ctx.fillText('Small text clarity check 1234567890', 80, 110);
    window.__fixture = cv.toDataURL('image/png');
    await window.mechmark.loadImage(window.__fixture);
    await wait(() => !!copyPanel.result);
    ok(copyPanel.preset === 'original', 'new image defaults original');
    const base = scene.baseImage, before = JSON.stringify(scene.objects), undo = scene._undo.length;
    const original = await io.sceneToClipboardImage(scene);
    ok(original.width === 1600 && original.height === 1000, 'original resolution');
    ok(copyPanel.result.blob.size === original.blob.size, 'visible size matches encoded PNG');
    await recent.flush();
    const entries = await recent.list();
    ok(entries[0].copyBytes === original.blob.size, 'history flat size matches copy');
    await window.mechmark.filmstrip.refresh();
    ok(document.querySelector('.film-size').textContent.includes(formatBytes(original.blob.size)), 'history size rendered');
    $('copy-options-toggle').click();
    ok(!$('copy-options').hidden, 'arrow opens options');
    // Actual mouse input is exercised from the Electron main process below.
    window.__smallLabelRect = (() => {
      const r = document.querySelector('input[value="small"]').closest('label').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })();
    await new Promise((resolve) => setTimeout(resolve, 60));
    document.querySelector('input[value="small"]').click();
    await wait(() => copyPanel.result?.ratio === .75);
    ok(copyPanel.result.width === 1200 && copyPanel.result.height === 750, '75 percent dimensions');
    document.querySelector('input[value="smaller"]').click();
    await wait(() => copyPanel.result?.ratio === .5);
    ok(copyPanel.result.width === 800 && copyPanel.result.height === 500, '50 percent dimensions');
    const halfBytes = copyPanel.result.blob.size;
    copyPanel.setPreset('smallest');
    await wait(() => copyPanel.result?.ratio === .25);
    ok(copyPanel.result.width === 400 && copyPanel.result.height === 250, '25 percent dimensions');
    ok(copyPanel.result.blob.size < halfBytes, '25 percent bytes smaller than 50 percent');
    copyPanel.setPreset('smaller');
    await wait(() => copyPanel.result?.ratio === .5);
    ok(copyPanel.result.blob.size < original.blob.size, 'fixture bytes reduced');
    window.__sizes = { original: original.blob.size, smaller: copyPanel.result.blob.size };
    ok(scene.baseImage === base && JSON.stringify(scene.objects) === before && scene._undo.length === undo, 'compression leaves original and undo untouched');
    $('copy-preview').click();
    ok($('copy-preview-dialog').open, 'optional preview opens');
    $('copy-preview-zoom').click();
    ok($('copy-preview-image').classList.contains('actual-size'), 'actual-pixel preview');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ok(!$('copy-preview-dialog').open, 'escape closes preview');
    $('copy-panel-close').click();
    // Capture exact bytes sent to the Clipboard API without touching the OS clipboard.
    window.__copies = [];
    Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: async (items) => {
      const blob = await items[0].getType('image/png');
      const bitmap = await createImageBitmap(blob);
      window.__copies.push({ width: bitmap.width, height: bitmap.height, size: blob.size }); bitmap.close();
    } });
    $('btn-copy').click(); await wait(() => window.__copies.length === 1);
    ok(window.__copies[0].width === 800, 'copy button sends selected PNG');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));
    await wait(() => window.__copies.length === 2);
    ok(window.__copies[1].width === 800, 'Ctrl+C sends selected PNG');
    // Editable save still full-sized and restores editing metadata.
    const saved = await io.sceneToPngBlob(scene);
    const bitmap = await createImageBitmap(saved);
    ok(bitmap.width === 1600, 'save PNG is not compressed'); bitmap.close();
    ok(!!pngMeta.decodeSceneChunk(new Uint8Array(await saved.arrayBuffer())), 'save retains edit metadata');
    // Multiple async changes must not land an obsolete result.
    copyPanel.setPreset('small'); copyPanel.setPreset('smaller'); copyPanel.setPreset('original');
    await wait(() => copyPanel.result?.ratio === 1);
    ok(copyPanel.result.width === 1600, 'rapid option switches settle to latest');
    copyPanel.setPreset('smaller');
    await window.mechmark.loadImage(window.__fixture);
    await wait(() => copyPanel.result?.ratio === 1);
    ok(copyPanel.preset === 'original', 'image replacement resets compression');
    // Transparent output and out-of-image annotation bounds.
    const alpha = document.createElement('canvas'); alpha.width = 100; alpha.height = 80;
    alpha.getContext('2d').fillRect(20, 20, 20, 20);
    const alphaScene = { baseImage: alpha, imageSize: { w: 100, h: 80 }, imageHasAlpha: true, objects: [] };
    const transparent = await io.sceneToClipboardImage(alphaScene, { ratio: .5 });
    const ab = await createImageBitmap(transparent.blob);
    const probe = document.createElement('canvas'); probe.width = 50; probe.height = 40;
    probe.getContext('2d').drawImage(ab, 0, 0); ab.close();
    ok(probe.getContext('2d').getImageData(0, 0, 1, 1).data[3] === 0, 'transparent corners preserved');
    let rejected = false; try { await io.sceneToClipboardImage(scene, { ratio: 0 }); } catch { rejected = true; }
    ok(rejected, 'invalid ratio rejected');
    // Real pointer completion causes fresh measurement after an in-place edit.
    const ann = { id: 'copy-test-line', kind: 'line', a: { x: 100, y: 200 }, b: { x: 300, y: 200 }, style: { color: '#E5342B', lineWidth: 2 } };
    scene.commit(); scene.add(ann); editor.requestRender();
    await wait(() => !!copyPanel.result);
    // Object-copy shortcut remains separate from image-copy settings.
    window.__textCopies = [];
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => { window.__textCopies.push(text); } });
    editor.env.selection.set([ann.id]);
    const imageCopyCount = window.__copies.length;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }));
    ok(window.__textCopies[0] === 'mechmark/objects-v1' && window.__copies.length === imageCopyCount, 'selected annotation Ctrl+C unchanged');
    editor.selection.clear();
    $('copy-options-toggle').click();
    const undoBeforePanel = scene._undo.length;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    ok(scene._undo.length === undoBeforePanel, 'panel keyboard does not modify canvas');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ok($('copy-options').hidden && document.activeElement === $('copy-options-toggle'), 'escape closes options and restores focus');
    // Reject a copy whose scene changes while asynchronous encoding is in flight.
    const pendingCopy = copyPanel.copy();
    copyPanel.invalidate();
    ok(await pendingCopy === false && window.__copies.length === imageCopyCount, 'stale copy never reaches clipboard');
    await wait(() => !!copyPanel.result);
    const oldW = copyPanel.result.width;
    const nativeCapture = $('canvas').setPointerCapture;
    $('canvas').setPointerCapture = () => {};
    $('canvas').dispatchEvent(new PointerEvent('pointerdown', { pointerId: 999, button: 1 }));
    $('canvas').setPointerCapture = nativeCapture;
    ann.b.x = 1900;
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 999, button: 1 }));
    await wait(() => !!copyPanel.result);
    ok(copyPanel.result.width > oldW, 'drag completion invalidates image dimensions');
    copyPanel.setPreset('smaller');
    await wait(() => copyPanel.result?.ratio === .5);
    const out = await io.sceneToClipboardImage(scene);
    ok(copyPanel.result.width === Math.round(out.width / 2), 'outside annotations included before resizing');
    scene.commit(); scene.remove([ann.id]);
    await recent.flush();
    await recent.restore(entries[0].id);
    await wait(() => copyPanel.result?.ratio === 1);
    ok(copyPanel.preset === 'original', 'history restore defaults original');
    // Leave a populated settings panel for visual verification.
    $('copy-options-toggle').click();
    document.querySelector('input[value="small"]').click();
    await wait(() => copyPanel.result?.ratio === .75);
    return { checks, sizes: window.__sizes };
  });
  console.log(JSON.stringify(results, null, 2));
  // Real Electron mouse events (not element.click): prove the visible row reacts.
  await run(() => {
    window.mechmark.copyPanel.setPreset('original');
    const panel = document.getElementById('copy-options');
    if (panel.hidden) document.getElementById('copy-options-toggle').click();
    return true;
  });
  const mouseTarget = await run(() => {
    const r = document.querySelector('input[value="small"]').closest('label').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  win.webContents.sendInputEvent({ type: 'mouseDown', x: mouseTarget.x, y: mouseTarget.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: mouseTarget.x, y: mouseTarget.y, button: 'left', clickCount: 1 });
  await sleep(900);
  const mouseResult = await run(() => ({
    preset: window.mechmark.copyPanel.preset,
    checked: document.querySelector('input[value="small"]').checked,
    size: document.getElementById('copy-size').textContent,
    panelHidden: document.getElementById('copy-options').hidden,
  }));
  if (mouseResult.preset !== 'small' || !mouseResult.checked || !mouseResult.size.startsWith('縮小：約 ')) {
    throw new Error('Real mouse click did not select small: ' + JSON.stringify(mouseResult));
  }
  console.log('PASS real mouse click: ' + JSON.stringify(mouseResult));
  const screenshotDir = process.env.MECHMARK_TEST_OUTPUT;
  writeFileSync(join(screenshotDir, 'copy-panel-wide.png'), (await win.webContents.capturePage()).toPNG());
  win.setMinimumSize(600, 480); win.setSize(800, 650); await sleep(600);
  const narrow = await run(() => {
    const p = document.getElementById('copy-options').getBoundingClientRect();
    const b = document.getElementById('btn-save').getBoundingClientRect();
    return { panelFits: p.left >= 0 && p.right <= innerWidth && p.bottom <= innerHeight, saveFits: b.right <= innerWidth, width: innerWidth };
  });
  if (!narrow.panelFits || !narrow.saveFits) throw new Error('Narrow layout overflow: ' + JSON.stringify(narrow));
  writeFileSync(join(screenshotDir, 'copy-panel-narrow.png'), (await win.webContents.capturePage()).toPNG());
  console.log('PASS narrow layout: ' + JSON.stringify(narrow));
  if (errors.length) throw new Error('Renderer errors: ' + errors.join('\n'));
  console.log('PASS Electron copy UI integration');
  clearTimeout(timeout); app.exit(0);
})().catch((err) => { console.error(err.stack); clearTimeout(timeout); app.exit(1); });

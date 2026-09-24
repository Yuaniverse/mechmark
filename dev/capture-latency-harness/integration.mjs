import { app, BrowserWindow, screen } from 'electron';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import '../../electron/main.js';
import * as capture from '../../electron/capture.js';
import * as native from '../../electron/native-capture.js';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [], logs = [];
const original = console.log;
console.log = (...args) => { logs.push(args.join(' ')); original(...args); };
async function until(test, timeout = 15000) {
  const start = Date.now();
  while (!await test()) { if (Date.now() - start > timeout) throw new Error('Condition timeout'); await sleep(50); }
}
(async () => {
await app.whenReady();
let failed = false;
try {
  let main;
  await until(() => {
    main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'app://bundle/index.html');
    return main && !main.webContents.isLoading();
  });
  await sleep(5000);
  const overlays = () => BrowserWindow.getAllWindows().filter(w => w.isVisible() && w.webContents.getURL().includes('overlay.html'));
  async function start(opts = {}) {
    main.hide(); await sleep(250);
    const n = logs.length;
    await capture.startCapture(main, opts);
    await until(() => logs.slice(n).some(s => s.includes('capture ready:')));
    assert.equal(overlays().length, screen.getAllDisplays().length);
    return overlays()[0];
  }
  async function cancel(overlay) {
    await overlay.webContents.executeJavaScript('window.overlayHost.cancel()');
    await until(() => overlays().length === 0);
  }
  for (const mode of ['normal', 'scroll']) {
    const overlay = await start({ mode });
    const primary = screen.getDisplayMatching(overlay.getBounds());
    if (mode === 'normal') await overlay.webContents.executeJavaScript("window.dispatchEvent(new KeyboardEvent('keydown', {key:'l', bubbles:true}))");
    await overlay.webContents.executeJavaScript(`
      document.dispatchEvent(new MouseEvent('mousedown', {clientX:100,clientY:100,button:0,bubbles:true}));
      document.dispatchEvent(new MouseEvent('mousemove', {clientX:400,clientY:350,button:0,bubbles:true}));
      document.dispatchEvent(new MouseEvent('mouseup', {clientX:400,clientY:350,button:0,bubbles:true}));
    `);
    await until(() => overlay.webContents.executeJavaScript("document.body.classList.contains('scroll-capturing')"));
    await until(() => overlay.webContents.executeJavaScript("document.getElementById('cap-video').videoWidth > 0"));
    const video = await overlay.webContents.executeJavaScript("({w:document.getElementById('cap-video').videoWidth,h:document.getElementById('cap-video').videoHeight})");
    assert.equal(video.w, Math.round(primary.bounds.width * primary.scaleFactor));
    assert.equal(video.h, Math.round(primary.bounds.height * primary.scaleFactor));
    await until(() => overlay.webContents.executeJavaScript("parseInt(document.getElementById('st-height').textContent) > 0"));
    await cancel(overlay);
    await until(() => overlay.webContents.executeJavaScript("document.getElementById('cap-video').srcObject === null"));
    results.push({ scenario: mode === 'normal' ? 'native-to-L-scroll' : 'direct-scroll', stream: video, cancel: 'PASS' });
  }
  capture.setKeepWarmEnabled(false);
  let overlay = await start(); await cancel(overlay);
  results.push({ scenario: 'prewarm-off-cold', pass: true });
  // Interrupt OUR helper during a real in-flight read. No OS policy changes.
  main.hide(); await sleep(250);
  const n = logs.length;
  const running = capture.startCapture(main);
  const timer = setTimeout(() => native.shutdown(), 5);
  await running; clearTimeout(timer);
  await until(() => logs.slice(n).some(s => s.includes('capture ready: backend=electron')));
  overlay = overlays()[0]; assert.ok(overlay);
  await cancel(overlay);
  results.push({ scenario: 'helper-interrupted-real-fallback', pass: true });
  writeFileSync(new URL('integration-results.json', import.meta.url), JSON.stringify(results, null, 2));
  console.log('INTEGRATION PASS', JSON.stringify(results));
} catch (e) { failed = true; console.error(e); }
finally { capture.shutdownNativeCapture(); app.exit(failed ? 1 : 0); }
})();

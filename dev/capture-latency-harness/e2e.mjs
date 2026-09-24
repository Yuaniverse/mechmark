// Real-app test in an isolated userData directory (set by the caller).
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import '../../electron/main.js';
import * as capture from '../../electron/capture.js';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rows = [];
let resolvePaint;
let painted = new Set();
ipcMain.on('overlay:painted', (_event, id) => {
  painted.add(id);
  if (resolvePaint && painted.size === screen.getAllDisplays().length) resolvePaint();
});
const original = console.log;
console.log = (...args) => { const text = args.join(' '); if (text.includes('capture ready:') || text.includes('capture timing:')) rows.push(text); original(...args); };
(async () => {
await app.whenReady();
let failed = false;
try {
  let main;
  for (let i = 0; i < 100; i++) {
    main = BrowserWindow.getAllWindows().find(w => !w.webContents.getURL().includes('overlay') && w.webContents.getURL().includes('app://bundle'));
    if (main && !main.webContents.isLoading()) break;
    await sleep(100);
  }
  if (!main) throw new Error('Main window unavailable');
  await sleep(6000);
  for (const scenario of ['hidden', 'hidden-repeat', 'visible', 'idle-25s']) {
    if (scenario === 'visible') main.show(); else main.hide();
    await sleep(scenario === 'idle-25s' ? 25000 : 350);
    const t = Date.now();
    painted = new Set();
    let timeout;
    const paintComplete = new Promise((resolve, reject) => {
      resolvePaint = resolve;
      timeout = setTimeout(() => reject(new Error('No paint acknowledgement')), 15000);
    });
    try {
      await capture.startCapture(main, { hotkeyAt: t });
      await paintComplete;
    } finally { clearTimeout(timeout); resolvePaint = null; }
    await sleep(100);
    rows.push({ scenario, acknowledgedWithin: Date.now() - t });
    const overlay = BrowserWindow.getAllWindows().find(w => w.isVisible() && w.webContents.getURL().includes('overlay.html'));
    if (!overlay) throw new Error('Missing visible overlay');
    await overlay.webContents.executeJavaScript('window.overlayHost.cancel()');
    await sleep(200);
    if (BrowserWindow.getAllWindows().some(w => w.isVisible() && w.webContents.getURL().includes('overlay.html'))) throw new Error('Overlay stayed visible after cancel');
  }
  writeFileSync(fileURLToPath(new URL(`e2e-${process.env.MECHMARK_CAPTURE_BACKEND || 'windows'}.json`, import.meta.url)), JSON.stringify(rows, null, 2));
  console.log('E2E PASS', JSON.stringify(rows));
} catch (e) { console.error(e); failed = true; }
finally { capture.shutdownNativeCapture(); app.exit(failed ? 1 : 0); }
})();

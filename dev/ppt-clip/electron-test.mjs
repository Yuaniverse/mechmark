// 複製給 PPT — real Electron app, real button click, real clipboard, real PowerPoint.
// This file is the test body; start it through an entry that loads the app first
// (the app must register its app:// scheme before Electron is ready):
//   node_modules\electron\dist\electron.exe dev/ppt-clip/run-repo.mjs --user-data-dir=<temp>\mechmark-ppt-test
//   node_modules\electron\dist\electron.exe dev/ppt-clip/run-packaged.mjs --user-data-dir=<temp>\mechmark-ppt-test
// Overwrites the clipboard, needs PowerPoint. The --user-data-dir keeps the
// test away from the installed app's history.
import { app, BrowserWindow } from 'electron';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timeout = setTimeout(() => { console.error('FAIL: timed out'); app.exit(1); }, 150000);
const fail = (msg) => { throw new Error(msg); };

(async () => {
  await app.whenReady();
  const userData = app.getPath('userData');
  console.log('userData:', userData);
  if (!/mechmark-ppt-test/i.test(userData)) fail('refusing to run against the real userData — pass --user-data-dir=<temp>\\mechmark-ppt-test');
  let win;
  for (let i = 0; i < 100; i++) {
    win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'));
    if (win && await win.webContents.executeJavaScript('!!window.mechmark').catch(() => false)) break;
    await sleep(200);
  }
  if (!win) fail('No main window');
  win.show();
  const errors = [];
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 3) errors.push(msg); });
  const run = (fn) => win.webContents.executeJavaScript(`(${fn.toString()})()`, true);

  const setup = await run(async () => {
    const { scene, style, app: editor } = window.mechmark;
    const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
    const c = cv.getContext('2d'); c.fillStyle = '#f4f6f9'; c.fillRect(0, 0, 640, 360);
    c.fillStyle = '#9aa5b5'; c.fillRect(160, 120, 300, 140);
    scene.reset(); scene.setImage(cv, 640, 360, false);
    const S = (d) => style.snapshot(d), P = (x, y) => ({ x, y });
    scene.add({ kind: 'arrow', style: S(false), a: P(80, 60), b: P(160, 120) });
    scene.add({ kind: 'rect', style: S(false), x: 150, y: 110, w: 320, h: 160 });
    scene.add({ kind: 'text', style: S(false), x: 90, y: 30, text: 'Check gap', angle: 0 });
    scene.add({ kind: 'linear', style: S(true), a: P(160, 260), b: P(460, 260), axis: 'horizontal', level: 310, text: '300', extOver: null, labelT: null, arrowEnd: 'b' });
    editor.requestRender();
    const $ = (id) => document.getElementById(id);
    $('copy-options-toggle').click();
    await new Promise((r) => setTimeout(r, 300));
    const box = $('copy-office'), btn = $('copy-office-btn');
    const r = btn.getBoundingClientRect();
    return { visible: !box.hidden && r.width > 0, disabled: btn.disabled, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), n: scene.objects.length };
  });
  if (!setup.visible || setup.disabled) fail('button not usable: ' + JSON.stringify(setup));
  console.log('PASS button visible in copy panel');
  writeFileSync(join(OUT, 'copy-panel-office.png'), (await win.webContents.capturePage()).toPNG());

  // The two clipboard writers must not overlap (the later one would win silently).
  const race = await run(async () => {
    const cp = window.mechmark.copyPanel;
    const office = cp.copyForOffice();
    const png = await cp.copy();
    const officeOk = await office;
    const busyAfter = document.getElementById('btn-copy').disabled;
    return { png, officeOk, busyAfter };
  });
  if (race.png !== false || race.officeOk !== true || race.busyAfter) fail('copy during 複製給 PPT was not refused: ' + JSON.stringify(race));
  console.log('PASS PNG copy is refused while 複製給 PPT runs');

  // Real mouse click on the button (coordinates re-read after the window settled).
  await sleep(800);
  const at = await run(() => {
    const p = document.getElementById('copy-options');
    if (p.hidden) document.getElementById('copy-options-toggle').click();
    const r = document.getElementById('copy-office-btn').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  win.webContents.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y });
  win.webContents.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  let after;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    after = await run(() => ({ toast: document.getElementById('toast').textContent, panelHidden: document.getElementById('copy-options').hidden }));
    if (after.toast.includes('PPT')) break;
  }
  console.log('after click:', JSON.stringify(after));
  if (!after.toast.startsWith('已複製給 PPT')) fail('no success toast');
  if (!after.panelHidden) fail('panel did not close');
  console.log('PASS click copies and closes the panel');

  const ps = execFileSync('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(HERE, 'paste-check.ps1'),
    '-SavePptx', join(OUT, 'electron-pasted.pptx')], { encoding: 'utf8' });
  console.log(ps);
  if (!ps.includes('clipboard formats: Art::GVML ClipFormat')) fail('clipboard does not hold the Office format');
  if (!ps.includes('pasted top-level shapes: 1') || !ps.includes("name='MechMark'")) fail('PowerPoint did not paste one MechMark group');
  console.log('PASS PowerPoint pastes the copied shapes');
  if (errors.length) fail('Renderer errors: ' + errors.join('\n'));
  console.log('PASS Electron 複製給 PPT');
  clearTimeout(timeout); app.exit(0);
})().catch((err) => { console.error('FAIL:', err.stack || err); clearTimeout(timeout); app.exit(1); });

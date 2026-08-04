// Browser-build degradation smoke test for the recent-capture history.
//
// The history feature is Electron-only (it needs window.mechmarkHost.recent).
// The Phase 1 browser build must therefore behave exactly as it did before the
// feature existed: no thrown module, no console errors, the filmstrip fully
// hidden, and — critically — the canvas NOT shortened by a zero-height strip.
//
// Runs headless Edge/Chrome against `node tools/devserver.js` and drives it
// over CDP (Node 24 ships a global WebSocket, so this needs no dependencies).
//
// Process hygiene: the browser gets its OWN mkdtemp --user-data-dir, and
// cleanup only ever kills PIDs we spawned ourselves (walking the tree via
// ParentProcessId). Never by image name — the user has their own browser and
// node processes running.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const PORT = 5199;              // off the default 5174 so a dev server already running isn't disturbed
const DEBUG_PORT = 9444;
const results = [];
const rendererErrors = [];
const consoleErrors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? ` -- ${detail}` : ''}`);
};

const BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

// Kill a process subtree strictly by PID. Mirrors dev/recent-e2e's cleanup:
// Chromium is multi-process and force-killing the root orphans its children.
function killTree(rootPid) {
  const ps = `
    # NOTE: do not name the loop variable $pid — that is a read-only automatic
    # variable holding THIS PowerShell session's own process id. Assigning to
    # it fails, the tree walk silently collapses, and the helper ends up trying
    # to kill itself while the real browser children survive as orphans.
    $ids = New-Object System.Collections.Generic.List[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $queue.Enqueue(${rootPid})
    while ($queue.Count -gt 0) {
      $procId = $queue.Dequeue()
      if ($ids.Contains($procId)) { continue }
      $ids.Add($procId)
      Get-CimInstance Win32_Process -Filter "ParentProcessId=$procId" -ErrorAction SilentlyContinue |
        ForEach-Object { $queue.Enqueue([int]$_.ProcessId) }
    }
    foreach ($procId in $ids) { try { Stop-Process -Id $procId -Force -ErrorAction Stop } catch {} }
    Write-Output ($ids -join ',')
  `;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
    console.log(`[info] killed pid tree: ${out.trim()}`);
  } catch (err) {
    console.log(`[warn] killTree(${rootPid}) failed: ${err.message}`);
  }
}

let server = null, browser = null, cdp = null, profileDir = null, exitCode = 0;

try {
  const browserPath = BROWSERS.find((p) => existsSync(p));
  if (!browserPath) throw new Error(`no Chrome/Edge found; looked in:\n  ${BROWSERS.join('\n  ')}`);
  console.log(`[info] browser = ${browserPath}`);

  server = spawn(process.execPath, [join(ROOT, 'tools', 'devserver.js')], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
  });
  console.log(`[info] devserver pid=${server.pid} on :${PORT}`);

  profileDir = mkdtempSync(join(tmpdir(), 'mechmark-browser-smoke-'));
  browser = spawn(browserPath, [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    `http://localhost:${PORT}/index.html`,
  ], { stdio: 'ignore' });
  console.log(`[info] browser pid=${browser.pid}, profile=${profileDir}`);

  // Wait for the devtools target for our page.
  let wsUrl = null;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      wsUrl = targets.find((t) => t.type === 'page' && String(t.url).includes('index.html'))?.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
  }
  if (!wsUrl) throw new Error('devtools target for index.html never appeared');
  console.log('[info] attached to page target');

  cdp = new WebSocket(wsUrl);
  await new Promise((res, rej) => { cdp.onopen = res; cdp.onerror = rej; });

  let msgId = 0;
  const waiting = new Map();
  cdp.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') rendererErrors.push(m.params.exceptionDetails?.text || 'exception');
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args?.map((a) => a.value ?? a.description).join(' '));
    }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++msgId;
    waiting.set(id, res);
    cdp.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'eval threw');
    return r.result?.result?.value;
  };

  await send('Runtime.enable');
  // The page may have loaded before we attached; reload so exceptionThrown
  // covers module evaluation too.
  await send('Page.enable');
  await send('Page.reload');
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (await evalJs(`!!(window.mechmark && window.mechmark.recent)`).catch(() => false)) break;
  }

  // ---- 1. Genuinely the browser build (no host bridge) ----
  {
    const host = await evalJs(`typeof window.mechmarkHost`);
    record('1. no Electron host bridge present', host === 'undefined', `typeof mechmarkHost=${host}`);
  }

  // ---- 2. History API degrades safely ----
  {
    const avail = await evalJs(`window.mechmark.recent.available`);
    const list = await evalJs(`(async () => await window.mechmark.recent.list())()`);
    const thumb = await evalJs(`(async () => await window.mechmark.recent.thumb('x'))()`);
    await evalJs(`(async () => { await window.mechmark.recent.flush(); return true; })()`);
    const curId = await evalJs(`window.mechmark.recent.currentId`);
    const ok = avail === false && Array.isArray(list) && list.length === 0
      && (thumb === null || thumb === undefined) && (curId === null || curId === undefined);
    record('2. recent API no-ops safely (available=false, list=[], thumb=null, flush ok)', ok,
      `available=${avail}, list=${JSON.stringify(list)}, thumb=${thumb}, currentId=${curId}`);
  }

  // ---- 3. Filmstrip fully hidden ----
  {
    const hidden = await evalJs(`document.getElementById('filmstrip').hidden`);
    const display = await evalJs(`getComputedStyle(document.getElementById('filmstrip')).display`);
    record('3. filmstrip hidden (attribute + computed display:none)', hidden === true && display === 'none',
      `hidden=${hidden}, display=${display}`);
  }

  // ---- 4. Canvas keeps the full stage height (strip steals nothing) ----
  {
    const delta = await evalJs(`(() => {
      const wrap = document.getElementById('canvas-wrap').getBoundingClientRect();
      const stage = document.querySelector('.stage').getBoundingClientRect();
      return Math.abs(wrap.height - stage.height);
    })()`);
    record('4. canvas-wrap still fills .stage (no height stolen)', delta < 1, `|Δheight|=${delta}`);
  }

  // ---- 5. Normal image loading unaffected ----
  {
    await evalJs(`window.__mkImg = (w, h, c) => { const cv = document.createElement('canvas');
      cv.width = w; cv.height = h; const x = cv.getContext('2d'); x.fillStyle = c; x.fillRect(0,0,w,h);
      return cv.toDataURL('image/png'); }; true;`);
    await evalJs(`(async () => { await window.mechmark.loadImage(window.__mkImg(320, 240, '#0a0')); return true; })()`);
    const size = await evalJs(`JSON.stringify(window.mechmark.scene.imageSize)`);
    record('5. loadImage still works with history disabled', size === '{"w":320,"h":240}', `imageSize=${size}`);
  }

  // ---- 6. F2 is inert, not a crash ----
  {
    await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })); true;`);
    await sleep(150);
    const collapsed = await evalJs(`document.getElementById('filmstrip').classList.contains('collapsed')`);
    record('6. F2 is a safe no-op in the browser build', collapsed === false, `collapsed=${collapsed}`);
  }

  await sleep(400);

  // ---- 7. No exceptions / console errors across the whole run ----
  {
    const ok = rendererErrors.length === 0 && consoleErrors.length === 0;
    record('7. no page exceptions / console.error', ok,
      `exceptions=${rendererErrors.length}, consoleErrors=${consoleErrors.length}`);
    for (const e of rendererErrors) console.log('  [exception]', e);
    for (const e of consoleErrors) console.log('  [console.error]', e);
  }
} catch (err) {
  console.error('[fatal]', err.stack || err.message || err);
  exitCode = 1;
} finally {
  if (cdp) { try { cdp.close(); } catch { /* best-effort */ } }
  if (browser?.pid) killTree(browser.pid);
  if (server?.pid) killTree(server.pid);
  if (profileDir) { try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n===== Summary =====\n${passed}/${results.length} passed`);
if (passed !== results.length || !results.length) exitCode = 1;
process.exit(exitCode);

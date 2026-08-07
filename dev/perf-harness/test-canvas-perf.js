// MechMark canvas-engine performance baseline.
//
// Runs the real web app in headless Chrome/Edge and measures synchronous
// main-thread costs for large rectangle scenes:
//   - App.hitTest() worst-case miss (full reverse scan)
//   - idle pointermove dispatch
//   - rectangle-drag pointermove with magnetic snap (full bounds scan)
//   - App._render() with the real CanvasRenderingContext2D
//
// Process hygiene: Chromium always gets a fresh --user-data-dir. Cleanup
// enumerates only descendants of PIDs spawned here and calls Stop-Process -Id;
// it never kills by process/image name.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { cpus, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.find((item) => item.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
}

const counts = arg('counts', '1000,5000,10000').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
const samples = Number(arg('samples', '7'));
const port = Number(arg('port', '5207'));
const debugPort = Number(arg('debug-port', '9457'));
const requestedBrowser = arg('browser', '');

if (!counts.length || !Number.isInteger(samples) || samples < 3) {
  throw new Error('usage: --counts=1000,5000,10000 --samples=7 (samples must be >= 3)');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stopPidTree(rootPid) {
  if (!rootPid) return;
  const script = `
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
    foreach ($procId in $ids) {
      try { Stop-Process -Id $procId -Force -ErrorAction Stop } catch {}
    }
    Write-Output ($ids -join ',')
  `;
  try {
    const stopped = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
    console.log(`[cleanup] Stop-Process exact PIDs: ${stopped || rootPid}`);
  } catch (error) {
    console.warn(`[cleanup] unable to stop PID tree rooted at ${rootPid}: ${error.message}`);
  }
}

async function waitForPageTarget() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json`);
      const targets = await response.json();
      const target = targets.find((item) => item.type === 'page' && String(item.url).includes('index.html'));
      if (target?.webSocketDebuggerUrl) return target;
    } catch { /* server/browser not ready yet */ }
    await sleep(250);
  }
  throw new Error('timed out waiting for browser DevTools target');
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let nextId = 1;
    const timeout = setTimeout(() => reject(new Error('CDP connection timeout')), 15000);
    const api = {
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { try { ws.close(); } catch { /* best effort */ } },
    };
    ws.addEventListener('open', () => { clearTimeout(timeout); resolve(api); });
    ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('CDP WebSocket error')); });
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message.id || !pending.has(message.id)) return;
      const { res, rej } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) rej(new Error(message.error.message)); else res(message.result);
    });
  });
}

const browserPath = requestedBrowser || BROWSERS.find(existsSync);
if (!browserPath || !existsSync(browserPath)) throw new Error(`browser not found: ${browserPath || BROWSERS.join(', ')}`);

const profileDir = mkdtempSync(join(tmpdir(), 'mechmark-perf-profile-'));
let server;
let browser;
let cdp;

try {
  server = spawn(process.execPath, [join(ROOT, 'tools', 'devserver.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });
  console.log(`[env] devserver PID=${server.pid}, port=${port}`);

  browser = spawn(browserPath, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,850',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `http://127.0.0.1:${port}/index.html`,
  ], { stdio: 'ignore' });
  console.log(`[env] browser PID=${browser.pid}, profile=${profileDir}`);

  const target = await waitForPageTarget();
  cdp = await connectCdp(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  const version = await cdp.send('Browser.getVersion');

  // Chrome may replace its initial execution context once after the target is
  // discoverable. Short retries survive that normal startup navigation.
  let ready = false;
  for (let attempt = 0; attempt < 120 && !ready; attempt++) {
    try {
      const probe = await cdp.send('Runtime.evaluate', {
        expression: `!!(window.mechmark?.app && window.mechmark?.scene && document.getElementById('canvas'))`,
        returnByValue: true,
      });
      ready = probe.result?.value === true;
    } catch { /* execution context changed; retry */ }
    if (!ready) await sleep(100);
  }
  if (!ready) throw new Error('MechMark app did not initialize');

  const expression = `(async () => {
    const counts = ${JSON.stringify(counts)};
    const sampleCount = ${samples};
    const { app, scene } = window.mechmark;
    const canvas = document.getElementById('canvas');
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const style = {
      lineWidth: 2, textSize: 14, color: '#e5342b', lineStyle: 'solid',
      fillColor: null, fillAlpha: 1, dimArrowEnds: 'both',
    };
    const stats = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      const pick = (fraction) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
      return {
        median: pick(0.5), p95: pick(0.95), min: sorted[0], max: sorted.at(-1), samples: sorted.length,
      };
    };
    const batch = (fn, iterations, repeats = sampleCount) => {
      for (let i = 0; i < Math.min(iterations, 20); i++) fn(i);
      const values = [];
      for (let sample = 0; sample < repeats; sample++) {
        const start = performance.now();
        for (let i = 0; i < iterations; i++) fn(i);
        values.push((performance.now() - start) / iterations);
      }
      return stats(values);
    };
    const pointer = (type, x, y, extra = {}) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: y,
      shiftKey: false, altKey: false, ...extra,
    }));

    const results = [];
    for (const count of counts) {
      const objects = Array.from({ length: count }, (_, index) => ({
        id: 'perf-' + index,
        kind: 'rect',
        style: { ...style },
        x: 20 + (index % 100) * 14,
        y: 20 + Math.floor(index / 100) * 14,
        w: 8,
        h: 8,
      }));
      scene.setObjects(objects);
      app.env.selection.clear();
      app.setTool('select');
      await nextFrame();
      await nextFrame();

      const hitIterations = Math.max(20, Math.floor(200000 / count));
      const hitTestMiss = batch(() => app.hitTest({ x: -1000, y: -1000 }), hitIterations);

      app.setTool('select');
      const idlePointermove = batch((i) => pointer('pointermove', 400 + (i % 17), 300 + (i % 13)), 3000);

      app.setTool('rect');
      pointer('pointerdown', 160, 160);
      const snapIterations = Math.max(15, Math.floor(60000 / count));
      const snapPointermove = batch((i) => pointer('pointermove', 300 + (i % 11), 260 + (i % 7)), snapIterations);
      app.setTool('select');

      app._render();
      const renderValues = [];
      const renderRepeats = Math.max(5, sampleCount);
      for (let i = 0; i < renderRepeats; i++) {
        const start = performance.now();
        app._render();
        renderValues.push(performance.now() - start);
      }

      results.push({
        count,
        iterations: { hitTestMiss: hitIterations, idlePointermove: 3000, snapPointermove: snapIterations, renderFrame: renderRepeats },
        msPerOperation: {
          hitTestMiss,
          idlePointermove,
          snapPointermove,
          renderFrame: stats(renderValues),
        },
      });
      await nextFrame();
    }
    scene.reset();
    return {
      canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight },
      devicePixelRatio: window.devicePixelRatio,
      userAgent: navigator.userAgent,
      results,
    };
  })()`;

  const measured = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (measured.exceptionDetails) {
    throw new Error(measured.exceptionDetails.exception?.description || measured.exceptionDetails.text || 'benchmark failed');
  }
  const report = measured.result.value;

  console.log(`[env] browser=${version.product}`);
  console.log(`[env] node=${process.version}, os=${platform()} ${release()}`);
  console.log(`[env] cpu=${cpus()[0]?.model || 'unknown'}, logicalCpus=${cpus().length}`);
  console.log(`[env] canvas=${report.canvas.width}x${report.canvas.height}, css=${report.canvas.clientWidth}x${report.canvas.clientHeight}, dpr=${report.devicePixelRatio}`);
  console.log('');
  console.log('objects  hitTest miss ms/op  idle move ms/op  snap move ms/op  render ms/frame');
  for (const row of report.results) {
    const m = row.msPerOperation;
    console.log(
      `${String(row.count).padStart(7)}  ${m.hitTestMiss.median.toFixed(4).padStart(18)}  ` +
      `${m.idlePointermove.median.toFixed(4).padStart(15)}  ${m.snapPointermove.median.toFixed(4).padStart(15)}  ` +
      `${m.renderFrame.median.toFixed(3).padStart(15)}`,
    );
  }
  console.log('');
  console.log('RESULT_JSON ' + JSON.stringify({
    generatedAt: new Date().toISOString(),
    environment: {
      browser: version.product,
      node: process.version,
      os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model || 'unknown',
      logicalCpus: cpus().length,
      canvas: report.canvas,
      devicePixelRatio: report.devicePixelRatio,
    },
    ...report,
  }));
} finally {
  cdp?.close();
  stopPidTree(browser?.pid);
  stopPidTree(server?.pid);
  await sleep(300);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch (error) {
    console.warn(`[cleanup] profile removal deferred/failed: ${error.message}`);
  }
}

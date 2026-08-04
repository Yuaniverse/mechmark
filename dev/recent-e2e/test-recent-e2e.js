// ===== Real Electron E2E test for the "recent screenshot history" feature =====
// Zero-dependency: drives the packaged Electron renderer over the Chrome
// DevTools Protocol using Node 24's native WebSocket + fetch. Spawns a
// throwaway Electron instance with an isolated MECHMARK_USER_DATA so it can
// never touch a real installed MechMark's userData.
//
// Safety rules (do not relax these):
//   - MECHMARK_USER_DATA always points at a freshly created temp dir.
//   - Cleanup ONLY ever calls `Stop-Process -Id <pid>` on the exact PID this
//     script spawned — never taskkill /IM, never Stop-Process -Name.
//   - The temp userData dir is removed at the end (best-effort).
//
// Usage: node dev/recent-e2e/test-recent-e2e.js

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(__dirname, '..', '..');
const DEBUG_PORT = 9333;

const results = []; // { name, pass, detail }
const rendererErrors = []; // exceptionThrown events
const rendererConsoleErrors = []; // consoleAPICalled with type 'error'

function record(name, pass, detail) {
  results.push({ name, pass, detail });
  const tag = pass ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${name}${detail ? ' -- ' + detail : ''}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && typeof t.url === 'string' && t.url.includes('index.html'));
        if (page && page.webSocketDebuggerUrl) return page;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for Electron devtools target on port ${port}${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 15000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(api); });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('CDP WebSocket error: ' + (e.message || e))); });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method) {
        api._dispatchEvent(msg.method, msg.params);
      }
    });
    const eventListeners = new Map();
    const api = {
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      on(method, fn) {
        if (!eventListeners.has(method)) eventListeners.set(method, new Set());
        eventListeners.get(method).add(fn);
      },
      _dispatchEvent(method, params) {
        const set = eventListeners.get(method);
        if (set) for (const fn of set) { try { fn(params); } catch { /* listener bug must not break the socket */ } }
      },
      close() { try { ws.close(); } catch { /* best-effort */ } },
    };
  });
}

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mechmark-e2e-'));
  console.log(`[info] MECHMARK_USER_DATA = ${tmpDir}`);
  console.log(`[info] electron binary = ${electronPath}`);

  let child = null;
  let cdp = null;
  let exitCode = 0;

  try {
    child = spawn(electronPath, ['.', `--remote-debugging-port=${DEBUG_PORT}`], {
      cwd: ROOT,
      env: { ...process.env, MECHMARK_USER_DATA: tmpDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    console.log(`[info] spawned electron.exe pid=${pid}`);

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
    child.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    child.on('exit', (code, signal) => {
      console.log(`[info] electron process exited early: code=${code} signal=${signal}`);
    });

    const target = await waitForTarget(DEBUG_PORT, 30000);
    console.log(`[info] found devtools target: ${target.url}`);

    cdp = await connectCdp(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    cdp.on('Runtime.exceptionThrown', (params) => {
      rendererErrors.push(params);
      const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || JSON.stringify(params);
      console.log(`[renderer-exception] ${desc}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        rendererConsoleErrors.push({ text, raw: params });
        console.log(`[renderer-console-error] ${text}`);
      }
    });

    async function evalJs(expression) {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        // Let async/await + top-level errors surface as exceptionDetails
        // rather than as unhandled promise rejections we'd never see.
      });
      if (result.exceptionDetails) {
        const ex = result.exceptionDetails;
        const desc = ex.exception?.description || ex.text || JSON.stringify(ex);
        throw new Error(`Runtime.evaluate threw: ${desc}`);
      }
      return result.result?.value;
    }

    // Poll until main.js has finished its synchronous module-eval and exposed
    // window.mechmark / window.mechmarkHost. A fixed sleep proved flaky (the
    // devtools target can accept connections and answer Runtime.evaluate
    // before the page's own <script type="module"> has run to completion).
    {
      const deadline = Date.now() + 15000;
      let ready = false;
      while (Date.now() < deadline) {
        ready = await evalJs(`!!(window.mechmark && window.mechmarkHost)`);
        if (ready) break;
        await sleep(200);
      }
      if (!ready) throw new Error('window.mechmark / window.mechmarkHost never became available within 15s');
    }

    // Install the test-image helper.
    await evalJs(`
      window.__mkImg = (w, h, color) => {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const x = c.getContext('2d');
        x.fillStyle = color;
        x.fillRect(0, 0, w, h);
        return c.toDataURL('image/png');
      };
      true;
    `);

    // ---- 1. Bridge available ----
    {
      const avail = await evalJs(`window.mechmark?.recent?.available === true`);
      const filmstripHidden = await evalJs(`document.getElementById('filmstrip')?.hidden`);
      record('1. bridge available (recent.available===true, #filmstrip not hidden)', avail === true && filmstripHidden === false,
        `recent.available=${avail}, filmstrip.hidden=${filmstripHidden}`);
    }

    // ---- 2. First entry created via loadImage ----
    await evalJs(`window.mechmark.loadImage(window.__mkImg(400, 300, '#c00'))`);
    let firstId = null;
    {
      const deadline = Date.now() + 8000;
      let list = [];
      while (Date.now() < deadline) {
        list = await evalJs(`(async () => (await window.mechmark.recent.list()))()`);
        if (Array.isArray(list) && list.length === 1) break;
        await sleep(250);
      }
      const ok = Array.isArray(list) && list.length === 1;
      let detail = `list.length=${list?.length}`;
      let dimsOk = false, countOk = false;
      if (ok) {
        firstId = list[0].id;
        dimsOk = list[0].w === 400 && list[0].h === 300;
        countOk = list[0].objectCount === 0;
        detail += `, w=${list[0].w}, h=${list[0].h}, objectCount=${list[0].objectCount}, id=${firstId}`;
      }
      record('2. first entry created (length 1, w=400 h=300 objectCount=0)', ok && dimsOk && countOk, detail);
    }

    // ---- 3. Disk files for the first entry ----
    if (firstId) {
      const recentDir = join(tmpDir, 'recent');
      const pngPath = join(recentDir, `${firstId}.png`);
      const thumbPath = join(recentDir, `${firstId}.thumb.png`);
      const origPath = join(recentDir, `${firstId}.orig.png`);
      const indexPath = join(recentDir, 'index.json');
      const sizes = {};
      let allOk = true;
      let detail = '';
      for (const [label, p] of [['png', pngPath], ['thumb', thumbPath], ['orig', origPath]]) {
        try {
          const st = statSync(p);
          sizes[label] = st.size;
          if (!(st.size > 0)) allOk = false;
        } catch (err) {
          allOk = false;
          sizes[label] = `MISSING (${err.message})`;
        }
      }
      let idxEntries = null;
      let idxOk = false;
      try {
        const raw = readFileSync(indexPath, 'utf8');
        const parsed = JSON.parse(raw);
        idxEntries = Array.isArray(parsed.entries) ? parsed.entries.length : null;
        idxOk = idxEntries === 1;
      } catch (err) {
        idxOk = false;
        detail += ` index.json error: ${err.message};`;
      }
      detail = `png=${sizes.png}, thumb=${sizes.thumb}, orig=${sizes.orig}, index.entries=${idxEntries}` + detail;
      record('3. disk files exist (.png/.thumb.png/.orig.png >0 bytes, index.json parses w/ 1 entry)', allOk && idxOk, detail);
    } else {
      record('3. disk files exist', false, 'skipped: no firstId from step 2');
    }

    // ---- 4. Annotate then autosave picks up objectCount ----
    await evalJs(`
      const s = window.mechmark.scene;
      s.commit();
      s.add({ kind:'rect', style:{ lineWidth:2, color:'#f00', lineStyle:'solid', fillColor:null, fillAlpha:0 }, x:10, y:10, w:100, h:60 });
      true;
    `);
    {
      const deadline = Date.now() + 8000;
      let entry = null;
      while (Date.now() < deadline) {
        const list = await evalJs(`(async () => (await window.mechmark.recent.list()))()`);
        entry = (list || []).find((e) => e.id === firstId);
        if (entry && entry.objectCount === 1) break;
        await sleep(250);
      }
      const ok = !!entry && entry.objectCount === 1;
      record('4. annotate -> autosave sets objectCount=1', ok, `entry=${JSON.stringify(entry)}`);
    }

    // ---- 5. Second entry ----
    await evalJs(`window.mechmark.loadImage(window.__mkImg(200, 150, '#00c'))`);
    let secondId = null;
    {
      const deadline = Date.now() + 8000;
      let list = [];
      while (Date.now() < deadline) {
        list = await evalJs(`(async () => (await window.mechmark.recent.list()))()`);
        if (Array.isArray(list) && list.length === 2) break;
        await sleep(250);
      }
      const ok = Array.isArray(list) && list.length === 2;
      let detail = `list.length=${list?.length}`;
      let widthOk = false;
      if (ok) {
        const newEntry = list.find((e) => e.id !== firstId);
        secondId = newEntry?.id;
        widthOk = newEntry?.w === 200;
        detail += `, newEntry.w=${newEntry?.w}, id=${secondId}`;
      }
      record('5. second entry created (list length 2, new w=200)', ok && widthOk, detail);
    }

    // ---- 6. Restoring the first entry flushes the current one first ----
    {
      const restoreOk = await evalJs(`(async () => await window.mechmark.recent.restore(${JSON.stringify(firstId)}))()`);
      const objCount = await evalJs(`window.mechmark.scene.objects.length`);
      const imgW = await evalJs(`window.mechmark.scene.imageSize?.w`);
      const curId = await evalJs(`window.mechmark.recent.currentId`);
      const ok = restoreOk === true && objCount === 1 && imgW === 400 && curId === firstId;
      record('6. restore(firstId) brings back the rect + 400px image, currentId===firstId', ok,
        `restoreOk=${restoreOk}, objects.length=${objCount}, imageSize.w=${imgW}, currentId=${curId} (expected ${firstId})`);
    }

    // ---- 7. Filmstrip DOM ----
    // recent.restore()'s onChanged -> filmstrip refresh() is async (refresh()
    // itself does an await recent.list() IPC round-trip), so the DOM may not
    // have converged yet the instant restore() resolves. Poll instead of
    // asserting immediately.
    {
      const deadline = Date.now() + 3000;
      let itemCount = null, activeId = null, countText = null, domIds = null;
      let ok = false;
      while (Date.now() < deadline) {
        itemCount = await evalJs(`document.querySelectorAll('#filmstrip-track .film-item').length`);
        activeId = await evalJs(`document.querySelector('#filmstrip-track .film-item.active')?.dataset.id`);
        countText = await evalJs(`document.getElementById('filmstrip-count')?.textContent`);
        ok = itemCount === 2 && activeId === firstId && countText === '2';
        if (ok) break;
        await sleep(100);
      }
      if (!ok) {
        domIds = await evalJs(`Array.from(document.querySelectorAll('#filmstrip-track .film-item')).map(n => n.dataset.id)`);
      }
      record('7. filmstrip DOM (2 items, active=firstId, count text="2")', ok,
        `itemCount=${itemCount}, activeId=${activeId} (expected ${firstId}), countText=${countText}` +
        (domIds ? `, domIds=${JSON.stringify(domIds)}` : ''));
    }

    // ---- 8. Loading the orig screenshot creates a new entry ----
    {
      const restoreOk = await evalJs(`(async () => await window.mechmark.recent.restore(${JSON.stringify(firstId)}, 'orig'))()`);
      const objCount = await evalJs(`window.mechmark.scene.objects.length`);
      const imgW = await evalJs(`window.mechmark.scene.imageSize?.w`);
      let list = [];
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        list = await evalJs(`(async () => (await window.mechmark.recent.list()))()`);
        if (Array.isArray(list) && list.length === 3) break;
        await sleep(250);
      }
      const firstEntryAfter = (list || []).find((e) => e.id === firstId);
      const ok = restoreOk === true && objCount === 0 && imgW === 400 && Array.isArray(list) && list.length === 3
        && firstEntryAfter && firstEntryAfter.objectCount === 1;
      record('8. restore(firstId, "orig") -> new blank entry, list length 3, firstId objectCount still 1', ok,
        `restoreOk=${restoreOk}, objects.length=${objCount}, imageSize.w=${imgW}, list.length=${list?.length}, firstEntry.objectCount=${firstEntryAfter?.objectCount}`);
    }

    // ---- 9. F2 collapse via API ----
    {
      const before = await evalJs(`document.getElementById('filmstrip').classList.contains('collapsed')`);
      await evalJs(`window.mechmark.filmstrip.toggle(); true;`);
      const after = await evalJs(`document.getElementById('filmstrip').classList.contains('collapsed')`);
      const lsVal = await evalJs(`localStorage.getItem('mechmark.filmstrip.collapsed')`);
      const ok = before === false && after === true && lsVal === '1';
      record('9. filmstrip.toggle() collapses + persists to localStorage', ok,
        `before=${before}, after=${after}, localStorage=${lsVal}`);
    }

    // ---- 11. Item context menu opens with the four expected actions ----
    // Re-expand first: the collapsed track from check 9 hides its rows, and a
    // hidden row can't receive a contextmenu event.
    {
      await evalJs(`window.mechmark.filmstrip.setCollapsed(false); true;`);
      await sleep(150);
      const labels = await evalJs(`(() => {
        const item = document.querySelector('#filmstrip-track .film-item');
        if (!item) return 'no-item';
        const r = item.getBoundingClientRect();
        item.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5,
        }));
        return 'dispatched';
      })()`);
      // The handler awaits recent.list() before rendering, so poll for it.
      let menuLabels = [];
      for (let i = 0; i < 20; i++) {
        menuLabels = await evalJs(`Array.from(document.querySelectorAll('.film-menu button')).map(b => b.textContent)`);
        if (menuLabels.length) break;
        await sleep(100);
      }
      const expected = ['載入含標註', '載入原始截圖', '釘選', '刪除'];
      const ok = labels === 'dispatched' && JSON.stringify(menuLabels) === JSON.stringify(expected);
      record('11. item context menu shows the 4 expected actions', ok,
        `dispatch=${labels}, labels=${JSON.stringify(menuLabels)}`);
      // Esc must close it, and must not leave the node behind.
      await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true;`);
      await sleep(100);
      const closed = await evalJs(`document.querySelectorAll('.film-menu').length === 0`);
      record('11b. Esc closes the context menu', closed === true, `remaining=${!closed}`);
    }

    // ---- 12. "..." settings menu changes the kept-entry limit ----
    {
      const btnVisible = await evalJs(`document.getElementById('filmstrip-menu-btn')?.hidden === false`);
      await evalJs(`document.getElementById('filmstrip-menu-btn').click(); true;`);
      let labels = [];
      for (let i = 0; i < 20; i++) {
        labels = await evalJs(`Array.from(document.querySelectorAll('.film-menu button')).map(b => b.textContent)`);
        if (labels.length) break;
        await sleep(100);
      }
      const activeLabel = await evalJs(`document.querySelector('.film-menu button.active')?.textContent`);
      // Pick "保留 10 張" and confirm it round-trips through the IPC setter.
      await evalJs(`Array.from(document.querySelectorAll('.film-menu button')).find(b => b.textContent === '保留 10 張')?.click(); true;`);
      await sleep(200);
      const newLimit = await evalJs(`(async () => await window.mechmarkHost.recent.getLimit())()`);
      const ok = btnVisible === true
        && JSON.stringify(labels) === JSON.stringify(['保留 10 張', '保留 20 張', '保留 50 張'])
        && activeLabel === '保留 20 張'
        && newLimit === 10;
      record('12. "..." menu lists 10/20/50, marks current, and setLimit persists', ok,
        `btnVisible=${btnVisible}, labels=${JSON.stringify(labels)}, active=${activeLabel}, newLimit=${newLimit}`);
    }

    // ---- 13. Rapid switching must not leave a row stuck in .loading ----
    // Regression: activate() used to add .loading and never remove it. Since
    // rows are cached and reused across refreshes, the stale class survived
    // every later render, leaving that row permanently dimmed with a wait
    // cursor even though switching still worked.
    {
      // Click through the strip fast, without waiting for each restore.
      await evalJs(`(() => {
        const items = Array.from(document.querySelectorAll('#filmstrip-track .film-item'));
        for (let i = 0; i < 3; i++) for (const it of items) it.click();
        return items.length;
      })()`);
      // Wait for things to settle, then assert nothing is left loading.
      let stuck = -1, busyAttr = -1;
      for (let i = 0; i < 30; i++) {
        await sleep(200);
        stuck = await evalJs(`document.querySelectorAll('#filmstrip-track .film-item.loading').length`);
        busyAttr = await evalJs(`document.querySelectorAll('#filmstrip-track .film-item[aria-busy="true"]').length`);
        if (stuck === 0 && busyAttr === 0) break;
      }
      record('13. rapid switching leaves no row stuck in .loading', stuck === 0 && busyAttr === 0,
        `loadingRows=${stuck}, ariaBusyRows=${busyAttr}`);
    }

    // Let any trailing debounced autosave / console activity settle before
    // the final no-exceptions check.
    await sleep(500);

    // ---- 10. No renderer exceptions / console errors across the whole run ----
    {
      const ok = rendererErrors.length === 0 && rendererConsoleErrors.length === 0;
      record('10. no renderer exceptions / console.error during the run', ok,
        `exceptions=${rendererErrors.length}, consoleErrors=${rendererConsoleErrors.length}`);
      if (!ok) {
        for (const e of rendererErrors) {
          console.log('  [exceptionThrown]', JSON.stringify(e));
        }
        for (const e of rendererConsoleErrors) {
          console.log('  [console.error]', e.text);
        }
      }
    }
  } catch (err) {
    console.error('[fatal] E2E script error:', err.stack || err.message || err);
    exitCode = 1;
  } finally {
    if (cdp) { try { cdp.close(); } catch { /* best-effort */ } }
    if (child && child.pid) {
      // Electron is multi-process (browser + renderer + GPU + utility, each
      // its own electron.exe on Windows). Killing only the root PID leaves
      // its children orphaned (Stop-Process -Force does not kill descendants).
      // Walk the process tree from our OWN spawned root PID via
      // ParentProcessId (never by name/image) and Stop-Process -Id each one
      // individually — still fully PID-scoped, just for the whole subtree we
      // ourselves spawned.
      console.log(`[info] cleaning up process tree rooted at pid=${child.pid}`);
      const killTreeScript = `
        $root = ${child.pid}
        $all = New-Object System.Collections.Generic.List[int]
        $all.Add($root)
        $toCheck = @($root)
        while ($toCheck.Count -gt 0) {
          $next = @()
          foreach ($p in $toCheck) {
            $kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$p" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId
            foreach ($k in $kids) { if (-not $all.Contains($k)) { $all.Add($k); $next += $k } }
          }
          $toCheck = $next
        }
        foreach ($p in $all) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }
        Write-Output ("killed: " + ($all -join ","))
      `;
      try {
        const res = spawnSync('powershell', ['-NoProfile', '-Command', killTreeScript]);
        console.log(`[info] ${(res.stdout || '').toString().trim()}`);
      } catch (err) {
        console.error('[warn] process-tree cleanup failed:', err.message);
      }
    }
    // Give the OS a moment to release file handles before rmSync.
    await sleep(500);
    try {
      rmSync(tmpDir, { recursive: true, force: true });
      console.log(`[info] removed temp userData dir ${tmpDir}`);
    } catch (err) {
      console.error(`[warn] could not remove temp userData dir ${tmpDir}:`, err.message);
    }
  }

  console.log('\n===== Summary =====');
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  console.log(`${passed}/${results.length} passed`);
  if (failed.length) {
    console.log('Failed:');
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? ' -- ' + f.detail : ''}`);
    exitCode = 1;
  }
  process.exit(exitCode);
}

main();

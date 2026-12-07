// ===== MechMark Electron shell (Phase 2) =====
// Wraps the Phase-1 web canvas in a desktop window, serving the unchanged
// ES-module engine over a custom privileged "app://" scheme (NOT file://).
import { app, BrowserWindow, protocol, globalShortcut, ipcMain, net, Tray, Menu, nativeImage, clipboard, screen } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, normalize, sep } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as ocr from './ocr.js';
import * as recentStore from './recent-store.js';
import { OpenFileQueue } from './open-file.js';
import * as usage from './usage.js';
import { createFloatingImageManager } from './floating-image.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Repo root is the parent of electron/. All app:// URLs resolve under here.
const ROOT = normalize(join(__dirname, '..'));
let floatingImages = null;
export function suspendFloatingImagesForCapture() {
  return floatingImages?.suspendForCapture() ?? { windows: [], release() {} };
}

// Dev affordance: MECHMARK_USER_DATA isolates userData (settings, caches, and
// the single-instance lock). Without it a dev run cannot coexist with a running
// INSTALLED MechMark: productName "MechMark" and package name "mechmark" map to
// the same case-insensitive %AppData% folder, so the installed instance holds
// the lock and the dev run quits immediately.
if (process.env.MECHMARK_USER_DATA) {
  app.setPath('userData', process.env.MECHMARK_USER_DATA);
}

// ===== [scroll-debug] Optional scroll-capture E2E/diagnostics rig =====
// Everything under this banner (here and in capture.js/overlay.js/
// overlay-preload.cjs/scroll-stitch.js, all tagged with the same
// `[scroll-debug]` comment prefix) is gated behind env vars that are unset in
// every normal/production run, so none of it allocates, opens a file, or
// changes any behaviour unless a developer explicitly opts in:
//   MECHMARK_SCROLL_DEBUG=1        — master switch: session log file +
//                                    renderer console forwarding + per-push
//                                    detail in scroll-stitch.js's lastDebug +
//                                    stitched PNG/debug-frame JPEG dumps.
//   MECHMARK_TEST_TRIGGER_MS=<n>   — auto-fires a scroll capture n ms after
//                                    the main window finishes loading.
//   MECHMARK_TEST_RECT="x,y,w,h"   — skips the manual drag-select for that
//                                    auto-fired capture (DIP, relative to the
//                                    selecting overlay's own top-left).
//   MECHMARK_TEST_AUTOFINISH_MS=<n> — auto-calls finishCapture() n ms after
//                                    the scroll capture starts.
// See capture.js's armAndShow() for how MECHMARK_TEST_RECT/AUTOFINISH_MS/
// SCROLL_DEBUG become the arm payload's `test` field, and overlay.js's
// onArm/startScrollCapture for how the renderer consumes it.
export const SCROLL_DEBUG = !!process.env.MECHMARK_SCROLL_DEBUG;
let scrollDebugLogPath = null;
if (SCROLL_DEBUG) {
  try {
    const dir = join(tmpdir(), 'mechmark-debug');
    mkdirSync(dir, { recursive: true });
    scrollDebugLogPath = join(dir, `session-${Date.now()}.log`);
    console.log(`[scroll-debug] log: ${scrollDebugLogPath}`);
  } catch (err) {
    console.error('[scroll-debug] could not create log file:', err);
    scrollDebugLogPath = null;
  }
}
/** Append one timestamped line to the scroll-debug session log. No-op (and
 * cheap: one boolean check) unless MECHMARK_SCROLL_DEBUG is set. Exported so
 * capture.js (dynamically imported after this module is fully evaluated —
 * see loadCaptureModule() below) can log into the SAME session file. */
export function scrollDebugLog(line) {
  if (!SCROLL_DEBUG || !scrollDebugLogPath) return;
  try {
    appendFileSync(scrollDebugLogPath, `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* best-effort */ }
}
export function scrollDebugDir() { return join(tmpdir(), 'mechmark-debug'); }
if (SCROLL_DEBUG) {
  // Forward every overlay renderer's console output (overlay.js's
  // '[push]'/'[scroll-debug] ...' lines) into the same session log, timestamped.
  // Scoped to overlay windows only (by sourceId) so the main window's own
  // console noise doesn't dilute the scroll-session log.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('console-message', (_ev, _level, message, _line, sourceId) => {
      if (sourceId && sourceId.indexOf('overlay') !== -1) {
        scrollDebugLog(`[renderer] ${message}`);
      }
    });
  });
}
// ===== end [scroll-debug] setup — remaining hookups are inline below =====

// ---- MIME map (must serve ES modules with text/javascript) ----
const MIME = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
};
function mimeFor(p) {
  const dot = p.lastIndexOf('.');
  const ext = dot >= 0 ? p.slice(dot).toLowerCase() : '';
  return MIME[ext] || 'application/octet-stream';
}

// ---- Register the privileged scheme BEFORE app is ready ----
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

// Map an app://bundle/<path> URL to an absolute file path under ROOT.
// Returns null when the path escapes ROOT (traversal guard).
function resolveAppPath(urlStr) {
  const u = new URL(urlStr);
  // Host is "bundle"; pathname is the file path relative to ROOT.
  // Decode percent-encoding and strip the leading slash.
  let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  if (rel === '' ) rel = 'index.html';
  // Default a directory request to its index.html.
  if (rel.endsWith('/')) rel += 'index.html';

  const abs = normalize(join(ROOT, rel));
  // Traversal guard: the resolved path must stay within ROOT.
  const rootWithSep = ROOT.endsWith(sep) ? ROOT : ROOT + sep;
  if (abs !== ROOT && !abs.startsWith(rootWithSep)) return null;
  return abs;
}

function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    // app://shots/<id> — per-capture overlay preview JPEGs held in memory by
    // capture.js. Served over the protocol so the 'overlay:arm' IPC payload
    // carries a short URL instead of a multi-MB base64 data URL.
    const u = new URL(request.url);
    // Full-resolution floating snapshots stay in memory only while their
    // owning window exists. Opaque ids avoid an enumerable image endpoint.
    if (u.host === 'pins') {
      const png = floatingImages?.getImage(u.pathname.replace(/^\/+/, ''));
      return png
        ? new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'no-store' } })
        : new Response('Not Found', { status: 404 });
    }
    if (u.host === 'shots') {
      const id = Number(u.pathname.replace(/^\/+/, ''));
      const buf = captureModule && typeof captureModule.getShotPreview === 'function'
        ? captureModule.getShotPreview(id)
        : null;
      if (!buf) {
        return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(buf, {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' },
      });
    }

    const abs = resolveAppPath(request.url);
    if (!abs) {
      return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
    }
    try {
      // net.fetch over file:// streams the file efficiently; we set the MIME
      // ourselves so ES modules load with text/javascript.
      const res = await net.fetch(pathToFileURL(abs).toString());
      if (!res.ok) {
        return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      const headers = new Headers(res.headers);
      const ct = mimeFor(abs);
      headers.set('content-type', ct);
      // Restrictive CSP for HTML documents. Allows the app's own bundle and
      // inline styles (the engine uses them) — and NOTHING remote: every source
      // list below is self/app: only, so the renderer physically cannot reach
      // any external origin. Fonts used to come from the Google Fonts CDN,
      // which required https://fonts.googleapis.com in style-src/connect-src
      // and https://fonts.gstatic.com in font-src; they are now bundled under
      // vendor/fonts/ (see src/styles.css's @font-face block) and those three
      // allowances have been removed. Do not re-add a remote origin here
      // without a security review.
      // (Script/object/frame/form sources were already fully locked down.)
      if (ct === 'text/html') {
        headers.set(
          'Content-Security-Policy',
          [
            "default-src 'none'",
            // wasm-unsafe-eval: the vendored libheif decoder (HEIC support)
            // compiles its embedded WASM binary at runtime.
            "script-src 'self' app: 'wasm-unsafe-eval'",
            "style-src 'self' app: 'unsafe-inline'",
            "font-src 'self' app:",
            "img-src 'self' app: data: blob:",
            "connect-src 'self' app:",
            "base-uri 'none'",
            "object-src 'none'",
            "frame-src 'none'",
            "form-action 'none'",
          ].join('; '),
        );
      }
      return new Response(res.body, { status: 200, headers });
    } catch {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
  });
}

// ---- Capture entry point (Phase 3). Guarded so the app launches without it. ----
let captureModule = null;
async function loadCaptureModule() {
  if (captureModule) return captureModule;
  try {
    captureModule = await import('./capture.js');
  } catch {
    captureModule = null; // capture.js not built yet — capture is a no-op.
  }
  return captureModule;
}
async function triggerCapture(opts) {
  const mod = await loadCaptureModule();
  // A real capture is the one path that can import capture.js while the
  // prewarm setting is OFF (startup skipped the import entirely). capture.js
  // defaults keepWarmEnabled=true, so push the "off" state in before anything
  // in there gets a chance to start a ticker.
  if (mod && !capturePrewarm && typeof mod.setKeepWarmEnabled === 'function') {
    try { mod.setKeepWarmEnabled(false); } catch { /* best-effort */ }
  }
  if (mod && typeof mod.startCapture === 'function') {
    try { await mod.startCapture(getMainWindow(), opts); }
    catch (err) { console.error('[mechmark] capture failed:', err); }
  } else {
    console.warn('[mechmark] capture requested but electron/capture.js is not available yet.');
  }
}

// Navigation hardening (Electron-security): deny all window.open / new-window
// and block any navigation away from the trusted app://bundle/ origin. Applied
// to every BrowserWindow we create (main here, overlays in capture.js).
function hardenNavigation(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://bundle/')) e.preventDefault();
  });
}

// ---- Capture hotkey (persisted, user-customizable; PRD §4) ----
const DEFAULT_HOTKEY = 'Control+Shift+2';
let captureHotkey = DEFAULT_HOTKEY;
let startOnBoot = false; // launch MechMark at login (minimized to tray)
let recentLimit = 20; // max non-pinned "recent screenshot" entries kept; clamped 1..100
// Capture prewarm / keep-warm (tray checkbox). ON by default: capture.js warms
// Chromium's screen-capture pipeline at startup and re-probes it every 20s so a
// hotkey press hours into a session still hits a warm pipeline. Turning it off
// skips the startup prewarm AND stops the ticker — nothing runs in the
// background, at the cost of a 2-3s cold start on the first capture.
let capturePrewarm = true;
function settingsPath() { return join(app.getPath('userData'), 'settings.json'); }
function loadSettings() {
  try {
    const s = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    if (s && typeof s.captureHotkey === 'string' && s.captureHotkey) captureHotkey = s.captureHotkey;
    if (s && typeof s.startOnBoot === 'boolean') startOnBoot = s.startOnBoot;
    if (s && typeof s.recentLimit === 'number' && Number.isFinite(s.recentLimit)) {
      recentLimit = Math.min(100, Math.max(1, Math.round(s.recentLimit)));
    }
    if (s && typeof s.capturePrewarm === 'boolean') capturePrewarm = s.capturePrewarm;
  } catch { /* no settings file yet — use the default */ }
}
function saveSettings() {
  try { writeFileSync(settingsPath(), JSON.stringify({ captureHotkey, startOnBoot, recentLimit, capturePrewarm }, null, 2)); }
  catch (err) { console.error('[mechmark] could not save settings:', err); }
}

// Push the current `capturePrewarm` value into capture.js. Turning it ON also
// runs the full prewarm sequence (overlay pool + probes) if the module wasn't
// warmed at startup; turning it OFF when capture.js was never loaded is a no-op
// — there is no ticker to stop, and importing the module just to disable a
// feature it isn't running would defeat the point of the setting.
function applyCapturePrewarm({ prewarmIfOn = false } = {}) {
  if (!capturePrewarm && !captureModule) return;
  loadCaptureModule().then((mod) => {
    if (!mod) return;
    if (typeof mod.setKeepWarmEnabled === 'function') mod.setKeepWarmEnabled(capturePrewarm);
    if (capturePrewarm && prewarmIfOn && typeof mod.prewarmCapture === 'function') {
      try { mod.prewarmCapture(); } catch { /* best-effort */ }
    }
  });
}

// ---- Recent screenshot history (Electron storage layer) ----
// Storage/pruning logic lives in recent-store.js so it can be exercised by a
// plain Node test harness (dev/recent-store-harness/) without Electron; this
// just resolves the directory those functions operate on.
function recentDir() { return join(app.getPath('userData'), 'recent'); }

// The `--hidden` arg makes the boot launch start straight into the tray.
// IMPORTANT (Windows): the SAME path+args must be passed to BOTH
// setLoginItemSettings and getLoginItemSettings, otherwise getLoginItemSettings
// can't match the registry entry and openAtLogin always reads back false —
// which made the toggle look like it did nothing.
const LOGIN_ITEM_OPTS = { path: process.execPath, args: ['--hidden'] };
// Register/unregister the OS "launch at login" entry to match `startOnBoot`.
// Only writes the registry for the PACKAGED app — in a dev run process.execPath
// is electron.exe, and a login entry pointing there would launch a broken shell.
function applyLoginItem() {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({ openAtLogin: startOnBoot, ...LOGIN_ITEM_OPTS });
  } catch (err) {
    console.error('[mechmark] could not set login item:', err);
  }
}
// The OS is the source of truth for the UI when packaged; fall back to the
// persisted intent in dev (where we don't touch the registry).
function isStartOnBootEnabled() {
  if (!app.isPackaged) return startOnBoot;
  try { return app.getLoginItemSettings(LOGIN_ITEM_OPTS).openAtLogin; }
  catch { return startOnBoot; }
}
// Tracks whether the CURRENT captureHotkey is actually live with the OS right
// now (as opposed to just being the persisted/intended value) — read by the
// get-hotkey IPC handler so the renderer can show an "unbound" state instead
// of silently pretending a failed hotkey is working.
let hotkeyRegistered = false;
// Register `accel` as the sole capture hotkey. Returns { ok: true } or
// { ok: false, reason: 'taken' | 'invalid' } so callers can tell "another app
// owns this shortcut" apart from "this accelerator string is malformed".
function registerHotkey(accel) {
  // register() THROWS on a malformed accelerator. Without this guard the throw
  // escapes the IPC handler after unregisterAll() has already cleared the old
  // hotkey, leaving the app with no capture shortcut until restart.
  try {
    globalShortcut.unregisterAll();
    // hotkeyAt: Date.now() taken at the exact moment the OS-level accelerator
    // fires, threaded through to capture.js's startCapture() so its timing
    // log can report end-to-end hotkey-press-to-overlay-shown latency (see
    // that function's opts doc). Only the hotkey path stamps this — tray
    // menu / renderer-IPC-triggered captures pass no opts.hotkeyAt, and
    // startCapture skips the segment entirely in that case.
    const ok = globalShortcut.register(accel, () => { triggerCapture({ hotkeyAt: Date.now() }); });
    if (!ok) console.warn(`[mechmark] capture hotkey ${accel} could not be registered (already in use).`);
    hotkeyRegistered = ok;
    return ok ? { ok: true } : { ok: false, reason: 'taken' };
  } catch (err) {
    console.error(`[mechmark] invalid capture hotkey ${accel}:`, err.message);
    hotkeyRegistered = false;
    return { ok: false, reason: 'invalid' };
  }
}

const APP_ICON = join(__dirname, 'app-icon.png');  // window / taskbar (256px)
const TRAY_ICON = join(__dirname, 'tray-icon.png'); // system tray (32px)

let mainWindow = null;
let tray = null;
// Set true only by the tray "Quit" action (or app.quit). While false, closing
// the main window HIDES it to the tray instead of quitting the app.
let isQuitting = false;
let trayHintShown = false; // show the "minimized to tray" balloon only once
let initialOpenFileRequested = false;
function getMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return null;
}

// Explorer paths stay in this trusted process. The queue performs async
// stat/read and keeps bytes for only one in-flight item; renderer ACK is what
// removes that item, so a reload cannot silently lose it.
const openFileQueue = new OpenFileQueue({
  statFile: stat,
  readFile,
  sendFile(payload, requestId) {
    const win = getMainWindow();
    if (!win) throw new Error('main window unavailable');
    win.webContents.send('mechmark:open-file', payload, requestId);
  },
  sendError(payload, requestId) {
    const win = getMainWindow();
    if (!win) throw new Error('main window unavailable');
    win.webContents.send('mechmark:open-file-error', payload, requestId);
  },
  onResult(item, result) {
    if (!result.ok) console.warn(`[mechmark] renderer did not open image ${item.name}`);
  },
});

// Bring the main window back from the tray (restoring/creating as needed).
function showMainWindow() {
  let win = getMainWindow();
  if (!win) win = createMainWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// System-tray icon + context menu. The window's close button hides to here.
function createTray() {
  if (tray) return;
  let image = nativeImage.createFromPath(TRAY_ICON);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip('MechMark');
  updateTrayMenu();
  // Single/double click on the tray icon restores the window.
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed() || isQuitting) return;
  const menu = Menu.buildFromTemplate([
    { label: '顯示 MechMark', click: () => showMainWindow() },
    { label: '截圖', click: () => triggerCapture() },
    { label: '長截圖', click: () => triggerCapture({ mode: 'scroll' }) },
    {
      label: `懸浮圖片（${floatingImages?.count ?? 0}）`,
      enabled: !!floatingImages?.count,
      submenu: [
        { label: floatingImages?.hidden ? '顯示全部懸浮圖' : '隱藏全部懸浮圖', click: () => floatingImages.setHidden(!floatingImages.hidden) },
        { label: '重設全部透明度', click: () => floatingImages.resetOpacity() },
        { type: 'separator' },
        { label: '關閉全部懸浮圖', click: () => floatingImages.closeAll() },
      ],
    },
    { type: 'separator' },
    {
      // Background resource switch: keeps Chromium's capture pipeline warm
      // (a 1x1 probe every 20s) so the first hotkey press isn't a 2-3s cold
      // start. `checked` seeds from the loaded setting — createTray() runs
      // after loadSettings() in app.whenReady().
      label: '截圖預熱（背景保溫）',
      type: 'checkbox',
      checked: capturePrewarm,
      toolTip: '關閉可省下每 20 秒一次的背景探測，但首次截圖會慢 2-3 秒',
      click: (item) => {
        capturePrewarm = !!item.checked;
        saveSettings();
        applyCapturePrewarm({ prewarmIfOn: true });
      },
    },
    { type: 'separator' },
    {
      label: '結束',
      click: () => { isQuitting = true; app.quit(); },
    },
  ]);
  tray.setContextMenu(menu);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 880,
    minHeight: 600,
    title: 'MechMark',
    icon: APP_ICON,
    backgroundColor: '#0e1116',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs ipcRenderer; safe with contextIsolation
      preload: join(__dirname, 'preload.cjs'),
    },
  });

  hardenNavigation(mainWindow);
  mainWindow.on('show', () => usage.noteOpen());
  mainWindow.on('focus', () => usage.noteOpen()); // a window left open for days still counts each day it is used

  // Removing the default application menu (Menu.setApplicationMenu(null), below)
  // also removes its built-in accelerators, including F12/Ctrl+Shift+I for
  // DevTools. Restore just the F12 toggle, and only in dev (unpackaged) runs.
  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') {
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  // Surface a broken app:// load instead of leaving a silent blank window.
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[mechmark] failed to load ${url}: ${desc} (${code})`);
  });
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[mechmark] main window loaded app://bundle/index.html');
  });
  mainWindow.webContents.on('did-start-loading', () => { openFileQueue.rendererBecameUnavailable(); });
  mainWindow.webContents.on('render-process-gone', () => { openFileQueue.rendererBecameUnavailable(); });

  // When launched at login (`--hidden`), stay in the tray instead of popping the
  // window. A manual launch (no flag) shows the window as usual.
  const startHidden = process.argv.includes('--hidden');
  mainWindow.once('ready-to-show', () => {
    // A file-open request is an explicit foreground action and wins over the
    // launch-at-login --hidden flag if both are present.
    if (!startHidden || initialOpenFileRequested) mainWindow.show();
  });

  // Close button (X) hides to the system tray instead of quitting, unless a real
  // quit was requested (tray "Quit" / app.quit). PRD-friendly: the global capture
  // hotkey keeps working while the app lives in the tray.
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
      // One-time hint so the user knows the app is still running in the tray
      // (and not actually closed) the first time they hit X.
      if (!trayHintShown && tray && !tray.isDestroyed()) {
        trayHintShown = true;
        try {
          tray.displayBalloon({
            title: 'MechMark 仍在執行',
            content: '已縮小到系統匣，截圖熱鍵持續有效。點工作列圖示可開啟視窗，右鍵可結束。',
          });
        } catch { /* balloons are Windows-only / best-effort */ }
      }
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.loadURL('app://bundle/index.html');
  return mainWindow;
}

// ---- App lifecycle ----
// Screen-capture path fix: on this class of machine (hybrid GPU / VM / RDP /
// some display drivers) Chromium's DXGI Desktop Duplication capturer fails
// ("DxgiDuplicatorController failed to capture desktop") and burns several
// 500ms retry timeouts on EVERY desktopCapturer.getSources() call before
// falling back to the GDI capturer — making capture take 5-7s. Disabling
// hardware acceleration makes Chromium use the GDI capturer directly, removing
// the retry stalls. This is a 2D-canvas annotation app, so the GPU-accel loss
// has negligible impact on rendering.
app.disableHardwareAcceleration();

// Single-instance: with the app living in the tray, a second launch should just
// surface the existing window rather than start a duplicate process.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // process.argv covers a cold Explorer launch. In Electron dev mode it also
  // contains the app directory; firstOpenImagePath ignores non-image args.
  initialOpenFileRequested = openFileQueue.enqueueArgs(process.argv);
  app.on('second-instance', (_event, commandLine) => {
    openFileQueue.enqueueArgs(commandLine);
    showMainWindow();
  });
}

app.whenReady().then(() => {
  // Remove the default application menu (File/Edit/View/Window/Help) — this app
  // has no use for it and it would otherwise sit above the custom UI. Must run
  // before any BrowserWindow is created. NOTE: this also drops the menu's
  // built-in accelerators (Ctrl+R reload, F12/Ctrl+Shift+I DevTools); the F12
  // DevTools shortcut is restored for dev runs in createMainWindow() above.
  Menu.setApplicationMenu(null);

  loadSettings();
  // Anonymous usage counting — see electron/usage.js for what is (not) recorded.
  usage.initUsage({ userDataDir: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged });
  // Reconcile the OS login entry with the persisted intent on every launch.
  // saveSettings() is the source of truth for what the user wants; the registry
  // can drift (manual removal via Windows Settings/Task Manager, reinstall to a
  // new path). No-op in dev (applyLoginItem guards on app.isPackaged).
  applyLoginItem();
  floatingImages = createFloatingImageManager({
    BrowserWindow, screen, nativeImage, clipboard,
    preload: join(__dirname, 'floating-image-preload.cjs'),
    hardenNavigation, onChange: updateTrayMenu,
  });
  registerAppProtocol();
  createMainWindow();
  createTray();

  // Global capture hotkey (PRD §4, FR-IO-1). Phase 3 implements the overlay.
  // registerHotkey() already updates hotkeyRegistered internally; the boot
  // path doesn't need to branch on the result — a failed registration just
  // leaves hotkeyRegistered false for get-hotkey to report to the renderer.
  registerHotkey(captureHotkey);

  // Prewarm the capture pipeline so the FIRST hotkey press isn't a cold start
  // (dynamic import of capture.js + first overlay-window/ capturer init). Done
  // after the main window has loaded so it never competes with first paint.
  // Skipped entirely when the tray's 截圖預熱 checkbox is off — that setting
  // means "use no background resources", so capture.js isn't even imported
  // until an actual capture needs it.
  mainWindow.webContents.once('did-finish-load', () => {
    if (!capturePrewarm) {
      console.log('[mechmark] capture prewarm/keep-warm disabled by setting');
      return;
    }
    loadCaptureModule().then((mod) => {
      if (mod && typeof mod.prewarmCapture === 'function') {
        try { mod.prewarmCapture(); } catch { /* best-effort */ }
      }
    });
  });

  // [scroll-debug] E2E rig: MECHMARK_TEST_TRIGGER_MS=<n> auto-fires a scroll
  // capture n ms after the main window finishes loading, so an orchestrator
  // can drive the whole capture pipeline with zero manual interaction. Absent
  // this env var, this listener is never even registered.
  const testTriggerMs = Number(process.env.MECHMARK_TEST_TRIGGER_MS);
  if (Number.isFinite(testTriggerMs) && testTriggerMs >= 0) {
    mainWindow.webContents.once('did-finish-load', () => {
      scrollDebugLog(`[main] MECHMARK_TEST_TRIGGER_MS=${testTriggerMs}: scheduling auto scroll-capture`);
      setTimeout(() => {
        scrollDebugLog('[main] auto-triggering scroll capture');
        triggerCapture({ mode: 'scroll' });
      }, testTriggerMs);
    });
  }

  // Renderer-initiated capture (preload: mechmarkHost.requestCapture()).
  ipcMain.on('mechmark:request-capture', () => { triggerCapture(); });
  ipcMain.handle('mechmark:pin-image', async (event, payload) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return { ok: false, error: '無法從此視窗建立懸浮圖片' };
    const result = await floatingImages.open(payload, win);
    // Wait for the image to decode and show before handing the desktop back.
    if (result.ok && !result.hidden && !win.isDestroyed() && win.isVisible()) win.minimize();
    return result;
  });
  ipcMain.handle('floating:action', (event, action, value) => floatingImages.handle(event, action, value));
  ipcMain.on('floating:drag', (event, action) => {
    if (['drag-move', 'drag-end', 'resize-move', 'resize-end'].includes(action)) floatingImages.handle(event, action);
  });

  // Acknowledged main -> renderer file delivery. Restrict readiness signals
  // to the main window so another webContents cannot drain this private queue.
  ipcMain.on('mechmark:open-file-ready', (event) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    openFileQueue.rendererBecameReady();
  });
  ipcMain.on('mechmark:open-file-result', (event, result) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    openFileQueue.acknowledge(result);
  });

  // Hotkey customization from the renderer.
  ipcMain.handle('mechmark:get-hotkey', () => ({
    hotkey: captureHotkey, registered: hotkeyRegistered, default: DEFAULT_HOTKEY,
  }));
  ipcMain.handle('mechmark:set-hotkey', (_e, accel) => {
    if (typeof accel !== 'string' || !accel.trim()) return { ok: false, reason: 'invalid', hotkey: captureHotkey };
    const prev = captureHotkey;
    const r = registerHotkey(accel);
    if (r.ok) {
      captureHotkey = accel;
      saveSettings();
      return { ok: true, hotkey: accel };
    }
    registerHotkey(prev); // restore the working one
    return { ok: false, reason: r.reason, hotkey: prev };
  });

  // Launch-at-login customization from the renderer.
  ipcMain.handle('mechmark:get-start-on-boot', () => isStartOnBootEnabled());
  ipcMain.handle('mechmark:set-start-on-boot', (_e, enabled) => {
    startOnBoot = !!enabled;
    applyLoginItem();
    saveSettings();
    return isStartOnBootEnabled();
  });

  // Local OCR (electron/ocr.js: a persistent WinRT Windows.Media.Ocr
  // PowerShell helper). Accepts a PNG data: URL (renderer already has the
  // image as one of these — see io.js), decodes it to a Buffer, and always
  // resolves with the {ok:true,...}/{ok:false,error} contract shape rather
  // than letting any exception escape to the renderer.
  ipcMain.handle('mechmark:ocr', async (_e, pngDataUrl) => {
    try {
      const match = /^data:image\/png;base64,(.*)$/s.exec(String(pngDataUrl || ''));
      if (!match) return { ok: false, error: 'mechmark:ocr expects a data:image/png;base64,... URL' };
      const buf = Buffer.from(match[1], 'base64');
      return await ocr.recognizePng(buf);
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // OS clipboard image fallback (paste from apps that don't expose image/*
  // through Chromium's clipboardData.items, e.g. PowerPoint — it registers an
  // EMF/Office-proprietary format plus a "PNG" format that Chromium doesn't
  // surface as image/* on the DOM paste event). Tries the standard image
  // clipboard slot first, then the raw 'PNG' format Office writes; returns
  // null (never throws) when neither is present so the renderer can fall back
  // to its own logic (e.g. the internal object clipboard).
  ipcMain.handle('clipboard:read-image', () => {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) return img.toPNG();
      if (clipboard.availableFormats().includes('PNG')) {
        const buf = clipboard.readBuffer('PNG');
        if (buf && buf.length) return buf;
      }
      return null;
    } catch (err) {
      console.error('[mechmark] clipboard:read-image failed:', err);
      return null;
    }
  });

  // 複製給 PPT: put the renderer-built Office shape package (src/ppt-export.js)
  // on the clipboard under the name PowerPoint reads ("Art::GVML ClipFormat").
  // writeBuffer replaces the whole clipboard, so only this one format is set —
  // that is intended: this button is the "editable in Office" copy, Ctrl+C
  // stays the PNG copy. Verified with dev/ppt-clip/electron-write-test.cjs.
  ipcMain.handle('clipboard:write-office-shapes', (_e, bytes) => {
    try {
      if (!(bytes instanceof Uint8Array) || bytes.length < 22 || bytes.length > 256 * 1024 * 1024) {
        return { ok: false, error: 'invalid package' };
      }
      // A zip always starts with a local file header ("PK\x03\x04").
      if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
        return { ok: false, error: 'invalid package' };
      }
      clipboard.writeBuffer('Art::GVML ClipFormat', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length));
      return { ok: true };
    } catch (err) {
      console.error('[mechmark] clipboard:write-office-shapes failed:', err);
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });

  // ---- Recent screenshot history (renderer-facing IPC surface) ----
  // Every handler here is fully wrapped in try/catch: an exception escaping
  // an ipcMain.handle callback rejects the renderer's invoke() promise, and
  // history-panel code shouldn't have to special-case "IPC threw" separately
  // from "operation failed" — both come back as { ok:false, error }.

  // Metadata only (no pixel bytes), so the history panel can list entries
  // without paying for every thumbnail up front.
  ipcMain.handle('mechmark:recent-list', () => {
    try {
      const idx = { entries: recentStore.listRecentWithCopySizes(recentDir()) };
      return { ok: true, entries: idx.entries };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('mechmark:recent-thumb', (_e, id) => {
    try {
      return recentStore.readRecentThumb(recentDir(), id);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // which:'orig' reads the pristine capture-time PNG, falling back to the
  // (possibly edited) main PNG if no .orig.png was ever written for this
  // entry (e.g. an index rebuilt by rebuildRecentIndex() has no orig record).
  ipcMain.handle('mechmark:recent-read', (_e, id, which) => {
    try {
      return recentStore.readRecentFile(recentDir(), id, which);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('mechmark:recent-save', (_e, payload) => {
    try {
      return recentStore.saveRecentEntry(recentDir(), payload, recentLimit);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('mechmark:recent-remove', (_e, id) => {
    try {
      return recentStore.removeRecentEntry(recentDir(), id);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('mechmark:recent-set-pinned', (_e, id, pinned) => {
    try {
      return recentStore.setRecentPinned(recentDir(), id, pinned);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // Kept-count setting (filmstrip's own "..." menu). Reading is a plain
  // number, not wrapped in { ok } — mirrors getHotkey()/getStartOnBoot()'s
  // "reflect current in-memory state" shape rather than the file-op handlers
  // above. Setting still clamps 1..100 exactly like loadSettings() does, so a
  // stray large/negative value from the renderer can never desync from what
  // pruneRecent() itself would clamp anyway.
  ipcMain.handle('mechmark:recent-get-limit', () => recentLimit);

  ipcMain.handle('mechmark:recent-set-limit', (_e, n) => {
    try {
      recentLimit = Math.min(100, Math.max(1, Math.round(Number(n) || 20)));
      saveSettings();
      return { ok: true, limit: recentLimit };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// Any path that actually quits the app (tray Quit, OS shutdown, etc.) must flip
// the flag so the main window's close handler stops hiding and lets it close.
app.on('before-quit', () => { isQuitting = true; floatingImages?.dispose(); });

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  // Stop the capture-pipeline keep-warm ticker (electron/capture.js), if it
  // was ever started. keepWarmTimer is already unref'd so it wouldn't block
  // exit by itself, but clear it explicitly for a clean shutdown.
  if (captureModule && typeof captureModule.stopKeepWarm === 'function') {
    try { captureModule.stopKeepWarm(); } catch { /* best-effort */ }
  }
  // Kill the auto-scroll wheel-injection helper process (electron/wheel-inject.js),
  // if it happens to still be alive (endSession() already kills it at the end of
  // every capture session — this just covers the app quitting while it's idle in
  // between). No-op if capture.js was never loaded or the helper never started.
  if (captureModule && typeof captureModule.shutdownAutoScroll === 'function') {
    try { captureModule.shutdownAutoScroll(); } catch { /* best-effort */ }
  }
  if (captureModule && typeof captureModule.shutdownNativeCapture === 'function') {
    try { captureModule.shutdownNativeCapture(); } catch { /* best-effort */ }
  }
  // Kill the local-OCR helper process (electron/ocr.js), if it happens to
  // still be alive (its own 120s idle timer would eventually do this anyway,
  // but the app quitting shouldn't leave it running for even that long).
  try { ocr.shutdown(); } catch { /* best-effort */ }
});

// NOTE: we intentionally do NOT quit on window-all-closed. The app lives in the
// system tray after the window is closed; quitting happens only via tray "Quit".
// (The window's close handler hides instead of closing, so this normally won't
// even fire — but if it does, keep the app alive.)

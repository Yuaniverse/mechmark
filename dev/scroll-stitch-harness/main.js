const { app, BrowserWindow, ipcMain, desktopCapturer, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const OUT_DIR = path.join(__dirname, 'out');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const CURSOR_DEVICE_X = 300;
const CURSOR_DEVICE_Y = 300;

let win = null;
let finished = false;

function log(obj) {
  console.log(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

function finishAndQuit(resultObj) {
  if (finished) return;
  finished = true;
  log('RESULT: ' + JSON.stringify(resultObj));
  setTimeout(() => app.quit(), 200);
}

// Safety timeout
setTimeout(() => {
  if (!finished) {
    finishAndQuit({ error: 'TIMEOUT after 30s' });
  }
}, 30000);

function movePhysicalCursor(x, y) {
  return new Promise((resolve, reject) => {
    const psScript =
      'Add-Type -AssemblyName System.Windows.Forms; ' +
      `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x},${y})`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`powershell cursor move failed: ${err.message} ${stderr}`));
        } else {
          resolve();
        }
      }
    );
  });
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    x: 0,
    y: 0,
    width: 600,
    height: 600,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');

  // Route display media requests (mode1 & mode2 both funnel through here)
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
      .then((sources) => {
        const primary = screen.getPrimaryDisplay();
        const match =
          sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
        if (!match) {
          callback({});
          return;
        }
        callback({ video: match, audio: 'loopback' });
      })
      .catch((err) => {
        log('DETAIL: setDisplayMediaRequestHandler error: ' + err.message);
        callback({});
      });
  });

  win.loadFile(path.join(__dirname, 'white.html'));

  win.once('ready-to-show', () => {
    win.show();
  });

  win.webContents.on('console-message', (_e, level, message) => {
    log('RENDERER: ' + message);
  });
});

ipcMain.handle('get-screen-info', async () => {
  const primary = screen.getPrimaryDisplay();
  const scaleFactor = primary.scaleFactor;
  const deviceWidth = Math.round(primary.size.width * scaleFactor);
  const deviceHeight = Math.round(primary.size.height * scaleFactor);
  return {
    displayId: primary.id,
    scaleFactor,
    dipWidth: primary.size.width,
    dipHeight: primary.size.height,
    deviceWidth,
    deviceHeight,
    cursorTargetDeviceX: CURSOR_DEVICE_X,
    cursorTargetDeviceY: CURSOR_DEVICE_Y,
  };
});

ipcMain.handle('get-screen-source', async () => {
  const primary = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 1, height: 1 },
  });
  const match = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
  if (!match) return null;
  return { id: match.id, name: match.name, display_id: match.display_id };
});

ipcMain.handle('window-ready-move-cursor', async () => {
  try {
    await movePhysicalCursor(CURSOR_DEVICE_X, CURSOR_DEVICE_Y);
    await new Promise((r) => setTimeout(r, 500));
    const pt = screen.getCursorScreenPoint();
    const winBounds = win ? win.getBounds() : null;
    const isVisible = win ? win.isVisible() : null;
    const isFocused = win ? win.isFocused() : null;
    return { ok: true, cursorPointReportedByElectron: pt, winBounds, isVisible, isFocused };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Re-assert cursor position right before each capture (the real desktop
// session's physical mouse can drift between test phases), and let the
// renderer query where the OS cursor actually is at the moment of capture
// so the crop box tracks reality instead of a stale assumption.
ipcMain.handle('reassert-cursor', async () => {
  try {
    await movePhysicalCursor(CURSOR_DEVICE_X, CURSOR_DEVICE_Y);
    await new Promise((r) => setTimeout(r, 150));
    return { ok: true, point: screen.getCursorScreenPoint() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('get-cursor-point', async () => {
  return screen.getCursorScreenPoint();
});

ipcMain.handle('save-png', async (_e, { label, dataURL }) => {
  try {
    const base64 = dataURL.replace(/^data:image\/png;base64,/, '');
    const filePath = path.join(OUT_DIR, `${label}.png`);
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    return { ok: true, path: filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function luma(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

ipcMain.handle('capture-mode4', async () => {
  try {
    await movePhysicalCursor(CURSOR_DEVICE_X, CURSOR_DEVICE_Y);
    await new Promise((r) => setTimeout(r, 150));
    const actualPointBeforeCapture = screen.getCursorScreenPoint();
    const primary = screen.getPrimaryDisplay();
    const scaleFactor = primary.scaleFactor;
    const deviceWidth = Math.round(primary.size.width * scaleFactor);
    const deviceHeight = Math.round(primary.size.height * scaleFactor);

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: deviceWidth, height: deviceHeight },
    });
    const match = sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
    if (!match) {
      return { verdict: 'ERROR', error: 'no screen source found' };
    }

    const img = match.thumbnail;
    const imgSize = img.getSize();

    const actualDeviceX = Math.round(actualPointBeforeCapture.x * scaleFactor);
    const actualDeviceY = Math.round(actualPointBeforeCapture.y * scaleFactor);

    const half = 40;
    let cropX = actualDeviceX - half;
    let cropY = actualDeviceY - half;
    let cropW = half * 2;
    let cropH = half * 2;
    // clamp
    cropX = Math.max(0, Math.min(cropX, imgSize.width - 1));
    cropY = Math.max(0, Math.min(cropY, imgSize.height - 1));
    cropW = Math.min(cropW, imgSize.width - cropX);
    cropH = Math.min(cropH, imgSize.height - cropY);

    const cropped = img.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
    const pngBuf = cropped.toPNG();
    const filePath = path.join(OUT_DIR, 'mode4_desktopCapturer.png');
    fs.writeFileSync(filePath, pngBuf);

    // diagnostic: full-frame downscaled screenshot for visual sanity check
    try {
      const resized = img.resize({ width: 960 });
      fs.writeFileSync(path.join(OUT_DIR, 'mode4_desktopCapturer_FULLFRAME.png'), resized.toPNG());
    } catch (diagErr) {
      log('DETAIL: mode4 full-frame diagnostic failed: ' + diagErr.message);
    }

    const bitmap = cropped.toBitmap(); // BGRA on most platforms in Electron
    let darkCount = 0;
    const totalPixels = bitmap.length / 4;
    for (let i = 0; i < bitmap.length; i += 4) {
      const b = bitmap[i];
      const g = bitmap[i + 1];
      const r = bitmap[i + 2];
      if (luma(r, g, b) < 128) darkCount++;
    }

    let verdict = 'UNCLEAR';
    if (darkCount > 50) verdict = 'CURSOR';
    else if (darkCount < 10) verdict = 'NO_CURSOR';

    return {
      verdict,
      darkCount,
      totalPixels,
      deviceWidth,
      deviceHeight,
      thumbnailActualSize: imgSize,
      actualCursorPointDIP: actualPointBeforeCapture,
      actualCursorDevicePx: { x: actualDeviceX, y: actualDeviceY },
      path: filePath,
    };
  } catch (err) {
    return { verdict: 'ERROR', error: err.message + '\n' + err.stack };
  }
});

ipcMain.handle('window-ready-move-cursor-trigger', async () => {
  // no-op placeholder; kept for symmetry
  return true;
});

ipcMain.on('renderer-log', (_e, msg) => {
  log('RENDERER-LOG: ' + msg);
});

ipcMain.on('final-results', (_e, results) => {
  finishAndQuit(results);
});

ipcMain.on('fatal-error', (_e, msg) => {
  finishAndQuit({ error: 'RENDERER FATAL: ' + msg });
});

app.on('window-all-closed', () => {
  if (!finished) {
    finishAndQuit({ error: 'window-all-closed before completion' });
  }
});

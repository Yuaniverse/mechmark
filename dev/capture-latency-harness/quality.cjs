// Native pixels and lifecycle checks against controlled, real screen fixtures.
const { app, BrowserWindow, screen, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
app.setPath('userData', join(tmpdir(), `mechmark-native-quality-${process.pid}`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(async () => {
  const native = await import(process.env.MECHMARK_QUALITY_MODULE || '../../electron/native-capture.js');
  const windows = [], results = [];
  try {
    const displays = screen.getAllDisplays();
    for (const [i, d] of displays.entries()) {
      const win = new BrowserWindow({ ...d.bounds, frame: false, show: false, skipTaskbar: true, alwaysOnTop: true, enableLargerThanScreen: true, webPreferences: { backgroundThrottling: false } });
      windows.push(win);
      const color = i % 2 ? '#2244cc' : '#cc4422';
      await win.loadURL('data:text/html,' + encodeURIComponent(`<body style="margin:0;background:${color}"><div style="position:absolute;left:0;top:0;width:50%;height:50%;background:#00cc44"></div></body>`));
      win.setBounds(d.bounds); win.setAlwaysOnTop(true, 'screen-saver'); win.show();
    }
    await sleep(500);
    native.setKeepAlive(true);
    const rects = displays.map(d => screen.dipToScreenRect(null, d.bounds));
    const shots = await native.captureRects(rects);
    function pixel(f, x, y) { const n = (y * f.width + x) * 4; return [...f.data.subarray(n, n + 4)]; }
    function close(actual, expected) { actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= 3, `${actual} != ${expected}`)); }
    for (const [i, f] of shots.entries()) {
      const d = displays[i];
      assert.equal(f.width, Math.round(d.bounds.width * d.scaleFactor));
      assert.equal(f.height, Math.round(d.bounds.height * d.scaleFactor));
      assert.equal(f.data.length, f.width * f.height * 4);
      close(pixel(f, Math.floor(f.width / 4), Math.floor(f.height / 4)), [68, 204, 0, 255]);
      close(pixel(f, Math.floor(f.width * .75), Math.floor(f.height * .75)), i % 2 ? [204, 68, 34, 255] : [34, 68, 204, 255]);
      const image = nativeImage.createFromBitmap(f.data, { width: f.width, height: f.height });
      const crop = image.crop({ x: Math.round(20 * d.scaleFactor), y: Math.round(20 * d.scaleFactor), width: Math.round(100 * d.scaleFactor), height: Math.round(80 * d.scaleFactor) });
      assert.deepEqual(crop.getSize(), { width: Math.round(100 * d.scaleFactor), height: Math.round(80 * d.scaleFactor) });
      close([...nativeImage.createFromBuffer(crop.toPNG()).toBitmap().subarray(0, 4)], [68, 204, 0, 255]);
      results.push({ display: d.id, scale: d.scaleFactor, native: image.getSize(), pixels: 'PASS', cropPng: 'PASS' });
    }
    await windows[0].webContents.executeJavaScript("document.body.style.background='#ff00ff';document.body.innerHTML=''");
    await sleep(150);
    const fresh = await native.captureRects([rects[0]]);
    close(pixel(fresh[0], 10, 10), [255, 0, 255, 255]);
    results.push({ freshNotCached: 'PASS', singleDisplayProtocol: 'PASS' });
    const first = native.captureRects([rects[0]]);
    await assert.rejects(native.captureRects([rects[0]]), /busy/);
    await first;
    await assert.rejects(native.captureRects([{ x: 0, y: 0, width: -1, height: 20 }]), /Invalid/);
    const interrupted = native.captureRects([rects[0]]);
    native.shutdown();
    await assert.rejects(interrupted, /stopped/);
    await native.prewarm(rects[0]);
    results.push({ concurrentGuard: 'PASS', invalidSize: 'PASS', shutdownReject: 'PASS', restart: 'PASS' });
    native.setKeepAlive(false);
    await native.prewarm(rects[0]);
    results.push({ toggleAndRestart: 'PASS' });
    writeFileSync(join(__dirname, 'quality-results.json'), JSON.stringify(results, null, 2));
    console.log('QUALITY PASS', JSON.stringify(results));
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { native.shutdown(); for (const w of windows) w.destroy(); app.exit(process.exitCode || 0); }
});

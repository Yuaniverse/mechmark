const { app, screen, desktopCapturer, nativeImage } = require('electron');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { writeFileSync } = require('node:fs');
app.setPath('userData', join(tmpdir(), `mechmark-capture-bench-${process.pid}`));
app.whenReady().then(async () => {
  let fast;
  const result = { displays: screen.getAllDisplays().map(d => ({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor })), electron: [], native: [] };
  try {
    const displays = screen.getAllDisplays();
    const size = { width: Math.max(...displays.map(d => Math.round(d.bounds.width * d.scaleFactor))), height: Math.max(...displays.map(d => Math.round(d.bounds.height * d.scaleFactor))) };
    for (let i = 0; i < 6; i++) {
      const t = performance.now();
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
      const captured = performance.now();
      for (const d of displays) {
        const image = sources.find(s => s.display_id === String(d.id))?.thumbnail;
        if (!image) throw new Error('Missing source');
        image.resize({ width: d.bounds.width, height: d.bounds.height, quality: 'good' }).toJPEG(85);
      }
      result.electron.push({ capture: Math.round(captured - t), total: Math.round(performance.now() - t) });
    }
    if (process.env.MECHMARK_BENCH_NATIVE) {
      fast = await import('../../electron/native-capture.js');
      for (let i = 0; i < 6; i++) {
        const t = performance.now();
        const shots = await fast.captureRects(displays.map(d => screen.dipToScreenRect(null, d.bounds)));
        const captured = performance.now();
        for (let j = 0; j < shots.length; j++) {
          const shot = shots[j], d = displays[j];
          const image = nativeImage.createFromBitmap(shot.data, { width: shot.width, height: shot.height });
          if (image.isEmpty()) throw new Error('Empty native image');
          image.resize({ width: d.bounds.width, height: d.bounds.height, quality: 'good' }).toJPEG(85);
        }
        result.native.push({ capture: Math.round(captured - t), total: Math.round(performance.now() - t) });
      }
    }
    console.log(JSON.stringify(result, null, 2));
    writeFileSync(join(__dirname, 'benchmark-results.json'), JSON.stringify(result, null, 2));
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { fast?.shutdown(); app.quit(); }
});

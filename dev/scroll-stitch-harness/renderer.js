(async () => {
  const api = window.cursorTest;

  function log(msg) {
    try {
      api.send('renderer-log', msg);
    } catch (e) {
      /* ignore */
    }
    console.log(msg);
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function luma(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  async function grabFrame(video, canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return ctx;
  }

  function frameLooksBlank(ctx, canvas) {
    // sample a handful of points across the frame; if ALL are near-black, frame likely not ready
    const w = canvas.width;
    const h = canvas.height;
    if (w === 0 || h === 0) return true;
    const points = [
      [Math.floor(w * 0.1), Math.floor(h * 0.1)],
      [Math.floor(w * 0.5), Math.floor(h * 0.1)],
      [Math.floor(w * 0.9), Math.floor(h * 0.9)],
      [Math.floor(w * 0.1), Math.floor(h * 0.9)],
      [Math.floor(w * 0.5), Math.floor(h * 0.5)],
    ];
    let sum = 0;
    for (const [x, y] of points) {
      const d = ctx.getImageData(x, y, 1, 1).data;
      sum += luma(d[0], d[1], d[2]);
    }
    return sum / points.length < 5;
  }

  async function analyzeStream(stream, label, screenInfo) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('loadedmetadata timeout')), 8000);
      video.onloadedmetadata = () => {
        clearTimeout(t);
        resolve();
      };
    });
    await video.play();
    await sleep(300);

    const canvas = document.createElement('canvas');
    let ctx = await grabFrame(video, canvas);

    let retries = 0;
    while (frameLooksBlank(ctx, canvas) && retries < 3) {
      log(`${label}: frame looks blank, retry ${retries + 1}`);
      await sleep(300);
      ctx = await grabFrame(video, canvas);
      retries++;
    }

    // Query where the OS cursor actually is right now (as close as possible
    // to the moment we grabbed the frame) instead of trusting the original
    // fixed target -- the physical cursor on this live desktop session can
    // drift between when we positioned it and when the frame was captured.
    const actualPoint = await api.invoke('get-cursor-point');
    const actualDeviceX = actualPoint.x * (screenInfo.scaleFactor || 1);
    const actualDeviceY = actualPoint.y * (screenInfo.scaleFactor || 1);

    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;

    const ratioX = screenInfo.deviceWidth ? videoWidth / screenInfo.deviceWidth : 1;
    const ratioY = screenInfo.deviceHeight ? videoHeight / screenInfo.deviceHeight : 1;

    const half = 40;
    let cropCX = actualDeviceX * ratioX;
    let cropCY = actualDeviceY * ratioY;
    let halfX = half * ratioX;
    let halfY = half * ratioY;

    let cropX = Math.round(cropCX - halfX);
    let cropY = Math.round(cropCY - halfY);
    let cropW = Math.round(halfX * 2);
    let cropH = Math.round(halfY * 2);

    cropX = Math.max(0, Math.min(cropX, canvas.width - 1));
    cropY = Math.max(0, Math.min(cropY, canvas.height - 1));
    cropW = Math.max(1, Math.min(cropW, canvas.width - cropX));
    cropH = Math.max(1, Math.min(cropH, canvas.height - cropY));

    // diagnostic: save a downscaled full frame too, so we can see where the
    // window/cursor actually landed relative to the crop box
    try {
      const fullCanvas = document.createElement('canvas');
      const scale = 960 / canvas.width;
      fullCanvas.width = Math.round(canvas.width * scale);
      fullCanvas.height = Math.round(canvas.height * scale);
      const fctx = fullCanvas.getContext('2d');
      fctx.drawImage(canvas, 0, 0, fullCanvas.width, fullCanvas.height);
      // draw a red box where we cropped, scaled
      fctx.strokeStyle = 'red';
      fctx.lineWidth = 2;
      fctx.strokeRect(cropX * scale, cropY * scale, cropW * scale, cropH * scale);
      const fullDataURL = fullCanvas.toDataURL('image/png');
      await api.invoke('save-png', { label: label + '_FULLFRAME', dataURL: fullDataURL });
    } catch (diagErr) {
      log(`${label}: full-frame diagnostic save failed: ${diagErr.message}`);
    }

    const imageData = ctx.getImageData(cropX, cropY, cropW, cropH);
    const data = imageData.data;
    let darkCount = 0;
    const totalPixels = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      if (luma(data[i], data[i + 1], data[i + 2]) < 128) darkCount++;
    }

    let verdict = 'UNCLEAR';
    if (darkCount > 50) verdict = 'CURSOR';
    else if (darkCount < 10) verdict = 'NO_CURSOR';

    // save crop png
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = cropW;
    cropCanvas.height = cropH;
    cropCanvas.getContext('2d').putImageData(imageData, 0, 0);
    const dataURL = cropCanvas.toDataURL('image/png');
    const saveRes = await api.invoke('save-png', { label, dataURL });

    return {
      verdict,
      darkCount,
      totalPixels,
      videoWidth,
      videoHeight,
      cropX,
      cropY,
      cropW,
      cropH,
      pngPath: saveRes && saveRes.path,
      retries,
      actualCursorPointDIP: actualPoint,
      actualCursorDevicePx: { x: actualDeviceX, y: actualDeviceY },
    };
  }

  function stopStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach((t) => t.stop());
  }

  async function testMode1(screenInfo) {
    try {
      await api.invoke('reassert-cursor');
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const result = await analyzeStream(stream, 'mode1_default', screenInfo);
      stopStream(stream);
      return result;
    } catch (err) {
      return { verdict: 'ERROR', error: err.name + ': ' + err.message };
    }
  }

  async function testMode2(screenInfo) {
    const out = { direct: null, applyConstraints: null };

    // Attempt A: request with cursor:'never' directly in getDisplayMedia constraints
    try {
      await api.invoke('reassert-cursor');
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { cursor: 'never' },
      });
      const settings = stream.getVideoTracks()[0].getSettings();
      const result = await analyzeStream(stream, 'mode2_direct_never', screenInfo);
      stopStream(stream);
      out.direct = { ...result, settings };
    } catch (err) {
      out.direct = { verdict: 'ERROR', error: err.name + ': ' + err.message };
    }

    // Attempt B: get default stream, then applyConstraints({cursor:'never'})
    try {
      await api.invoke('reassert-cursor');
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = stream.getVideoTracks()[0];
      let applyErr = null;
      try {
        await track.applyConstraints({ cursor: 'never' });
      } catch (e2) {
        applyErr = e2.name + ': ' + e2.message;
      }
      const settings = track.getSettings();
      const result = await analyzeStream(stream, 'mode2_applyConstraints', screenInfo);
      stopStream(stream);
      out.applyConstraints = { ...result, settings, applyConstraintsError: applyErr };
    } catch (err) {
      out.applyConstraints = { verdict: 'ERROR', error: err.name + ': ' + err.message };
    }

    return out;
  }

  async function testMode3(screenInfo, sourceId) {
    if (!sourceId) {
      return { verdict: 'ERROR', error: 'no screen source id available' };
    }
    try {
      await api.invoke('reassert-cursor');
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
          },
        },
      });
      const result = await analyzeStream(stream, 'mode3_legacy', screenInfo);
      stopStream(stream);
      return result;
    } catch (err) {
      return { verdict: 'ERROR', error: err.name + ': ' + err.message };
    }
  }

  try {
    log('renderer: waiting for window to settle');
    await sleep(400);

    const screenInfo = await api.invoke('get-screen-info');
    log('screenInfo: ' + JSON.stringify(screenInfo));

    const moveRes = await api.invoke('window-ready-move-cursor');
    log('cursor move result: ' + JSON.stringify(moveRes));

    const screenSource = await api.invoke('get-screen-source');
    log('screenSource: ' + JSON.stringify(screenSource));

    const results = {};

    log('running mode1...');
    results.mode1_default = await testMode1(screenInfo);
    log('mode1 result: ' + JSON.stringify(results.mode1_default));

    log('running mode2...');
    results.mode2 = await testMode2(screenInfo);
    log('mode2 result: ' + JSON.stringify(results.mode2));

    log('running mode3...');
    results.mode3_legacy = await testMode3(screenInfo, screenSource && screenSource.id);
    log('mode3 result: ' + JSON.stringify(results.mode3_legacy));

    log('running mode4 (main process)...');
    results.mode4_desktopCapturer = await api.invoke('capture-mode4');
    log('mode4 result: ' + JSON.stringify(results.mode4_desktopCapturer));

    results.screenInfo = screenInfo;

    api.send('final-results', results);
  } catch (err) {
    api.send('fatal-error', (err && err.stack) || String(err));
  }
})();

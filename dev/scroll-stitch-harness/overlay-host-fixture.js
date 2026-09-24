// Browser integration fixture: exercises the real overlay/engine with a
// deterministic host, without injecting input into the user's desktop.
(() => {
  const config = window.__captureTestConfig || {};
  const W = 360, H = 300, TOP = config.chrome ? 16 : 0, BOTTOM = config.chrome ? 20 : 0;
  const CONTENT = H - TOP - BOTTOM, PAGE = config.pageHeight || 1000;
  let arm, ready, disarm, y = 0, token = 0, grabs = 0, animation = 0;
  const state = window.captureTest = { ticks: [], commits: [], cancelled: 0, pending: 0, grabs: 0, failedGrabs: 0 };
  function hash(n) {
    n = Math.imul(n ^ (n >>> 16), 2246822519);
    n = Math.imul(n ^ (n >>> 13), 3266489917);
    return (n ^ (n >>> 16)) >>> 0;
  }
  function pixels(y0, height = H, assembled = false) {
    const data = new Uint8ClampedArray(W * height * 4);
    for (let row = 0; row < height; row++) for (let x = 0; x < W; x++) {
      const fixed = row < TOP || row >= height - BOTTOM;
      const fy = row >= height - BOTTOM ? H - (height - row) : row;
      const absoluteY = row - TOP + (assembled ? 0 : y0);
      const ad = config.ads && x >= 140 && x < 220 && row >= 70 && row < 190;
      const moving = config.neverSettles && state.ticks.length > 0;
      const n = hash(x * 12347 + (fixed ? fy - 10000 : absoluteY) * 97531 + (ad || moving ? animation * 73267 : 0));
      const p = (row * W + x) * 4;
      data[p] = n & 255; data[p + 1] = (n >>> 8) & 255; data[p + 2] = (n >>> 16) & 255; data[p + 3] = 255;
      if (config.floating && x >= W - 100 && x < W - 10 && row >= height - 54 && row < height - 12) {
        const shade = (row - (height - 54)) % 13 < 4 && x % 17 < 10 ? 245 : 100;
        for (let c = 0; c < 3; c++) data[p + c] = Math.round(data[p + c] * 0.35 + shade * 0.65);
      }
    }
    return data;
  }
  state.rearm = () => {
    token++; y = 0; grabs = 0;
    arm({ mode: 'scroll', scaleFactor: 1, shotUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=',
      test: { autoscroll: !!config.autoStart, rect: { x: config.right ? 160 : 20, y: 20, w: W, h: H } } });
  };
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    value: async () => { throw new Error('fixture: use the IPC frame source'); },
  });
  window.overlayHost = {
    onArm(fn) { arm = fn; }, onDisarm(fn) { disarm = fn; }, onScrollReady(fn) { ready = fn; },
    ready() { state.rearm(); },
    scrollStart() { ready({ cursorPos: { x: 800, y: 600 } }); },
    getCursor: async () => ({ x: 800, y: 600 }),
    setIgnoreMouse() {},
    cancel() { state.cancelled++; disarm(); },
    grabFrame: async () => {
      grabs++; state.grabs++;
      const capturedY = y;
      if (config.hang && grabs > 2) await new Promise(() => {});
      if (config.grabDelay) await new Promise(resolve => setTimeout(resolve, config.grabDelay));
      if (config.failures && grabs >= 5 && grabs <= 11) { state.failedGrabs++; return null; }
      if (config.ads || config.neverSettles) animation++;
      return { width: config.resize && grabs > 4 ? W + 1 : W, height: H, data: pixels(capturedY), rgba: true };
    },
    autoScrollTick: async (notches, options) => {
      state.ticks.push({ notches, legacy: options.legacy, at: performance.now(), y });
      if (config.blocked || (config.legacy && !options.legacy)) return { ok: true };
      const thisToken = token;
      const speed = config.overshoot && state.ticks.length > 1 ? 160 : 65;
      state.pending++;
      setTimeout(() => {
        state.pending--;
        if (thisToken === token) y = Math.max(0, Math.min(PAGE - CONTENT, y - notches * speed));
      }, config.delay || 0);
      return { ok: true };
    },
    scrollCommit: async ({ png, width, height }) => {
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
      const cv = document.createElement('canvas'); cv.width = width; cv.height = height;
      const ctx = cv.getContext('2d'); ctx.drawImage(bitmap, 0, 0);
      const actual = ctx.getImageData(0, 0, width, height).data;
      const expected = pixels(0, height, true);
      let mismatches = 0;
      for (let p = 0; p < actual.length; p += 4) {
        const x = (p / 4) % W;
        if (config.ads && x >= 140 && x < 220) continue;
        if (actual[p] !== expected[p] || actual[p + 1] !== expected[p + 1] || actual[p + 2] !== expected[p + 2]) mismatches++;
      }
      state.commits.push({ width, height, mismatches, dataUrl: cv.toDataURL('image/png') });
      bitmap.close();
    },
  };
})();

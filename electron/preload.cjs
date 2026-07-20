// ===== MechMark renderer host bridge (Phase 2) =====
// Exposes a minimal, safe API to the page. Never expose ipcRenderer or node
// primitives directly — only the curated surface below.
// CommonJS (.cjs): preload scripts run in a CJS context even when the project
// is "type":"module".
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mechmarkHost', {
  isElectron: true,
  platform: process.platform,
  // main → renderer: a captured screenshot arrives as a PNG data: URL.
  onCapture(cb) {
    ipcRenderer.on('mechmark:capture', (_e, dataUrl) => cb(dataUrl));
  },
  // main → renderer: a capture attempt failed (e.g. no source matched a display).
  onCaptureError(cb) {
    ipcRenderer.on('mechmark:capture-error', (_e, message) => cb(message));
  },
  // renderer → main: optionally trigger a capture (same as the global hotkey).
  requestCapture() {
    ipcRenderer.send('mechmark:request-capture');
  },
  // Capture-hotkey customization. getHotkey() -> current accelerator string;
  // setHotkey(accel) -> { ok, hotkey } (ok:false if the combo is already taken).
  getHotkey() {
    return ipcRenderer.invoke('mechmark:get-hotkey');
  },
  setHotkey(accelerator) {
    return ipcRenderer.invoke('mechmark:set-hotkey', accelerator);
  },
  // Launch-at-login toggle. getStartOnBoot() -> boolean (current OS state);
  // setStartOnBoot(enabled) -> boolean (resulting state).
  getStartOnBoot() {
    return ipcRenderer.invoke('mechmark:get-start-on-boot');
  },
  setStartOnBoot(enabled) {
    return ipcRenderer.invoke('mechmark:set-start-on-boot', enabled);
  },
  // Local OCR (electron/ocr.js, via main.js's 'mechmark:ocr' handler).
  // pngDataUrl: a "data:image/png;base64,..." string. Resolves with
  // { ok:true, engineLanguage, zhHantAvailable, lines:[{text, words:[{text,x,y,w,h}]}] }
  // on success or { ok:false, error } on failure — never rejects.
  ocrRecognize(pngDataUrl) {
    return ipcRenderer.invoke('mechmark:ocr', pngDataUrl);
  },
  // OS clipboard image fallback (main.js's 'clipboard:read-image' handler).
  // Resolves with the PNG bytes as a Uint8Array (Node's Buffer, a Uint8Array
  // subclass, crosses the structured-clone IPC boundary as a plain
  // Uint8Array — there's no Node Buffer global in the renderer), or null when
  // the OS clipboard has no readable image — used when the renderer's own
  // e.clipboardData.items has no image/* entry (e.g. pasting from PowerPoint,
  // whose EMF + registered "PNG" formats Chromium doesn't surface as image/*
  // on the DOM paste event).
  readClipboardImage() {
    return ipcRenderer.invoke('clipboard:read-image');
  },
});

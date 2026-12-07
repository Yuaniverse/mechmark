// ===== MechMark renderer host bridge (Phase 2) =====
// Exposes a minimal, safe API to the page. Never expose ipcRenderer or node
// primitives directly — only the curated surface below.
// CommonJS (.cjs): preload scripts run in a CJS context even when the project
// is "type":"module".
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mechmarkHost', {
  isElectron: true,
  platform: process.platform,
  pinImage(payload) {
    return ipcRenderer.invoke('mechmark:pin-image', payload);
  },
  // main → renderer: a captured screenshot arrives as a PNG data: URL.
  onCapture(cb) {
    ipcRenderer.on('mechmark:capture', (_e, dataUrl) => cb(dataUrl));
  },
  // main → renderer: a capture attempt failed (e.g. no source matched a display).
  onCaptureError(cb) {
    ipcRenderer.on('mechmark:capture-error', (_e, message) => cb(message));
  },
  // main -> renderer: a validated image chosen through Explorer "Open with".
  // Only a basename, fixed MIME, and bytes cross the bridge; no filesystem
  // path or general file-reading primitive is exposed to page code.
  onOpenFile(cb, onError) {
    if (typeof cb !== 'function') return () => {};
    let busy = false;
    const finish = (requestId, ok) => {
      busy = false;
      ipcRenderer.send('mechmark:open-file-result', { requestId, ok });
    };
    const handler = async (_e, payload, requestId) => {
      if (busy) return;
      busy = true;
      let ok = false;
      try { ok = (await cb(payload)) !== false; }
      catch (err) { console.error('[mechmark] onOpenFile callback failed:', err); }
      finally { finish(requestId, ok); }
    };
    const errorHandler = (_e, payload, requestId) => {
      try { if (typeof onError === 'function') onError(payload); }
      finally { finish(requestId, false); }
    };
    ipcRenderer.on('mechmark:open-file', handler);
    ipcRenderer.on('mechmark:open-file-error', errorHandler);
    // Main holds startup requests until this listener is installed.
    ipcRenderer.send('mechmark:open-file-ready');
    return () => {
      ipcRenderer.removeListener('mechmark:open-file', handler);
      ipcRenderer.removeListener('mechmark:open-file-error', errorHandler);
    };
  },
  // renderer → main: optionally trigger a capture (same as the global hotkey).
  requestCapture() {
    ipcRenderer.send('mechmark:request-capture');
  },
  // Capture-hotkey customization.
  // getHotkey() -> { hotkey, registered, default } — `registered` is false when
  // the persisted hotkey failed to bind with the OS (e.g. another app owns it).
  // setHotkey(accel) -> { ok, hotkey, reason? } — reason is 'taken' | 'invalid'
  // when ok is false; `hotkey` is the accel that ended up live (the new one on
  // success, the restored previous one on failure).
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
  // 複製給 PPT (main.js's 'clipboard:write-office-shapes'). bytes: Uint8Array
  // zip built by src/ppt-export.js. Resolves { ok } / { ok:false, error }.
  writeOfficeShapes(bytes) {
    return ipcRenderer.invoke('clipboard:write-office-shapes', bytes);
  },
  // Recent screenshot history (electron/main.js's 'mechmark:recent-*'
  // handlers). Just like readClipboardImage() above, any PNG bytes returned
  // here (thumb()/read()) cross the structured-clone IPC boundary as a plain
  // Uint8Array in the renderer — there's no Node Buffer global on that side.
  recent: {
    // -> { ok, entries } — metadata only, no pixel bytes.
    list() {
      return ipcRenderer.invoke('mechmark:recent-list');
    },
    // -> Uint8Array | null (null if the entry has no thumbnail on disk).
    thumb(id) {
      return ipcRenderer.invoke('mechmark:recent-thumb', id);
    },
    // which: 'orig' for the pristine capture-time PNG (falls back to the
    // edited PNG if no .orig.png exists), anything else for the current
    // (possibly edited) re-editable PNG. -> Uint8Array | null.
    read(id, which = 'scene') {
      return ipcRenderer.invoke('mechmark:recent-read', id, which);
    },
    // payload: { id, png, thumb, orig, name, w, h, objectCount }; png/thumb/
    // orig are Uint8Array (orig may be null). -> { ok, entry } | { ok:false, error }.
    save(payload) {
      return ipcRenderer.invoke('mechmark:recent-save', payload);
    },
    // -> { ok } | { ok:false, error }.
    remove(id) {
      return ipcRenderer.invoke('mechmark:recent-remove', id);
    },
    // -> { ok } | { ok:false, error }.
    setPinned(id, pinned) {
      return ipcRenderer.invoke('mechmark:recent-set-pinned', id, pinned);
    },
    // Kept-count setting (filmstrip's own "..." menu), separate from the
    // hotkey/start-on-boot settings above since it lives next to the other
    // recent-history calls. getLimit() -> number; setLimit(n) -> { ok, limit }.
    getLimit() {
      return ipcRenderer.invoke('mechmark:recent-get-limit');
    },
    setLimit(n) {
      return ipcRenderer.invoke('mechmark:recent-set-limit', n);
    },
  },
});

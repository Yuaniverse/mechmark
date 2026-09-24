// ===== Recent capture history: renderer-side state manager (Phase 4a) =====
// Bridges the canvas engine (Scene) to the Electron-side history store exposed
// via window.mechmarkHost.recent (see electron/main.js — implemented by a
// separate track; this module only ever calls that interface, never touches
// its files). This is deliberately state/persistence-only: no DOM is created
// here. The filmstrip UI landing in the next phase subscribes via onChanged()
// to know when to redraw; it owns all the markup.
//
// Browser build (no Electron bridge) must behave identically minus
// persistence — every method here is a safe no-op when `available` is false,
// so main.js never needs an `isElectron` branch just to stay crash-free.

import { sceneToPngBlob, sceneToThumbBlob } from './io.js';

// Trailing-edge debounce for autosave. Deliberately long: sceneToPngBlob()
// rasterises the whole base image via toDataURL, which runs ~50-150ms at
// 1080p — firing that on every stroke would be felt as input lag, so we only
// pay for it once the user actually stops interacting.
const SAVE_DEBOUNCE_MS = 2000;

export function initRecent({ scene, loadFromBlob, getFilename, toast, encodeScene = null }) {
  const host = () => window.mechmarkHost?.recent;
  const available = !!window.mechmarkHost?.recent;

  let currentId = null;   // history entry id backing the live scene, null = not yet created
  let dirty = false;      // scene has changed since the last successful save
  let changeRevision = 0; // prevents an older save from clearing newer edits
  let saveQueueDepth = 0; // queued + in-flight saves; used by flush() to await full drain
  let saveTail = Promise.resolve(true); // serial save queue, always resolves to a success boolean
  let generation = 0;    // changes whenever the live scene is attached to a different history entry
  let timer = null;       // debounce timer handle
  // Sticky after the first failed save this session — avoids re-attempting
  // (and re-toasting) on every subsequent scene change once persistence is
  // known to be broken (e.g. disk full, permissions).
  let saveFailed = false;
  const listeners = new Set();

  function emitChanged() {
    for (const fn of listeners) { try { fn(); } catch { /* a bad listener must not break saving */ } }
  }

  async function toBytes(blob) {
    return new Uint8Array(await blob.arrayBuffer());
  }

  // Snapshot the current base image, unmodified, as PNG bytes. Only needed
  // when minting a brand-new history entry (see beginNew) — every later
  // autosave passes orig: null so the main process keeps that pristine
  // screenshot untouched even as the annotated scene changes underneath it.
  async function captureOrigBytes() {
    if (!scene.baseImage) return null;
    const w = scene.imageSize?.w || scene.baseImage.naturalWidth || scene.baseImage.width;
    const h = scene.imageSize?.h || scene.baseImage.naturalHeight || scene.baseImage.height;
    if (!w || !h) return null;
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(scene.baseImage, 0, 0, w, h);
    const blob = await new Promise((resolve) => cv.toBlob(resolve, 'image/png'));
    return blob ? toBytes(blob) : null;
  }

  async function prepareSaveBytes(isNew) {
    if (encodeScene) return encodeScene({ scene, isNew });
    const [pngBlob, thumbBlob, origBytes] = await Promise.all([
      sceneToPngBlob(scene),
      sceneToThumbBlob(scene),
      isNew ? captureOrigBytes() : Promise.resolve(null),
    ]);
    return {
      png: await toBytes(pngBlob),
      thumb: await toBytes(thumbBlob),
      orig: origBytes,
    };
  }

  // Renders the scene to PNG/thumb bytes and hands them to the host. `nameOverride`
  // lets beginNew() pin the name it was called with rather than relying on
  // getFilename() already having been updated by the time this runs.
  async function doSave(nameOverride) {
    if (!available) return true;
    if (saveFailed) return false;
    // Insurance against noteRestored()'s leftover debounce timer (and any
    // other spurious scheduleSave() firing): if we already have a backing
    // entry and nothing has changed since it was last written, there is
    // nothing to do. beginNew() always sets dirty = true before calling
    // runSave(), so this can never swallow the "mint a brand-new entry"
    // path — only the "re-save an unchanged existing entry" path.
    if (!dirty && currentId != null) return true;
    // Never create a history entry for an empty scene (e.g. right after
    // scene.reset(), before a new image has landed). beginNew() may have just
    // set currentId = null for this call to bail out here (e.g. the scene was
    // cleared without a replacement image landing yet) — that null is part of
    // the state onChanged subscribers observe via `currentId`, so it must be
    // announced here too, same as the success path below.
    if (!scene.baseImage && !scene.objects.length) { dirty = false; emitChanged(); return true; }

    // Snapshot everything this save round needs to write BEFORE the first
    // await. sceneToPngBlob/sceneToThumbBlob take ~50-150ms, and during that
    // window the live scene can be swapped out from under this in-flight
    // save (e.g. capture hotkey fires -> flush() -> scene.reset() -> a new
    // image loads -> beginNew() sets currentId = null for the NEW scene).
    // If id/name/w/h/objectCount were read only after awaiting, this save
    // would silently write the OLD scene's rendered content under the NEW
    // scene's (null) identity — creating a bogus duplicate entry while the
    // old entry's real last edit is lost. Snapshotting up front pins this
    // save to the entry it was actually scheduled for.
    const entryId = currentId;
    const entryGeneration = generation;
    const entryRevision = changeRevision;
    const isNew = entryId == null;
    const name = nameOverride ?? getFilename();
    const w = scene.imageSize?.w || 0;
    const h = scene.imageSize?.h || 0;
    const objectCount = scene.objects.length;

    const encoded = await prepareSaveBytes(isNew);
    const payload = {
      id: entryId,
      png: encoded.png,
      thumb: encoded.thumb,
      orig: encoded.orig,
      name,
      w,
      h,
      objectCount,
    };
    let res;
    try { res = await host()?.save(payload); }
    catch (err) { res = { ok: false, error: err?.message }; }
    if (!res || !res.ok) {
      if (!saveFailed) { saveFailed = true; toast?.('截圖歷史存檔失敗', true); }
      return false;
    }
    // Only claim the result (and mark clean) if nothing re-pointed the live
    // scene at a different entry while we were awaiting above — otherwise
    // we'd stomp a newer currentId set by beginNew()/noteRestored() with
    // this stale save's id, and/or wrongly mark a fresh, not-yet-saved
    // scene as dirty = false just because an unrelated older save finished.
    if (entryGeneration === generation && entryId === currentId) {
      currentId = res.entry?.id ?? currentId;
      if (entryRevision === changeRevision) dirty = false;
    }
    emitChanged();
    return true;
  }

  // Every caller gets a promise for its position in the serial queue. In
  // particular flush() called during an in-flight save now waits until the
  // complete queue drains instead of returning immediately after setting a
  // boolean flag. All failures resolve false so destructive callers can stop.
  function runSave(nameOverride) {
    saveQueueDepth++;
    const task = saveTail.then(async () => {
      try { return await doSave(nameOverride); }
      catch (err) {
        if (!saveFailed) { saveFailed = true; toast?.('截圖歷史存檔失敗', true); }
        console.error('[mechmark] recent save failed:', err);
        return false;
      } finally {
        saveQueueDepth--;
      }
    });
    saveTail = task;
    return task;
  }

  function scheduleSave() {
    if (!available || saveFailed) return;
    dirty = true;
    changeRevision++;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; runSave(); }, SAVE_DEBOUNCE_MS);
  }

  // Every scene mutation (draw, undo, image load) marks the current entry
  // dirty and (re)arms the debounce. No-ops entirely in the browser build.
  scene.onChange(() => scheduleSave());

  const api = {
    available,
    get currentId() { return currentId; },

    // Called when a new base image lands from outside the history timeline
    // (screen capture, paste, drag-drop, file open). Detaches from whatever
    // entry the previous scene belonged to and immediately persists a new
    // one (bypassing the debounce) so the filmstrip has something to show
    // right away, and so the pristine `orig` capture is grabbed before any
    // annotation touches it.
    beginNew(name) {
      generation++;
      currentId = null;
      dirty = true;
      changeRevision++;
      if (!available) return Promise.resolve(true);
      if (timer) { clearTimeout(timer); timer = null; }
      return runSave(name);
    },

    // Called after restoring a scene from history — the live scene is now
    // exactly what's on disk for `id`, so mark it clean rather than treating
    // the restore itself as a pending edit.
    noteRestored(id) {
      generation++;
      currentId = id;
      dirty = false;
      // loadFromBlob() (scene.reset() + loadImageInto(), called just before
      // this) already fired scene.onChange -> scheduleSave() at least once,
      // arming a 2s debounce timer for a scene that was merely restored, not
      // actually edited. Left alone, that timer would fire later and do a
      // wasted full PNG re-encode + disk write (and bump updatedAt) on an
      // untouched entry. doSave()'s own "!dirty && currentId != null" guard
      // would also no-op it by then, but clearing the timer here means it
      // never even fires.
      if (timer) { clearTimeout(timer); timer = null; }
      // currentId is part of the state onChanged subscribers observe (e.g.
      // the filmstrip's active-item highlight), so any change to it must be
      // announced here rather than leaving callers to remember to refresh
      // themselves — otherwise every current and future caller of restore()
      // would need its own bolt-on refresh to avoid showing a stale active
      // item.
      emitChanged();
    },

    // Detach the live scene from whatever history entry it used to belong to,
    // without minting a replacement (unlike beginNew(), which detaches and
    // then immediately persists a new entry). Used when the canvas is cleared
    // back to a blank document (btn-new "start fresh") rather than replaced
    // with a new image: the outgoing scene was already flushed to its own
    // entry by the caller, so leaving currentId pointing at it would mean the
    // next autosave — once the user starts drawing on the now-blank canvas —
    // silently overwrites that entry's saved PNG with unrelated new content,
    // instead of it staying put as a clean, restorable history snapshot. The
    // next base image load re-attaches naturally via beginNew().
    detach() {
      if (timer) { clearTimeout(timer); timer = null; }
      generation++;
      currentId = null;
      dirty = false;
      emitChanged();
    },

    async flush() {
      if (!available) return true;
      // Re-check after every await: the scene may emit while an earlier save
      // is blocked in encoding/IPC. That older save intentionally leaves
      // dirty=true via the revision guard, so flush must schedule another save
      // before reporting that it is safe for a caller to replace the scene.
      for (;;) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (saveFailed) return false;
        if (saveQueueDepth) {
          if (await saveTail === false) return false;
          continue;
        }
        if (!dirty) return true;
        if (await runSave() === false) return false;
      }
    },

    // which: 'scene' reattaches to the existing entry (further edits keep
    // autosaving into it); 'orig' is a deliberate clean restart from the
    // untouched screenshot, so it's routed through beginNew (fromHistory:
    // null) rather than overwriting the entry's existing annotations.
    async restore(id, which = 'scene') {
      if (!available) return false;
      // Flush whatever the user was just doing to ITS entry before swapping
      // the live scene out from under it.
      if (await api.flush() === false) return false;
      let bytes;
      try { bytes = await host()?.read(id, which); } catch { bytes = null; }
      if (!bytes) { toast?.('讀取失敗', true); return false; }
      const entries = await api.list();
      const entry = entries.find((e) => e.id === id);
      const blob = new Blob([bytes], { type: 'image/png' });
      await loadFromBlob(blob, { fromHistory: which === 'orig' ? null : id, name: entry?.name });
      return true;
    },

    async list() {
      if (!available) return [];
      const res = await host()?.list();
      return res?.entries || [];
    },

    async thumb(id) {
      if (!available) return null;
      const bytes = await host()?.thumb(id);
      return bytes ?? null;
    },

    async remove(id) {
      if (!available) return;
      const res = await host()?.remove(id);
      if (currentId === id) currentId = null;
      emitChanged();
      return res;
    },

    async setPinned(id, pinned) {
      if (!available) return;
      const res = await host()?.setPinned(id, pinned);
      emitChanged();
      return res;
    },

    // Filmstrip UI (next phase) subscribes here to know when to redraw the
    // list (new/updated/removed entries). Safe to call regardless of
    // `available` — listeners simply never fire in the browser build.
    onChanged(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  return api;
}

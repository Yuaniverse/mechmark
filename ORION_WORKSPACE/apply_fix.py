# -*- coding: utf-8 -*-
import re, sys, io, os
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
ROOT = r'D:\Coding Project\mechmark'

E = []
def rep(f, old, new): E.append((f, old, new))

# ---------- scene.js ----------
rep('src/scene.js',
"""    this.imageHasAlpha = false; // true if baseImage carries transparency (background removed)
    this._undo = [];""",
"""    this.imageHasAlpha = false; // true if baseImage carries transparency (background removed)
    // Display-only image for an uncommitted preview (e.g. background removal).
    // Never saved, exported, copied or snapshotted: those always use baseImage.
    this.previewImage = null;
    this._undo = [];""")
rep('src/scene.js',
"""    this.imageHasAlpha = !!snap.alpha;
    this._emit();
  }""",
"""    this.imageHasAlpha = !!snap.alpha;
    this.previewImage = null;
    this._emit();
  }

  // Announce an in-place edit that happened after its commit() snapshot, such
  // as the final position of a drag. Listeners (autosave, copy size, UI) then
  // see the finished state instead of only the pre-edit commit notification.
  notifyChanged() { this._emit(); }""")
rep('src/scene.js',
"""    this.imageHasAlpha = hasAlpha;
    this._emit();
  }""",
"""    this.imageHasAlpha = hasAlpha;
    this.previewImage = null;
    this._emit();
  }""")

# ---------- app.js ----------
rep('src/app.js',
"""    // base image
    if (this.scene.baseImage) {
      if (this.scene.imageHasAlpha) {""",
"""    // base image, or a display-only preview that is never saved/exported
    const shownImage = this.scene.previewImage || this.scene.baseImage;
    if (shownImage) {
      if (this.scene.previewImage || this.scene.imageHasAlpha) {""")
rep('src/app.js',
"""      ctx.drawImage(this.scene.baseImage, 0, 0, this.scene.imageSize.w, this.scene.imageSize.h);""",
"""      ctx.drawImage(shownImage, 0, 0, this.scene.imageSize.w, this.scene.imageSize.h);""")

# ---------- select.js ----------
rep('src/tools/select.js',
"""  onPointerUp(p, env) {
    if (drag?.kind === 'marquee') {""",
"""  onPointerUp(p, env) {
    // commit() fired before the first move. Announce the final in-place
    // position as well, so a drag longer than the autosave delay is saved.
    if (drag?.committed) env.scene.notifyChanged?.();
    if (drag?.kind === 'marquee') {""")

# ---------- bgremove.js ----------
rep('src/tools/bgremove.js',
"""// Preview lifecycle invariant: nothing is committed to undo history until
// "套用". While a preview is open, scene.baseImage is swapped by direct
// assignment (bypassing scene.setImage) so no snapshot/onChange fires for
// it. See applyPreview() for why the pre-preview image must be restored
// BEFORE scene.commit() runs.""",
"""// Preview lifecycle invariant: nothing is committed to undo history until
// "套用". While a preview is open it is shown through scene.previewImage,
// which is display-only: scene.baseImage stays the original, so autosave,
// copy, save and undo snapshots never contain an unapplied preview.""")
rep('src/tools/bgremove.js',
"""    // Direct assignment on purpose: no commit/onChange while merely previewing,
    // so undo history stays untouched until the user actually applies.
    scene.baseImage = prev.cv;
    scene.imageHasAlpha = true;
    app.requestRender();""",
"""    // Display-only: no commit/onChange while merely previewing, and the
    // original stays in baseImage for autosave/copy/export until 套用.
    scene.previewImage = prev.cv;
    app.requestRender();""")
rep('src/tools/bgremove.js',
"""  // Order matters: restore the pre-preview image FIRST. scene._snapshot()
  // stores baseImage by reference, so committing while the preview canvas is
  // still installed would snapshot the preview (not the original) for undo.
  scene.baseImage = prev.orig;
  scene.imageHasAlpha = prev.origAlpha;
  internalMutation = true;""",
"""  // The preview was display-only, so baseImage is still the original and the
  // undo snapshot below captures the pre-matte image.
  scene.previewImage = null;
  internalMutation = true;""")
rep('src/tools/bgremove.js',
"""  if (deps?.scene) { deps.scene.baseImage = prev.orig; deps.scene.imageHasAlpha = prev.origAlpha; }""",
"""  if (deps?.scene) deps.scene.previewImage = null;""")
rep('src/tools/bgremove.js',
"""// If the image/objects changed from OUTSIDE this session (new capture, undo,
// open file, drag-drop, …) discard the session WITHOUT restoring baseImage —
// the external change has already replaced it with something else, so
// restoring `prev.orig` here would clobber that change.
function onSceneChange() {
  if (prev && !internalMutation) {
    prev = null;""",
"""// If the image/objects changed from OUTSIDE this session (new capture, undo,
// open file, drag-drop, …) discard the session. Only the display-only preview
// is dropped; baseImage already holds whatever the external change set.
function onSceneChange() {
  if (prev && !internalMutation) {
    if (deps?.scene) deps.scene.previewImage = null;
    prev = null;""")

# ---------- main.js ----------
rep('src/main.js',
"""  if (f) { await loadImageInto(scene, f); await afterImage(); }
});
const copyPanel""",
"""  if (f) await replaceDocumentWithImage(f, '開啟圖片失敗');
});
const copyPanel""")
rep('src/main.js',
"""const copyPanel = initCopyPanel({ scene, canvas, toast, canUse: () => !activeEditor && !fcfEditor.isOpen() });
document.getElementById('btn-save').addEventListener('click', async () => {
  try {""",
"""const copyPanel = initCopyPanel({ scene, canvas, toast, canUse: () => !activeEditor && !fcfEditor.isOpen() && !blockedByBgPreview() });
// An unapplied 去背 preview is display-only; copying or saving now would use
// the original image, so ask the user to apply or cancel it first.
function blockedByBgPreview() {
  if (!bgApi?.isPreviewOpen()) return false;
  toast('請先「套用」或「取消」去背預覽', true);
  return true;
}
document.getElementById('btn-save').addEventListener('click', async () => {
  if (blockedByBgPreview()) return;
  try {""")
rep('src/main.js',
"""  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    savePNG(""",
"""  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (blockedByBgPreview()) return;
    savePNG(""")
rep('src/main.js',
"""      if (o) app.env.typeFor(o.kind)?.translate?.(o, dx, dy);
    }
    app.requestRender();""",
"""      if (o) app.env.typeFor(o.kind)?.translate?.(o, dx, dy);
    }
    // One undo step per burst, but autosave must see every finished position.
    scene.notifyChanged();
    app.requestRender();""")
rep('src/main.js',
"""    e.preventDefault();
    try {
      await loadImageInto(scene, imageItem.getAsFile());
      await afterImage();
    } catch {
      toast('貼上圖片失敗', true);
    }
    return;""",
"""    e.preventDefault();
    await replaceDocumentWithImage(imageItem.getAsFile(), '貼上圖片失敗');
    return;""")
rep('src/main.js',
"""        e.preventDefault();
        try {
          await loadImageInto(scene, new Blob([bytes], { type: 'image/png' }));
          await afterImage();
        } catch {
          toast('貼上圖片失敗', true);
        }
        return;""",
"""        e.preventDefault();
        await replaceDocumentWithImage(new Blob([bytes], { type: 'image/png' }), '貼上圖片失敗');
        return;""")
rep('src/main.js',
"""    try {
      await loadImageInto(scene, new Blob([svgText], { type: 'image/svg+xml' }));
      await afterImage();
    } catch {
      toast('貼上圖片失敗', true);
    }
    return;""",
"""    await replaceDocumentWithImage(new Blob([svgText], { type: 'image/svg+xml' }), '貼上圖片失敗');
    return;""")
rep('src/main.js',
"""  if (f) { await loadImageInto(scene, f); await afterImage(); }
});
// opts.name""",
"""  if (f) await replaceDocumentWithImage(f, '開啟圖片失敗');
});
// opts.name""")
rep('src/main.js',
"""  await afterImage(opts);
  app.requestRender();
}
""",
"""  await afterImage(opts);
  app.requestRender();
}

// Move a separately decoded scene into the live one. With recent history the
// outgoing document is already saved there, so the new image starts a fresh
// undo history (same as a capture). The plain browser build has no history,
// so the swap stays undoable instead.
function adoptStagedScene(staged) {
  if (recent.available) scene.reset(); else scene.commit();
  scene.setImage(
    staged.baseImage,
    staged.imageSize?.w || 0,
    staged.imageSize?.h || 0,
    staged.imageHasAlpha,
  );
  scene.setObjects(staged.objects);
  app.requestRender();
}

// Replace the document with a user-supplied image (open picker, paste,
// drag-drop). Decode away from the live scene first so a bad file leaves the
// current work untouched, then save the outgoing document before swapping.
// Calls run one at a time so two quick pastes cannot interleave.
let replaceImageTail = Promise.resolve();
function replaceDocumentWithImage(blob, failMessage) {
  const run = async () => {
    if (!blob) { toast(failMessage, true); return false; }
    const staged = new Scene();
    try {
      await loadImageInto(staged, blob);
    } catch (err) {
      console.error('[mechmark] image load failed:', err);
      toast(failMessage, true);
      return false;
    }
    if (await recent.flush() === false) {
      toast('目前工作無法儲存，已取消載入新圖片', true);
      return false;
    }
    adoptStagedScene(staged);
    return afterImage();
  };
  const task = replaceImageTail.then(run);
  replaceImageTail = task.catch(() => false);
  return task;
}
""")
rep('src/main.js',
"""  adopt(staged) {
    scene.reset();
    scene.setImage(
      staged.baseImage,
      staged.imageSize?.w || 0,
      staged.imageSize?.h || 0,
      staged.imageHasAlpha,
    );
    scene.setObjects(staged.objects);
    app.requestRender();
  },""",
"""  adopt: adoptStagedScene,""")

# ---------- apply (all-or-nothing) ----------
contents = {}
for f, _, _ in E:
    if f not in contents:
        contents[f] = open(os.path.join(ROOT, f), 'rb').read().decode('utf-8')
for f, old, new in E:
    text = contents[f]
    pat = re.escape(old).replace('\\\n', '\r?\n').replace('\n', '\r?\n')
    ms = list(re.finditer(pat, text))
    if len(ms) != 1:
        print(f'ABORT {f}: {len(ms)} matches for: {old[:70]!r}')
        sys.exit(1)
    m = ms[0]
    nl = '\r\n' if '\r\n' in m.group(0) or ('\n' not in m.group(0) and text.count('\r\n') > text.count('\n') / 2) else '\n'
    contents[f] = text[:m.start()] + new.replace('\n', nl) + text[m.end():]
for f, text in contents.items():
    p = os.path.join(ROOT, f)
    before = os.path.getsize(p)
    open(p, 'wb').write(text.encode('utf-8'))
    print(f'OK {f}: {before} -> {os.path.getsize(p)} bytes')

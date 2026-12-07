// ===== Document model (PRD §11 FR-GEN) =====
// Ordered object list (z = draw order; later-drawn on top). Undo via snapshots
// of the object list. Each object: { id, kind, style, ...geometry }.

let _id = 1;
export const nextId = () => `o${_id++}`;

// Advance the id counter so ids allocated after a restored scene never
// collide with ids that came in with it (e.g. loading a re-editable PNG).
// Ids follow the `o<number>` pattern from nextId() above; any other id
// shape (e.g. baseline's `groupId` strings) is simply ignored.
export function ensureIdCounterAbove(objects) {
  let max = 0;
  for (const o of objects || []) {
    const m = /^o(\d+)$/.exec(o?.id || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  if (max >= _id) _id = max + 1;
}

export class Scene {
  constructor() {
    this.objects = [];
    this._objectsById = new Map();
    this.baseImage = null;   // HTMLImage/Canvas of the captured screenshot
    this.imageSize = null;   // { w, h } in world px
    this.imageHasAlpha = false; // true if baseImage carries transparency (background removed)
    // Display-only image for an uncommitted preview (e.g. background removal).
    // Never saved, exported, copied or snapshotted: those always use baseImage.
    this.previewImage = null;
    this.balloonNumbering = null; // independent numeric/letter sequence state
    this._undo = [];
    this._redo = [];
    this._onChange = new Set();
  }

  onChange(fn) { this._onChange.add(fn); return () => this._onChange.delete(fn); }
  _emit() { this._onChange.forEach((fn) => fn(this)); }

  get canUndo() { return this._undo.length > 0; }
  get canRedo() { return this._redo.length > 0; }

  // Snapshot includes document numbering state as well as objects and image.
  _snapshot() {
    return {
      objs: JSON.stringify(this.objects), image: this.baseImage,
      size: this.imageSize, alpha: this.imageHasAlpha,
      balloonNumbering: JSON.stringify(this.balloonNumbering),
    };
  }
  _reindexObjects() {
    this._objectsById = new Map();
    for (const obj of this.objects) {
      // Preserve Array.find()'s historical first-match behaviour if malformed
      // imported data contains duplicate ids. Normal scenes use unique ids.
      if (!this._objectsById.has(obj.id)) this._objectsById.set(obj.id, obj);
    }
  }
  _restore(snap) {
    this.objects = JSON.parse(snap.objs);
    this._reindexObjects();
    this.baseImage = snap.image;
    this.imageSize = snap.size;
    this.imageHasAlpha = !!snap.alpha;
    this.balloonNumbering = snap.balloonNumbering ? JSON.parse(snap.balloonNumbering) : null;
    this.previewImage = null;
    this._emit();
  }

  // Announce an in-place edit that happened after its commit() snapshot, such
  // as the final position of a drag. Listeners (autosave, copy size, UI) then
  // see the finished state instead of only the pre-edit commit notification.
  notifyChanged() { this._emit(); }

  // Capture a snapshot for undo BEFORE a mutation.
  commit() {
    this._undo.push(this._snapshot());
    if (this._undo.length > 200) this._undo.shift();
    this._redo.length = 0;
    // History state is observable UI state too. In-place mutations (dragging,
    // handle edits, etc.) deliberately call commit() before changing an object
    // and do not subsequently call add/remove/setImage, so without this emit
    // undo/redo controls can remain stale after a new history branch is made.
    this._emit();
  }

  add(obj) {
    if (!obj.id) obj.id = nextId();
    this.objects.push(obj);
    if (!this._objectsById.has(obj.id)) this._objectsById.set(obj.id, obj);
    this._emit();
    return obj;
  }

  remove(ids) {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    this.objects = this.objects.filter((o) => !set.has(o.id));
    for (const id of set) this._objectsById.delete(id);
    this._emit();
  }

  byId(id) { return this._objectsById.get(id); }

  undo() {
    if (!this._undo.length) return;
    this._redo.push(this._snapshot());
    this._restore(this._undo.pop());
  }

  redo() {
    if (!this._redo.length) return;
    this._undo.push(this._snapshot());
    this._restore(this._redo.pop());
  }

  reset() {
    this.objects = [];
    this._objectsById.clear();
    this.previewImage = null;
    this.balloonNumbering = null; // independent numeric/letter sequence state
    this._undo = [];
    this._redo = [];
    this._emit();
  }

  setImage(img, w, h, hasAlpha = false) {
    this.baseImage = img;
    this.imageSize = { w, h };
    this.imageHasAlpha = hasAlpha;
    this.previewImage = null;
    this._emit();
  }

  // Swap image and objects together under one change notification, so no
  // listener (autosave, copy size) ever sees one without the other. The caller
  // owns the undo step (commit() first).
  setDocument({ image, w, h, hasAlpha = false, objects }) {
    this.objects = objects;
    this._reindexObjects();
    this.setImage(image, w, h, hasAlpha);
  }

  // The newest undo snapshot: an identity token for "has anything been
  // committed or undone since?" (src/rotate.js).
  get undoTop() { return this._undo[this._undo.length - 1] || null; }

  // Replace the whole object list wholesale (e.g. restoring a saved scene
  // from a re-editable PNG) and notify listeners. Deliberately does not touch
  // the undo/redo stacks — this mirrors setImage()/loadImageInto's existing
  // behaviour where loading new content isn't itself an undoable step.
  setObjects(objects, balloonNumbering = null) {
    this.objects = objects;
    this.balloonNumbering = balloonNumbering && typeof balloonNumbering === 'object' && !Array.isArray(balloonNumbering)
      ? JSON.parse(JSON.stringify(balloonNumbering)) : null;
    this._reindexObjects();
    this._emit();
  }
}

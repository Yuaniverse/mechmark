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
    this.baseImage = null;   // HTMLImage/Canvas of the captured screenshot
    this.imageSize = null;   // { w, h } in world px
    this.imageHasAlpha = false; // true if baseImage carries transparency (background removed)
    this._undo = [];
    this._redo = [];
    this._onChange = new Set();
  }

  onChange(fn) { this._onChange.add(fn); return () => this._onChange.delete(fn); }
  _emit() { this._onChange.forEach((fn) => fn(this)); }

  get canUndo() { return this._undo.length > 0; }
  get canRedo() { return this._redo.length > 0; }

  // Snapshot = object list (serialised) + base image (by reference) + its size,
  // so undo/redo also restores the captured screenshot — not just annotations.
  _snapshot() { return { objs: JSON.stringify(this.objects), image: this.baseImage, size: this.imageSize, alpha: this.imageHasAlpha }; }
  _restore(snap) {
    this.objects = JSON.parse(snap.objs);
    this.baseImage = snap.image;
    this.imageSize = snap.size;
    this.imageHasAlpha = !!snap.alpha;
    this._emit();
  }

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
    this._emit();
    return obj;
  }

  remove(ids) {
    const set = new Set(Array.isArray(ids) ? ids : [ids]);
    this.objects = this.objects.filter((o) => !set.has(o.id));
    this._emit();
  }

  byId(id) { return this.objects.find((o) => o.id === id); }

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
    this._undo = [];
    this._redo = [];
    this._emit();
  }

  setImage(img, w, h, hasAlpha = false) {
    this.baseImage = img;
    this.imageSize = { w, h };
    this.imageHasAlpha = hasAlpha;
    this._emit();
  }

  // Replace the whole object list wholesale (e.g. restoring a saved scene
  // from a re-editable PNG) and notify listeners. Deliberately does not touch
  // the undo/redo stacks — this mirrors setImage()/loadImageInto's existing
  // behaviour where loading new content isn't itself an undoable step.
  setObjects(objects) {
    this.objects = objects;
    this._emit();
  }
}

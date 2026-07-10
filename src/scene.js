// ===== Document model (PRD §11 FR-GEN) =====
// Ordered object list (z = draw order; later-drawn on top). Undo via snapshots
// of the object list. Each object: { id, kind, style, ...geometry }.

let _id = 1;
export const nextId = () => `o${_id++}`;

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
}

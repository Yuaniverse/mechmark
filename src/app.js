// ===== Engine: render loop, view transform, input dispatch, selection =====
// Tools and object-types draw in WORLD space; the engine installs the
// transform. The `env` object passed to every tool/type method is the full
// contract surface (documented in CONTRACT.md).

import { tools, typeFor, toolList } from './registry.js';
import { drawHandle } from './draw.js';
import * as style from './style.js';
import { clamp } from './geom.js';

export class App {
  constructor(canvas, scene, ui) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.scene = scene;
    this.ui = ui; // { setCoords, setObjCount, setZoom, beginTextInput, endTextInput, onSelectionChange }
    this.view = { zoom: 1, panX: 0, panY: 0 };
    this.dpr = window.devicePixelRatio || 1;

    this.activeToolId = 'select';
    this.tool = null;
    this.selection = new Set();
    this.orthoLock = true;
    this.shiftDown = false;
    this._dirty = true;
    this._space = false;
    this._panning = null;
    this.cursor = { x: 0, y: 0 }; // last world cursor
    this._hoverCanvas = false; // pointer currently over the canvas
    this.docPreview = null;    // optional (ctx, env) drawn INSTEAD of image + annotations (uncommitted preview)
    this.overlayDraw = null;   // optional (ctx, env) overlay drawn above tool previews

    this._raf = 0;
    this.env = this._makeEnv();
    this._bind();
    scene.onChange(() => {
      // Drop selection ids that no longer exist (undo/redo/remove restore a
      // different object list); else later style/handle ops deref undefined.
      if (this._reconcileSelection()) {
        this.ui.onSelectionChange?.([...this.selection].map((id) => scene.byId(id)).filter(Boolean));
      }
      this.requestRender();
      this.ui.setObjCount?.(scene.objects.length);
    });
    this._resize();
  }

  // ---- env contract ----
  _makeEnv() {
    const self = this;
    return {
      get ctx() { return self.ctx; },
      scene: self.scene,
      style,
      get zoom() { return self.view.zoom; },
      get view() { return self.view; },
      accent: '#4f46e5',
      px: (n) => n / self.view.zoom,
      get orthoLock() {
        // Shift temporarily inverts (PRD FR-DIM-2).
        return self.shiftDown ? !self.orthoLock : self.orthoLock;
      },
      get shiftDown() { return self.shiftDown; },
      toScreen: (w) => ({ x: w.x * self.view.zoom + self.view.panX, y: w.y * self.view.zoom + self.view.panY }),
      toWorld: (s) => ({ x: (s.x - self.view.panX) / self.view.zoom, y: (s.y - self.view.panY) / self.view.zoom }),
      requestRender: () => self.requestRender(),
      isSelected: (id) => self.selection.has(id),
      selection: {
        get ids() { return self.selection; },
        list: () => [...self.selection],
        has: (id) => self.selection.has(id),
        set: (ids) => { self.selection = new Set(ids); self._selChanged(); },
        add: (id) => { self.selection.add(id); self._selChanged(); },
        clear: () => { self.selection.clear(); self._selChanged(); },
      },
      // create a finished object (with undo).
      addObject: (obj) => { self.scene.commit(); self.scene.add(obj); self.requestRender(); return obj; },
      // open the inline text/number editor at a world position.
      beginTextInput: (opts) => self.ui.beginTextInput?.({ ...opts, env: self.env }),
      endTextInput: () => self.ui.endTextInput?.(),
      // open the structured feature-control-frame editor at a world position.
      beginFcfEditor: (opts) => self.ui.beginFcfEditor?.({ ...opts, env: self.env }),
      typeFor,
      hitTest: (world, opts) => self.hitTest(world, opts),
      setTool: (id) => self.setTool(id),
      // Off-canvas feedback (e.g. a manual balloon-number collision) — routed
      // through the ui hook so tools never touch the DOM directly.
      toast: (msg, bad, dur) => self.ui.toast?.(msg, bad, dur),
    };
  }

  _selChanged() {
    this.requestRender();
    this.ui.onSelectionChange?.([...this.selection].map((id) => this.scene.byId(id)).filter(Boolean));
  }

  // Remove selection ids whose objects are gone. Returns true if it changed.
  _reconcileSelection() {
    if (!this.selection.size) return false;
    let changed = false;
    for (const id of [...this.selection]) if (!this.scene.byId(id)) { this.selection.delete(id); changed = true; }
    return changed;
  }

  setTool(id) {
    if (!tools.has(id)) return;
    this.tool?.reset?.();
    this.activeToolId = id;
    this.tool = tools.get(id).tool;
    this.tool.reset?.();
    this.ui.onToolChange?.(id);
    const wrap = document.getElementById('canvas-wrap');
    wrap.classList.toggle('tool-select', id === 'select');
    wrap.classList.toggle('tool-highlighter', id === 'highlighter');
    this.requestRender();
  }

  // ---- view ----
  setZoom(z, centerScreen) {
    const c = centerScreen || { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 };
    const before = this.env.toWorld(c);
    this.view.zoom = clamp(z, 0.1, 8);
    const after = this.env.toWorld(c);
    this.view.panX += (after.x - before.x) * this.view.zoom;
    this.view.panY += (after.y - before.y) * this.view.zoom;
    this.ui.setZoom?.(Math.round(this.view.zoom * 100));
    this.requestRender();
  }

  // ---- hit testing: top-most object first ----
  hitTest(world, { handlesOnly = false } = {}) {
    for (let i = this.scene.objects.length - 1; i >= 0; i--) {
      const obj = this.scene.objects[i];
      const t = typeFor(obj.kind);
      if (!t?.hitTest) continue;
      const hit = t.hitTest(obj, world, this.env);
      if (hit) return { obj, ...hit };
    }
    return null;
  }

  // Render on demand: schedule a single frame; idle when nothing changes.
  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._render(); });
  }

  _resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(r.width * dpr));
    const height = Math.max(1, Math.round(r.height * dpr));
    if (this.dpr === dpr && this.canvas.width === width && this.canvas.height === height) return;
    this.dpr = dpr;
    this.canvas.width = width;
    this.canvas.height = height;
    this.requestRender();
  }

  _render() {
    const ctx = this.ctx;
    const { zoom, panX, panY } = this.view;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    // clear (device space)
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfbfc';
    ctx.fillRect(0, 0, W, H);

    // world transform
    ctx.setTransform(this.dpr * zoom, 0, 0, this.dpr * zoom, this.dpr * panX, this.dpr * panY);
    this._drawGrid(ctx, W, H);

    // base image, or a display-only preview that is never saved/exported
    const shownImage = this.docPreview ? null : this.scene.previewImage || this.scene.baseImage;
    if (shownImage) {
      if (this.scene.previewImage || this.scene.imageHasAlpha) {
        ctx.save();
        ctx.fillStyle = this._alphaPattern();
        ctx.fillRect(0, 0, this.scene.imageSize.w, this.scene.imageSize.h);
        ctx.restore();
      }
      ctx.drawImage(shownImage, 0, 0, this.scene.imageSize.w, this.scene.imageSize.h);
    }

    // Uncommitted whole-document preview (custom-angle rotation): stands in for
    // the image, the annotations and their handles.
    this.docPreview?.(ctx, this.env);

    // objects
    for (const obj of this.docPreview ? [] : this.scene.objects) {
      const t = typeFor(obj.kind);
      t?.draw?.(ctx, obj, this.env);
    }

    // selection handles
    for (const id of this.docPreview ? [] : this.selection) {
      const obj = this.scene.byId(id);
      const t = obj && typeFor(obj.kind);
      const handles = t?.handles?.(obj, this.env) || [];
      for (const h of handles) drawHandle(ctx, this.env, h, { active: h.active });
    }

    // active tool preview
    this.tool?.drawPreview?.(ctx, this.env);

    // Ad-hoc world-space overlay owned by the UI layer rather than by a tool
    // (e.g. the auto-trim hover preview, which is triggered from a panel button
    // and so has no active tool of its own). main.js sets/clears it.
    this.overlayDraw?.(ctx, this.env);

    // tool-specific cursor (e.g. highlighter width ring) when hovering
    if (this._hoverCanvas) this.tool?.drawCursor?.(ctx, this.cursor, this.env);

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  // Checkerboard pattern used to visualise transparent regions of a
  // background-removed base image. Built once and cached on the instance.
  _alphaPattern() {
    if (this._alphaPatternCache) return this._alphaPatternCache;
    const tile = document.createElement('canvas');
    tile.width = 16; tile.height = 16;
    const tctx = tile.getContext('2d');
    tctx.fillStyle = '#ffffff';
    tctx.fillRect(0, 0, 16, 16);
    tctx.fillStyle = '#e5e7eb';
    tctx.fillRect(0, 0, 8, 8);
    tctx.fillRect(8, 8, 8, 8);
    this._alphaPatternCache = this.ctx.createPattern(tile, 'repeat');
    return this._alphaPatternCache;
  }

  _drawGrid(ctx, W, H) {
    const { zoom } = this.view;
    const step = 40;
    const tl = this.env.toWorld({ x: 0, y: 0 });
    const br = this.env.toWorld({ x: W, y: H });
    ctx.save();
    ctx.strokeStyle = 'rgba(17,24,39,0.05)';
    ctx.lineWidth = 1 / zoom;
    ctx.beginPath();
    for (let x = Math.floor(tl.x / step) * step; x <= br.x; x += step) { ctx.moveTo(x, tl.y); ctx.lineTo(x, br.y); }
    for (let y = Math.floor(tl.y / step) * step; y <= br.y; y += step) { ctx.moveTo(tl.x, y); ctx.lineTo(br.x, y); }
    ctx.stroke();
    ctx.restore();
  }

  // ---- input ----
  _bind() {
    const c = this.canvas;
    const wpt = (ev) => {
      const r = c.getBoundingClientRect();
      return this.env.toWorld({ x: ev.clientX - r.left, y: ev.clientY - r.top });
    };

    c.addEventListener('pointerdown', (ev) => {
      // PointerEvent carries the current modifier state.  Keep it authoritative
      // in case the window was hidden/blurred before the matching keyup arrived.
      this.shiftDown = ev.shiftKey;
      c.setPointerCapture(ev.pointerId);
      const world = wpt(ev);
      if (this._space || ev.button === 1) { this._panning = { x: ev.clientX, y: ev.clientY, panX: this.view.panX, panY: this.view.panY }; return; }
      if (ev.button !== 0) return;
      this.tool?.onPointerDown?.(world, this.env, ev);
      this.requestRender();
    });

    c.addEventListener('pointerenter', () => { this._hoverCanvas = true; this.requestRender(); });
    c.addEventListener('pointerleave', () => { this._hoverCanvas = false; this.requestRender(); });

    c.addEventListener('pointermove', (ev) => {
      this.shiftDown = ev.shiftKey;
      const world = wpt(ev);
      this.cursor = world;
      this._hoverCanvas = true;
      this.ui.setCoords?.(Math.round(world.x), Math.round(world.y));
      if (this._panning) {
        this.view.panX = this._panning.panX + (ev.clientX - this._panning.x);
        this.view.panY = this._panning.panY + (ev.clientY - this._panning.y);
        this.requestRender();
        return;
      }
      // Pointer-move handlers may explicitly return false when the event did
      // not change visible state. Undefined retains the legacy redraw contract
      // for every tool that has not opted into this optimisation.
      const changed = this.tool?.onPointerMove?.(world, this.env, ev);
      if (changed !== false || this.tool?.drawCursor) this.requestRender();
    });

    const endPan = () => { this._panning = null; };
    c.addEventListener('pointerup', (ev) => {
      this.shiftDown = ev.shiftKey;
      if (this._panning) { endPan(); return; }
      if (ev.button !== 0) return;
      this.tool?.onPointerUp?.(wpt(ev), this.env, ev);
      this.requestRender();
    });
    c.addEventListener('pointercancel', endPan);

    c.addEventListener('dblclick', (ev) => {
      this.tool?.onDoubleClick?.(wpt(ev), this.env, ev);
      this.requestRender();
    });

    c.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const r = c.getBoundingClientRect();
      const center = { x: ev.clientX - r.left, y: ev.clientY - r.top };
      const factor = Math.exp(-ev.deltaY * 0.0015);
      this.setZoom(this.view.zoom * factor, center);
    }, { passive: false });

    window.addEventListener('resize', () => this._resize());
    window.addEventListener('blur', () => {
      // Keyup/pointerup can be lost when Electron hides the window (for
      // example, while taking a screenshot).  None of these transient input
      // states may survive focus loss.
      this.shiftDown = false;
      this._space = false;
      this._panning = null;
      this.requestRender();
    });
    new ResizeObserver(() => this._resize()).observe(c);
  }

  // keyboard handled at document level by main.js, which calls these:
  onKeyDown(ev) {
    if (ev.key === 'Shift') this.shiftDown = true;
    if (ev.code === 'Space') { this._space = true; }
    // let the active tool consume first (Esc/Enter inside state machines)
    if (this.tool?.onKeyDown?.(ev, this.env)) { this.requestRender(); return true; }
    return false;
  }
  onKeyUp(ev) {
    if (ev.key === 'Shift') this.shiftDown = false;
    if (ev.code === 'Space') this._space = false;
  }

  // afterRemove(deletedObjects), if given, runs AFTER scene.remove() but before
  // no further scene.commit() happens — so any object it mutates in place
  // (e.g. balloon renumbering) lands in the same undo snapshot as the delete
  // itself, and a single undo restores both the removed objects and whatever
  // afterRemove touched.
  deleteSelection(afterRemove) {
    if (!this.selection.size) return;
    this.scene.commit();
    const ids = [...this.selection];
    const deletedObjects = ids.map((id) => this.scene.byId(id)).filter(Boolean);
    this.scene.remove(ids);
    afterRemove?.(deletedObjects);
    this.selection.clear();
    this._selChanged();
  }
}

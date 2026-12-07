// ===== Recording 2D context: canvas drawing calls → editable shapes =====
// An annotation type's draw(ctx, o) is run against this object instead of a
// real canvas. Every stroke / fill / fillText is captured in WORLD px as a
// shape for ppt-xml.js, so any annotation (dimensions, balloons, GD&T…) turns
// into PowerPoint lines, freeforms and text boxes that look the same as in
// MechMark — without per-tool export code.
//
// Rules that make the result nicer to edit in PowerPoint:
//  • a single straight stroked segment becomes a real line, not a freeform;
//  • fill then stroke of the same path become ONE shape (stroke then fill stays
//    two, so the fill keeps covering the stroke as on canvas);
//  • fillRect followed by fillText inside it (the white label pads used by
//    drawLabel, free text, leader text) becomes ONE text box with that fill.
// Not representable, ignored: clip, drawImage / image data, strokeText,
// gradients / patterns (drawn grey), shadows, composite modes (the
// highlighter's multiply becomes plain transparency). arcTo becomes a sharp
// corner. Non-finite arguments are ignored like on a real canvas.
// Pure (no DOM): text width comes from the injected measure(font, text).

const TAU = Math.PI * 2;
const NAMED = { white: 'FFFFFF', black: '000000', red: 'FF0000', transparent: null, none: null };

export function parseColor(v) {
  if (v == null || typeof v !== 'string') return { color: '808080', alpha: 1 };
  const s = v.trim().toLowerCase();
  if (s in NAMED) return NAMED[s] ? { color: NAMED[s], alpha: 1 } : null;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    const alpha = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { color: h.slice(0, 6).toUpperCase(), alpha };
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    const hex = p.slice(0, 3).map((n) => Math.max(0, Math.min(255, Math.round(n || 0))).toString(16).padStart(2, '0')).join('');
    return { color: hex.toUpperCase(), alpha: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
  }
  return { color: '808080', alpha: 1 };
}

// font shorthand → { px, bold, italic }
export function parseFont(font) {
  const s = String(font || '');
  const m = /(\d+(?:\.\d+)?)px/.exec(s);
  return { px: m ? Number(m[1]) : 10, bold: /\bbold\b|\b[6-9]00\b/.test(s), italic: /\bitalic\b|\boblique\b/.test(s) };
}

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m, x, y) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
const scaleOf = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
// Similarity (uniform scale + rotation, no flip/skew)? Then boxes stay boxes.
const isSimilar = (m) => Math.abs(m[0] - m[3]) < 1e-6 * (1 + Math.abs(m[0])) && Math.abs(m[1] + m[2]) < 1e-6 * (1 + Math.abs(m[1]));
const sameM = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
const fin = (...v) => v.every(Number.isFinite);

export class RecordingContext {
  constructor({ measure } = {}) {
    this.measure = measure || ((font, text) => String(text).length * parseFont(font).px * 0.6);
    this.shapes = [];
    this.canvas = { width: 0, height: 0 };
    this._m = [1, 0, 0, 1, 0, 0];
    this._stack = [];
    this._path = [];
    this._pathVer = 0;
    this._last = null; // { shape, pathVer, op } of the last emitted shape, for merges
    this.strokeStyle = '#000000'; this.fillStyle = '#000000';
    this.lineWidth = 1; this.lineCap = 'butt'; this.lineJoin = 'miter'; this.miterLimit = 10;
    this._dash = []; this.lineDashOffset = 0;
    this.globalAlpha = 1; this.globalCompositeOperation = 'source-over';
    this.font = '10px sans-serif'; this.textAlign = 'start'; this.textBaseline = 'alphabetic';
    this.imageSmoothingEnabled = true; this.imageSmoothingQuality = 'low';
    this.shadowBlur = 0; this.shadowColor = 'transparent'; this.shadowOffsetX = 0; this.shadowOffsetY = 0;
    this.direction = 'ltr'; this.filter = 'none';
  }

  // ---- state ----
  save() {
    const keys = ['strokeStyle', 'fillStyle', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset',
      'globalAlpha', 'globalCompositeOperation', 'font', 'textAlign', 'textBaseline'];
    const st = { m: this._m.slice(), dash: this._dash.slice() };
    for (const k of keys) st[k] = this[k];
    this._stack.push(st);
  }
  restore() {
    const st = this._stack.pop();
    if (!st) return;
    this._m = st.m; this._dash = st.dash;
    for (const k in st) if (k !== 'm' && k !== 'dash') this[k] = st[k];
  }
  setLineDash(d) { this._dash = Array.isArray(d) ? d.filter((v) => Number.isFinite(v) && v >= 0) : []; if (this._dash.length % 2) this._dash = this._dash.concat(this._dash); }
  getLineDash() { return this._dash.slice(); }
  // Non-finite arguments are ignored, as on a real canvas.
  translate(x, y) { if (fin(x, y)) this._m = mul(this._m, [1, 0, 0, 1, x, y]); }
  rotate(a) { if (!fin(a)) return; const c = Math.cos(a), s = Math.sin(a); this._m = mul(this._m, [c, s, -s, c, 0, 0]); }
  scale(x, y) { if (fin(x, y)) this._m = mul(this._m, [x, 0, 0, y, 0, 0]); }
  transform(a, b, c, d, e, f) { if (fin(a, b, c, d, e, f)) this._m = mul(this._m, [a, b, c, d, e, f]); }
  setTransform(a, b, c, d, e, f) {
    if (a && typeof a === 'object') this._m = [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
    else this._m = a === undefined ? [1, 0, 0, 1, 0, 0] : [a, b, c, d, e, f];
  }
  resetTransform() { this._m = [1, 0, 0, 1, 0, 0]; }
  getTransform() { const [a, b, c, d, e, f] = this._m; return { a, b, c, d, e, f }; }
  measureText(text) { return { width: this.measure(this.font, String(text)) }; }

  // ---- path building (world coordinates) ----
  _cur() { return this._path[this._path.length - 1]; }
  _pt(x, y) { return apply(this._m, x, y); }
  beginPath() { this._path = []; this._pathVer++; }
  _startAt(p) { this._path.push({ cmds: [{ op: 'M', pts: [p] }], closed: false, last: p }); this._pathVer++; }
  // Canvas rule: drawing after closePath() continues from the closed
  // subpath's start point; with no subpath at all, the call acts as moveTo.
  _open(x, y) {
    const sp = this._cur();
    if (!sp) { this.moveTo(x, y); return false; }
    if (sp.closed) this._startAt(sp.cmds[0].pts[0]);
    return true;
  }
  // Canvas silently ignores non-finite arguments; so do we (keeps NaN out of the XML).
  moveTo(x, y) { if (fin(x, y)) this._startAt(this._pt(x, y)); }
  lineTo(x, y) {
    if (!fin(x, y) || !this._open(x, y)) return;
    const sp = this._cur(), p = this._pt(x, y);
    sp.cmds.push({ op: 'L', pts: [p] }); sp.last = p; this._pathVer++;
  }
  bezierCurveTo(c1x, c1y, c2x, c2y, x, y) {
    if (!fin(c1x, c1y, c2x, c2y, x, y)) return;
    if (!this._cur()) this.moveTo(c1x, c1y); else this._open(c1x, c1y);
    const p = this._pt(x, y);
    this._cur().cmds.push({ op: 'C', pts: [this._pt(c1x, c1y), this._pt(c2x, c2y), p] });
    this._cur().last = p; this._pathVer++;
  }
  quadraticCurveTo(cx, cy, x, y) {
    if (!fin(cx, cy, x, y)) return;
    if (!this._cur()) this.moveTo(cx, cy); else this._open(cx, cy);
    // Elevate to cubic, in world space (affine maps preserve Béziers).
    const p0 = this._cur().last, q = this._pt(cx, cy), p = this._pt(x, y);
    const c1 = { x: p0.x + (2 / 3) * (q.x - p0.x), y: p0.y + (2 / 3) * (q.y - p0.y) };
    const c2 = { x: p.x + (2 / 3) * (q.x - p.x), y: p.y + (2 / 3) * (q.y - p.y) };
    this._cur().cmds.push({ op: 'C', pts: [c1, c2, p] }); this._cur().last = p; this._pathVer++;
  }
  // Approximation: no object draw() uses arcTo; the corner becomes sharp.
  arcTo(x1, y1) { this.lineTo(x1, y1); }
  closePath() {
    const sp = this._cur();
    if (!sp || sp.closed) return;
    sp.closed = true; sp.last = sp.cmds[0].pts[0]; this._pathVer++;
  }
  rect(x, y, w, h) {
    if (!fin(x, y, w, h)) return;
    this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath();
  }
  roundRect(x, y, w, h, r = 0) {
    if (!fin(x, y, w, h)) return;
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    let rr = Array.isArray(r) ? (typeof r[0] === 'object' ? r[0].x : r[0]) : (typeof r === 'object' ? r.x : r);
    rr = Math.max(0, Math.min(Number(rr) || 0, Math.abs(w) / 2, Math.abs(h) / 2));
    if (!rr) { this.rect(x, y, w, h); return; }
    this.moveTo(x + rr, y);
    this.lineTo(x + w - rr, y); this.arc(x + w - rr, y + rr, rr, -Math.PI / 2, 0);
    this.lineTo(x + w, y + h - rr); this.arc(x + w - rr, y + h - rr, rr, 0, Math.PI / 2);
    this.lineTo(x + rr, y + h); this.arc(x + rr, y + h - rr, rr, Math.PI / 2, Math.PI);
    this.lineTo(x, y + rr); this.arc(x + rr, y + rr, rr, Math.PI, Math.PI * 1.5);
    this.closePath();
  }
  arc(cx, cy, r, a0, a1, ccw = false) { this.ellipse(cx, cy, r, r, 0, a0, a1, ccw); }
  ellipse(cx, cy, rx, ry, rot, a0, a1, ccw = false) {
    if (!fin(cx, cy, rx, ry, rot || 0, a0, a1) || rx < 0 || ry < 0) return;
    let d = a1 - a0;
    if (!ccw && d >= TAU) d = TAU;
    else if (ccw && -d >= TAU) d = -TAU;
    else if (!ccw) { d %= TAU; if (d < 0) d += TAU; } else { d %= TAU; if (d > 0) d -= TAU; }
    const cr = Math.cos(rot || 0), sr = Math.sin(rot || 0);
    const at = (a) => {
      const ex = rx * Math.cos(a), ey = ry * Math.sin(a);
      return { x: cx + ex * cr - ey * sr, y: cy + ex * sr + ey * cr };
    };
    const tan = (a) => { // derivative direction (unscaled by sweep)
      const ex = -rx * Math.sin(a), ey = ry * Math.cos(a);
      return { x: ex * cr - ey * sr, y: ex * sr + ey * cr };
    };
    const start = at(a0);
    if (!this._cur()) this.moveTo(start.x, start.y); else this.lineTo(start.x, start.y);
    if (!d) return;
    const n = Math.max(1, Math.ceil(Math.abs(d) / (Math.PI / 2) - 1e-9));
    const step = d / n, k = (4 / 3) * Math.tan(step / 4);
    for (let i = 0; i < n; i++) {
      const s0 = a0 + i * step, s1 = s0 + step;
      const p0 = at(s0), p1 = at(s1), t0 = tan(s0), t1 = tan(s1);
      this.bezierCurveTo(p0.x + k * t0.x, p0.y + k * t0.y, p1.x - k * t1.x, p1.y - k * t1.y, p1.x, p1.y);
    }
  }
  clip() { /* clipping is not representable as an editable shape — ignored */ }
  isPointInPath() { return false; }
  isPointInStroke() { return false; }

  // ---- painting ----
  _subpaths() {
    return this._path.filter((sp) => sp.cmds.length > 1 || sp.closed)
      .map((sp) => ({ cmds: sp.cmds.map((c) => ({ op: c.op, pts: c.pts.map((p) => ({ ...p })) })), closed: sp.closed }));
  }
  _fill(style) {
    const c = parseColor(style);
    if (!c) return null;
    const alpha = c.alpha * this.globalAlpha;
    return alpha > 0.001 ? { color: c.color, alpha } : null;
  }
  _ln() {
    const c = parseColor(this.strokeStyle);
    if (!c) return null;
    const alpha = c.alpha * this.globalAlpha;
    if (!(alpha > 0.001) || !(this.lineWidth > 0)) return null;
    const s = scaleOf(this._m);
    return {
      color: c.color, alpha, width: this.lineWidth * s,
      dash: this._dash.length ? this._dash.map((v) => v * s) : null,
      cap: this.lineCap, join: this.lineJoin,
    };
  }
  _emit(shape, op) {
    this.shapes.push(shape);
    this._last = { shape, pathVer: this._pathVer, op, m: this._m.slice() };
  }
  fill() {
    const fill = this._fill(this.fillStyle);
    const subpaths = this._subpaths();
    if (!fill || !subpaths.length) return;
    // A fill AFTER a stroke covers the inner half of that stroke on canvas, so
    // it stays a separate shape on top (only fill-then-stroke is merged below).
    this._emit({ t: 'path', subpaths, fill, ln: null }, 'fill');
  }
  stroke() {
    const ln = this._ln();
    const subpaths = this._subpaths().filter((sp) => sp.cmds.length > 1);
    if (!ln || !subpaths.length) return;
    const last = this._last;
    if (last && last.op === 'fill' && last.pathVer === this._pathVer && last.shape.t === 'path' && !last.shape.ln) {
      last.shape.ln = ln; last.op = 'both'; return;
    }
    const only = subpaths.length === 1 && !subpaths[0].closed && subpaths[0].cmds.length === 2 && subpaths[0].cmds[1].op === 'L' ? subpaths[0] : null;
    if (only) this._emit({ t: 'line', a: only.cmds[0].pts[0], b: only.cmds[1].pts[0], ln }, 'stroke');
    else this._emit({ t: 'path', subpaths, fill: null, ln }, 'stroke');
  }
  _box(x, y, w, h) {
    // Normalised local box; returns a rect shape when the transform keeps it a box.
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (!isSimilar(this._m)) return null;
    const s = scaleOf(this._m), c = apply(this._m, x + w / 2, y + h / 2);
    return { t: 'rect', x: c.x - (w * s) / 2, y: c.y - (h * s) / 2, w: w * s, h: h * s, rot: Math.atan2(this._m[1], this._m[0]), local: { x, y, w, h } };
  }
  // fillRect / strokeRect never touch the current path (canvas rule).
  _rectPath(x, y, w, h, paint) {
    const saved = this._path;
    this.beginPath(); this.rect(x, y, w, h); paint();
    this._path = saved; this._pathVer++;
  }
  fillRect(x, y, w, h) {
    const fill = this._fill(this.fillStyle);
    if (!fill || !w || !h || !fin(x, y, w, h)) return;
    const box = this._box(x, y, w, h);
    if (!box) { this._rectPath(x, y, w, h, () => this.fill()); return; }
    this._pathVer++;
    this._emit({ ...box, fill, ln: null }, 'fillRect');
  }
  strokeRect(x, y, w, h) {
    const ln = this._ln();
    if (!ln || !fin(x, y, w, h)) return;
    const box = this._box(x, y, w, h);
    if (!box) { this._rectPath(x, y, w, h, () => this.stroke()); return; }
    this._pathVer++;
    delete box.local;
    this._emit({ ...box, fill: null, ln: { ...ln, join: this.lineJoin } }, 'strokeRect');
  }
  clearRect() {}
  drawImage() {}
  putImageData() {}
  getImageData(x, y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }; }
  createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }; }
  createPattern() { return null; }
  createLinearGradient() { return { addColorStop() {} }; }
  createRadialGradient() { return { addColorStop() {} }; }
  strokeText(text, x, y) { /* outline text has no direct equivalent; fillText carries the content */ void text; void x; void y; }

  fillText(text, x, y) {
    text = String(text);
    const c = this._fill(this.fillStyle);
    if (!c || !isSimilar(this._m) || !fin(x, y)) return;
    const f = parseFont(this.font);
    const width = this.measure(this.font, text);
    const align = this.textAlign === 'center' ? 'center'
      : (this.textAlign === 'right' || (this.textAlign === 'end' && this.direction !== 'rtl')) ? 'right' : 'left';
    const last = this._last;
    // Join a label pad (fillRect) or a previous line of the same label.
    if (last && sameM(last.m, this._m) && last.shape.local
      && x >= last.shape.local.x - 0.5 && x <= last.shape.local.x + last.shape.local.w + 0.5
      && y >= last.shape.local.y - 0.5 && y <= last.shape.local.y + last.shape.local.h + 0.5) {
      const sh = last.shape;
      if (last.op === 'fillRect') {
        const L = sh.local, s = scaleOf(this._m);
        Object.assign(sh, {
          t: 'text', lines: [text], fontPx: f.px * s, bold: f.bold, italic: f.italic,
          color: c.color, alpha: c.alpha, align, lineH: f.px * 1.25 * s, firstY: y, fromPad: true,
          lIns: align === 'left' ? (x - L.x) * s : 0,
          rIns: align === 'right' ? (L.x + L.w - x) * s : 0,
        });
        if (align === 'center') {
          const off = (x - (L.x + L.w / 2)) * s; // centre line not in the pad's middle → shift with insets
          if (off > 0) sh.lIns = 2 * off; else sh.rIns = -2 * off;
        }
        last.op = 'text';
        return;
      }
      if (last.op === 'text' && sh.fromPad) {
        sh.lines.push(text);
        if (sh.lines.length === 2) sh.lineH = Math.abs(y - sh.firstY) * scaleOf(this._m) || sh.lineH;
        return;
      }
    }
    // Stand-alone text: a box just around the glyphs.
    const lh = f.px * 1.25;
    const lx = align === 'center' ? x - width / 2 : align === 'right' ? x - width : x;
    const bl = this.textBaseline;
    const ly = bl === 'middle' ? y - lh / 2 : (bl === 'top' || bl === 'hanging') ? y - (lh - f.px) / 2 : y - lh * 0.78;
    const box = this._box(lx, ly, width, lh);
    this._pathVer++;
    this._emit({
      ...box, fill: null, ln: null, t: 'text', lines: [text], fontPx: f.px * scaleOf(this._m),
      bold: f.bold, italic: f.italic, color: c.color, alpha: c.alpha, align, lineH: lh * scaleOf(this._m), firstY: y,
    }, 'text');
  }
}

// Remove recorder-only fields before handing shapes to ppt-xml.js.
export function cleanShapes(shapes) {
  return shapes.map((s) => {
    const { local, firstY, fromPad, ...rest } = s;
    void local; void firstY; void fromPad;
    return rest;
  });
}

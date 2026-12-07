// ===== Office "Art::GVML ClipFormat" package builder =====
// PowerPoint (and Word / Excel) put this format on the clipboard when you copy
// shapes, and read it back on paste as real, editable shapes. It is a small OPC
// zip: a DrawingML <a:graphic> holding one lockedCanvas, plus any pictures.
// Layout mirrors what PowerPoint itself writes (dev/ppt-clip/capture-sample.ps1).
//
// Input is a plain shape list in WORLD px (see ppt-export.js); this module only
// converts units and writes XML, so it runs in Node for tests.
//
// Shape kinds:
//   { t:'line', a, b, ln }                                  straight line (arrow ends via ln.head / ln.tail)
//   { t:'path', subpaths:[{ cmds:[{op:'M'|'L'|'C', pts}], closed }], fill, ln }  freeform
//   { t:'rect' | 'ellipse', x, y, w, h, rot, fill, ln }     unrotated box + clockwise rot (rad)
//   { t:'text', x, y, w, h, rot, fill, lines, fontPx, bold, italic, color, alpha, align, lineH, lIns, rIns }
//   { t:'pic', x, y, w, h, media }                           media = index into the pictures array
//   { t:'group', name, children }
// ln   = { color:'RRGGBB', alpha, width, dash:[px…]|null, cap:'butt'|'round'|'square', join, head, tail }
// head/tail = { type:'triangle'|'oval'|…, w:'sm'|'med'|'lg', len:'sm'|'med'|'lg' }
// fill = { color:'RRGGBB', alpha } | null

import { zipStore } from './zip.js';

export const EMU_PER_PX = 9525;          // 96 dpi
export const SLIDE_W = 12192000, SLIDE_H = 6858000; // 16:9 default slide
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const LATIN_FONT = 'Arial';
const EA_FONT = 'Microsoft JhengHei';

// eslint-disable-next-line no-control-regex
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
export function esc(s) {
  return String(s).replace(BAD_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---- bounds (world px) ----
function extendPts(b, pts, pad = 0) {
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    b.minX = Math.min(b.minX, p.x - pad); b.minY = Math.min(b.minY, p.y - pad);
    b.maxX = Math.max(b.maxX, p.x + pad); b.maxY = Math.max(b.maxY, p.y + pad);
  }
  return b;
}
function boxCorners(s) {
  const cx = s.x + s.w / 2, cy = s.y + s.h / 2, c = Math.cos(s.rot || 0), sn = Math.sin(s.rot || 0);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => {
    const dx = u * s.w / 2, dy = v * s.h / 2;
    return { x: cx + dx * c - dy * sn, y: cy + dx * sn + dy * c };
  });
}
export function shapeBounds(s, b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }) {
  const pad = s.ln ? s.ln.width / 2 : 0;
  if (s.t === 'line') return extendPts(b, [s.a, s.b], pad);
  if (s.t === 'path') return extendPts(b, s.subpaths.flatMap((sp) => sp.cmds.flatMap((c) => c.pts)), pad);
  if (s.t === 'group') { for (const c of s.children) shapeBounds(c, b); return b; }
  return extendPts(b, boxCorners(s), pad);
}

// ---- XML pieces ----
function color(c, alpha) {
  const a = alpha == null || alpha >= 1 ? '' : `<a:alpha val="${Math.max(0, Math.round(alpha * 100000))}"/>`;
  return `<a:srgbClr val="${c}">${a}</a:srgbClr>`.replace('"></a:srgbClr>', '"/>');
}
const solidFill = (f) => (f ? `<a:solidFill>${color(f.color, f.alpha)}</a:solidFill>` : '<a:noFill/>');
const CAP = { butt: 'flat', round: 'rnd', square: 'sq' };

function lnXml(ln, k) {
  if (!ln) return '<a:ln><a:noFill/></a:ln>';
  const w = Math.max(1, Math.round(ln.width * k));
  let x = `<a:ln w="${w}" cap="${CAP[ln.cap] || 'flat'}">${solidFill({ color: ln.color, alpha: ln.alpha })}`;
  if (ln.dash && ln.dash.length >= 2 && ln.width > 0) {
    const pct = (v) => Math.max(1, Math.round((v / ln.width) * 100000));
    let ds = '';
    for (let i = 0; i + 1 < ln.dash.length; i += 2) ds += `<a:ds d="${pct(ln.dash[i])}" sp="${pct(ln.dash[i + 1])}"/>`;
    x += `<a:custDash>${ds}</a:custDash>`;
  } else {
    x += '<a:prstDash val="solid"/>';
  }
  x += ln.join === 'miter' ? '<a:miter lim="800000"/>' : ln.join === 'bevel' ? '<a:bevel/>' : '<a:round/>';
  const end = (tag, e) => (e ? `<a:${tag} type="${e.type}" w="${e.w || 'med'}" len="${e.len || 'med'}"/>` : '');
  x += end('headEnd', ln.head) + end('tailEnd', ln.tail);
  return `${x}</a:ln>`;
}

function rotAttr(rot) {
  if (!rot) return '';
  let deg = (rot * 180) / Math.PI;
  deg = ((deg % 360) + 360) % 360;
  const v = Math.round(deg * 60000) % 21600000;
  return v ? ` rot="${v}"` : '';
}

// Builds XML for a shape list. `map` converts world px to EMU.
class Writer {
  constructor(k, ox, oy) { this.k = k; this.ox = ox; this.oy = oy; this.id = 1; }
  X(x) { return Math.round((x - this.ox) * this.k); }
  Y(y) { return Math.round((y - this.oy) * this.k); }
  nv(tag, name, inner) { return `<a:${tag}><a:cNvPr id="${++this.id}" name="${esc(name)}"/>${inner}</a:${tag}>`; }
  xfrm(x, y, w, h, extra = '') {
    return `<a:xfrm${extra}><a:off x="${this.X(x)}" y="${this.Y(y)}"/><a:ext cx="${Math.max(0, Math.round(w * this.k))}" cy="${Math.max(0, Math.round(h * this.k))}"/></a:xfrm>`;
  }

  shape(s) {
    switch (s.t) {
      case 'line': return this.line(s);
      case 'path': return this.path(s);
      case 'rect': case 'ellipse': return this.box(s);
      case 'text': return this.text(s);
      case 'pic': return this.pic(s);
      case 'group': return this.group(s);
      default: return '';
    }
  }

  line(s) {
    const x0 = this.X(s.a.x), y0 = this.Y(s.a.y), x1 = this.X(s.b.x), y1 = this.Y(s.b.y);
    const flip = (x1 < x0 ? ' flipH="1"' : '') + (y1 < y0 ? ' flipV="1"' : '');
    const xf = `<a:xfrm${flip}><a:off x="${Math.min(x0, x1)}" y="${Math.min(y0, y1)}"/><a:ext cx="${Math.abs(x1 - x0)}" cy="${Math.abs(y1 - y0)}"/></a:xfrm>`;
    return `<a:cxnSp>${this.nv('nvCxnSpPr', s.name || 'Line', '<a:cNvCxnSpPr/>')}<a:spPr>${xf}<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${lnXml(s.ln, this.k)}</a:spPr></a:cxnSp>`;
  }

  path(s) {
    const b = extendPts({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }, s.subpaths.flatMap((sp) => sp.cmds.flatMap((c) => c.pts)));
    if (!Number.isFinite(b.minX)) return '';
    const x0 = this.X(b.minX), y0 = this.Y(b.minY);
    const w = Math.max(1, this.X(b.maxX) - x0), h = Math.max(1, this.Y(b.maxY) - y0);
    const pt = (p) => `<a:pt x="${this.X(p.x) - x0}" y="${this.Y(p.y) - y0}"/>`;
    let d = '';
    for (const sp of s.subpaths) {
      for (const c of sp.cmds) {
        if (c.op === 'M') d += `<a:moveTo>${pt(c.pts[0])}</a:moveTo>`;
        else if (c.op === 'L') d += `<a:lnTo>${pt(c.pts[0])}</a:lnTo>`;
        else if (c.op === 'C') d += `<a:cubicBezTo>${c.pts.map(pt).join('')}</a:cubicBezTo>`;
      }
      if (sp.closed) d += '<a:close/>';
    }
    const fillAttr = s.fill ? '' : ' fill="none"';
    const geom = `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${w}" h="${h}"${fillAttr}>${d}</a:path></a:pathLst></a:custGeom>`;
    const xf = `<a:xfrm><a:off x="${x0}" y="${y0}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
    return `<a:sp>${this.nv('nvSpPr', s.name || 'Freeform', '<a:cNvSpPr/>')}<a:spPr>${xf}${geom}${solidFill(s.fill)}${lnXml(s.ln, this.k)}</a:spPr></a:sp>`;
  }

  box(s) {
    const prst = s.t === 'ellipse' ? 'ellipse' : 'rect';
    return `<a:sp>${this.nv('nvSpPr', s.name || (prst === 'rect' ? 'Rectangle' : 'Oval'), '<a:cNvSpPr/>')}<a:spPr>${this.xfrm(s.x, s.y, s.w, s.h, rotAttr(s.rot))}<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>${solidFill(s.fill)}${lnXml(s.ln, this.k)}</a:spPr></a:sp>`;
  }

  text(s) {
    const k = this.k;
    const sz = Math.max(100, Math.min(400000, Math.round(s.fontPx * k / 127)));  // 1/100 pt; 12700 EMU = 1 pt
    const spc = Math.max(0, Math.min(158400, Math.round(s.lineH * k / 127)));
    const algn = s.align === 'left' ? 'l' : s.align === 'right' ? 'r' : 'ctr';
    const attrs = `lang="zh-TW" altLang="en-US" sz="${sz}"${s.bold ? ' b="1"' : ''}${s.italic ? ' i="1"' : ''} dirty="0"`;
    const font = `<a:latin typeface="${LATIN_FONT}"/><a:ea typeface="${EA_FONT}"/><a:cs typeface="${LATIN_FONT}"/>`;
    const fill = `<a:solidFill>${color(s.color, s.alpha)}</a:solidFill>`;
    const pPr = `<a:pPr algn="${algn}"><a:lnSpc><a:spcPts val="${spc}"/></a:lnSpc></a:pPr>`;
    const paras = (s.lines.length ? s.lines : ['']).map((line) => (line === ''
      ? `<a:p>${pPr}<a:endParaRPr ${attrs}>${fill}${font}</a:endParaRPr></a:p>`
      : `<a:p>${pPr}<a:r><a:rPr ${attrs}>${fill}${font}</a:rPr><a:t>${esc(line)}</a:t></a:r></a:p>`)).join('');
    const ins = (v) => Math.max(0, Math.round((v || 0) * k));
    const body = `<a:bodyPr wrap="none" lIns="${ins(s.lIns)}" tIns="0" rIns="${ins(s.rIns)}" bIns="0" rtlCol="0" anchor="ctr" anchorCtr="0"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paras}`;
    return `<a:sp>${this.nv('nvSpPr', s.name || 'Text', '<a:cNvSpPr txBox="1"/>')}<a:spPr>${this.xfrm(s.x, s.y, s.w, s.h, rotAttr(s.rot))}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${solidFill(s.fill)}<a:ln><a:noFill/></a:ln></a:spPr><a:txSp><a:txBody>${body}</a:txBody><a:useSpRect/></a:txSp></a:sp>`;
  }

  pic(s) {
    const blip = `<a:blip xmlns:r="${NS_R}" r:embed="rIdImg${s.media + 1}"/>`;
    return `<a:pic>${this.nv('nvPicPr', s.name || 'Picture', '<a:cNvPicPr><a:picLocks noChangeAspect="1"/></a:cNvPicPr>')}<a:blipFill>${blip}<a:stretch><a:fillRect/></a:stretch></a:blipFill><a:spPr>${this.xfrm(s.x, s.y, s.w, s.h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></a:spPr></a:pic>`;
  }

  group(s) {
    const inner = s.children.map((c) => this.shape(c)).join('');
    if (!inner) return '';
    const b = shapeBounds(s);
    const x = this.X(b.minX), y = this.Y(b.minY), w = Math.max(1, this.X(b.maxX) - x), h = Math.max(1, this.Y(b.maxY) - y);
    const xf = `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/><a:chOff x="${x}" y="${y}"/><a:chExt cx="${w}" cy="${h}"/></a:xfrm>`;
    return `<a:grpSp>${this.nv('nvGrpSpPr', s.name || 'Group', '<a:cNvGrpSpPr/>')}<a:grpSpPr>${xf}</a:grpSpPr>${inner}</a:grpSp>`;
  }
}

// Scale so the pasted result is no bigger than a 16:9 slide (PowerPoint does
// the same for a large pasted picture). Never enlarges.
export function emuScale(wPx, hPx) {
  if (!(wPx > 0) || !(hPx > 0)) return EMU_PER_PX;
  return Math.min(EMU_PER_PX, SLIDE_W / wPx, SLIDE_H / hPx);
}

// shapes: world-px shape list. bounds: world-px export rect. pictures: [Uint8Array PNG].
// Returns the drawing XML (one lockedCanvas) — exported for tests.
export function drawingXml(shapes, bounds, { k = emuScale(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) } = {}) {
  const wr = new Writer(k, bounds.minX, bounds.minY);
  const W = Math.max(1, Math.round((bounds.maxX - bounds.minX) * k));
  const H = Math.max(1, Math.round((bounds.maxY - bounds.minY) * k));
  const inner = shapes.map((s) => wr.shape(s)).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + `<a:graphic xmlns:a="${NS_A}"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/lockedCanvas">`
    + '<lc:lockedCanvas xmlns:lc="http://schemas.openxmlformats.org/drawingml/2006/lockedCanvas">'
    + '<a:nvGrpSpPr><a:cNvPr id="0" name=""/><a:cNvGrpSpPr/></a:nvGrpSpPr>'
    + `<a:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${W}" cy="${H}"/><a:chOff x="0" y="0"/><a:chExt cx="${W}" cy="${H}"/></a:xfrm></a:grpSpPr>`
    + inner
    + '</lc:lockedCanvas></a:graphicData></a:graphic>';
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export function buildGvmlPackage(shapes, bounds, pictures = [], opts = {}) {
  const ct = XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + (pictures.length ? '<Default Extension="png" ContentType="image/png"/>' : '')
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/clipboard/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>'
    + '</Types>';
  const rootRels = XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + `<Relationship Id="rId1" Type="${REL}/drawing" Target="clipboard/drawings/drawing1.xml"/></Relationships>`;
  const drawRels = XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + pictures.map((_, i) => `<Relationship Id="rIdImg${i + 1}" Type="${REL}/image" Target="../media/image${i + 1}.png"/>`).join('')
    + '</Relationships>';
  const files = [
    { name: '[Content_Types].xml', data: ct },
    { name: '_rels/.rels', data: rootRels },
    { name: 'clipboard/drawings/drawing1.xml', data: drawingXml(shapes, bounds, opts) },
  ];
  pictures.forEach((png, i) => files.push({ name: `clipboard/media/image${i + 1}.png`, data: png }));
  if (pictures.length) files.push({ name: 'clipboard/drawings/_rels/drawing1.xml.rels', data: drawRels });
  return zipStore(files);
}

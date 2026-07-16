// ===== OCR text-select tool (OCR 文字選取) =====
// Runs local OCR (Electron host only, via window.mechmarkHost.ocrRecognize) over
// the current base image, then lets the user drag-select the recognised words
// like selecting text on a web page and copy the plain text out (Ctrl+C).
// First version: horizontal text only, no rotation/vertical support.
//
// Word boxes come back in IMAGE PIXEL coordinates, which is exactly MechMark's
// world space (scene.baseImage is drawn at the origin, native size) — so they
// are used directly as world coordinates, no conversion needed.
//
// This module has no scene `type` handler: it never creates scene objects, it
// only owns transient tool-local state (OCR cache + text selection), same
// pattern as crop.js (which also omits `type`).

// ---- pure helpers (exported for standalone testing — no DOM access here) ----

// Flatten OCR `lines` (already in reading order) into a flat word list, each
// word tagged with its line index and a reading-order `order` index. Words
// within a line are sorted by x (trusting line order from the OCR engine).
export function flattenWords(lines) {
  const words = [];
  let order = 0;
  (lines || []).forEach((line, li) => {
    const ws = (line.words || []).slice().sort((a, b) => a.x - b.x);
    for (const w of ws) words.push({ ...w, line: li, order: order++ });
  });
  return words;
}

// Point-in-box hit test (world coords == word box coords).
export function hitTestWord(p, words) {
  for (const w of words) {
    if (p.x >= w.x && p.x <= w.x + w.w && p.y >= w.y && p.y <= w.y + w.h) return w;
  }
  return null;
}

// Nearest reading-order position for a drag point that isn't directly over a
// word: pick the nearest LINE first (by vertical distance to that line's
// combined box), then the nearest word within that line by horizontal
// distance — mirrors how web text-selection tracks the caret between words.
export function nearestOrderIndex(p, words) {
  if (!words.length) return null;
  const byLine = new Map();
  for (const w of words) {
    if (!byLine.has(w.line)) byLine.set(w.line, []);
    byLine.get(w.line).push(w);
  }
  let bestLine = null, bestLineD = Infinity;
  for (const ws of byLine.values()) {
    const minY = Math.min(...ws.map((w) => w.y));
    const maxY = Math.max(...ws.map((w) => w.y + w.h));
    const d = p.y < minY ? minY - p.y : p.y > maxY ? p.y - maxY : 0;
    if (d < bestLineD) { bestLineD = d; bestLine = ws; }
  }
  if (!bestLine) return null;
  let best = bestLine[0], bestD = Infinity;
  for (const w of bestLine) {
    const d = p.x < w.x ? w.x - p.x : p.x > w.x + w.w ? p.x - (w.x + w.w) : 0;
    if (d < bestD) { bestD = d; best = w; }
  }
  return best.order;
}

// Simple CJK heuristic (CJK Unified Ideographs + common punctuation ranges) —
// good enough to decide "glue with no space" vs "insert a space" between two
// adjacent words on the same line.
const CJK_RE = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;
export function isCJK(ch) { return !!ch && CJK_RE.test(ch); }

// OCR engines (Windows.Media.Ocr in particular) frequently split a decimal
// number in a CJK line into three separate word tokens, e.g. "25.4" comes
// back as "25" / "·" (U+00B7 middle dot, misread from '.') / "4". Left
// unmerged this renders as "25 · 4" with stray spaces. `mergeNumericRuns`
// glues a run of digit-token / single-char-separator / digit-token (chained
// arbitrarily, e.g. "1" "," "000" "," "000" -> "1,000,000") back into one
// token before the space-insertion pass runs. Only '.', ',' and '·' are
// recognised as separators, and only '·' is normalised (to '.') — ',' and
// '.' are passed through unchanged since a literal ',' likely means a
// thousands separator, not a misread decimal point.
const DIGIT_TOKEN_RE = /^[0-9０-９]+$/;
const SEP_CHARS = new Set(['.', ',', '·']);
function isSepToken(s) { return typeof s === 'string' && s.length === 1 && SEP_CHARS.has(s); }

// A token is "pure numeric" if it is a run of digit groups joined by '.'/','
// (i.e. either an untouched plain number, or the result of mergeNumericRuns
// above). Used by selectedText() to decide the CJK-adjacency no-space rule.
const NUMERIC_TOKEN_RE = /^[0-9０-９]+(?:[.,][0-9０-９]+)*$/;
function isPureNumericToken(s) { return typeof s === 'string' && NUMERIC_TOKEN_RE.test(s); }

// Input: an already order-sorted array of word tokens (as produced inside
// selectedText's filter/sort step). Output: a new array with same-line runs
// of digit/separator/digit tokens collapsed into single merged tokens.
// Pure function — exported standalone for unit testing.
export function mergeNumericRuns(sel) {
  const out = [];
  let i = 0;
  while (i < sel.length) {
    const w = sel[i];
    if (DIGIT_TOKEN_RE.test(w.text)) {
      let j = i;
      let text = w.text;
      while (
        j + 2 < sel.length &&
        sel[j + 1].line === w.line && sel[j + 2].line === w.line &&
        isSepToken(sel[j + 1].text) &&
        DIGIT_TOKEN_RE.test(sel[j + 2].text)
      ) {
        const sep = sel[j + 1].text === '·' ? '.' : sel[j + 1].text;
        text += sep + sel[j + 2].text;
        j += 2;
      }
      if (j > i) {
        out.push({ ...w, text });
        i = j + 1;
        continue;
      }
    }
    out.push(w);
    i++;
  }
  return out;
}

// Build the plain-text string for an inclusive reading-order range
// [lo, hi]. Lines are joined with '\n'; within a line, adjacent words get no
// space when both sides touching the join are CJK, or when a CJK boundary
// is adjacent to a pure numeric token (engineering-dimension convention,
// e.g. "外徑25.4公厘" — a number glued to CJK reads naturally with no
// space, unlike a mixed alnum token such as "M6" which keeps its space).
export function selectedText(words, startOrder, endOrder) {
  if (startOrder == null || endOrder == null) return '';
  const lo = Math.min(startOrder, endOrder), hi = Math.max(startOrder, endOrder);
  const sel0 = words.filter((w) => w.order >= lo && w.order <= hi).sort((a, b) => a.order - b.order);
  if (!sel0.length) return '';
  const sel = mergeNumericRuns(sel0);
  let out = '';
  let prev = null;
  for (const w of sel) {
    if (!prev) { out += w.text; }
    else if (w.line !== prev.line) { out += '\n' + w.text; }
    else {
      const a = prev.text.slice(-1), b = w.text.slice(0, 1);
      const noSpace = (isCJK(a) && isCJK(b)) ||
        (isCJK(a) && isPureNumericToken(w.text)) ||
        (isPureNumericToken(prev.text) && isCJK(b));
      out += noSpace ? w.text : ' ' + w.text;
    }
    prev = w;
  }
  return out;
}

// Merge a (possibly multi-line) word selection into one highlight rect per
// line so adjacent same-line words render as one continuous band, matching
// the look of a normal web text selection.
export function mergeSpans(words) {
  const byLine = new Map();
  for (const w of words) {
    if (!byLine.has(w.line)) byLine.set(w.line, []);
    byLine.get(w.line).push(w);
  }
  const spans = [];
  for (const ws of byLine.values()) {
    spans.push({
      x: Math.min(...ws.map((w) => w.x)),
      y: Math.min(...ws.map((w) => w.y)),
      w: Math.max(...ws.map((w) => w.x + w.w)) - Math.min(...ws.map((w) => w.x)),
      h: Math.max(...ws.map((w) => w.y + w.h)) - Math.min(...ws.map((w) => w.y)),
    });
  }
  return spans;
}

// ---- runtime state (module-local; no scene objects are ever created) ----
let deps = null; // { app, scene, toast } — set once via api.init()
let cache = { image: null, status: 'idle', lines: [], words: [] };
let selStart = null, selEnd = null; // reading-order indices, or null = no selection
let dragging = false;

function canvasEl() { return document.getElementById('canvas'); }
function setCursor(v) { const c = canvasEl(); if (c) c.style.cursor = v; }

function reset() {
  dragging = false;
  selStart = selEnd = null;
  setCursor('');
}

function invalidateIfImageChanged() {
  if (cache.image && deps && cache.image !== deps.scene.baseImage) {
    cache = { image: null, status: 'idle', lines: [], words: [] };
    selStart = selEnd = null;
  }
}

// Kick off (or re-use) OCR for the current base image. Called whenever the
// tool becomes active (see main.js ui.onToolChange), and defensively guards
// against the host API not existing yet (dev/browser mode, or Electron side
// not landed) with optional chaining throughout.
function activate() {
  if (!deps) return;
  const { app, scene, toast } = deps;
  invalidateIfImageChanged();

  const hasHost = !!(window.mechmarkHost?.isElectron && window.mechmarkHost?.ocrRecognize);
  if (!hasHost) {
    toast('OCR 僅桌面版支援', true);
    setTimeout(() => app.setTool('select'), 0); // defer: let the ocrtext switch finish first
    return;
  }
  if (!scene.baseImage) {
    toast('請先載入或截取圖片', true);
    setTimeout(() => app.setTool('select'), 0);
    return;
  }
  if (cache.image === scene.baseImage && (cache.status === 'done' || cache.status === 'running')) return;
  runOCR(scene, toast);
}

async function runOCR(scene, toast) {
  const img = scene.baseImage;
  cache = { image: img, status: 'running', lines: [], words: [] };
  deps.app.requestRender();
  try {
    const { w, h } = scene.imageSize;
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(img, 0, 0, w, h);
    const dataUrl = cv.toDataURL('image/png');
    const res = await window.mechmarkHost.ocrRecognize(dataUrl);
    if (cache.image !== img) return; // base image changed mid-flight — stale result, drop it
    if (!res || !res.ok) {
      cache = { image: img, status: 'error', lines: [], words: [] };
      const err = res?.error;
      toast(err === 'no-ocr-language' ? '系統未安裝任何 OCR 語言包' : `OCR 失敗：${err || '未知錯誤'}`, true);
      deps.app.requestRender();
      return;
    }
    const lines = res.lines || [];
    const words = flattenWords(lines);
    cache = { image: img, status: 'done', lines, words };
    if (res.zhHantAvailable === false) toast(`未安裝繁中 OCR 語言包，已改用 ${res.engineLanguage}`);
    else if (!lines.length) toast('未辨識到文字');
    deps.app.requestRender();
  } catch (e) {
    if (cache.image !== img) return;
    cache = { image: img, status: 'error', lines: [], words: [] };
    toast(`OCR 失敗：${e?.message || e}`, true);
    deps.app.requestRender();
  }
}

function hasSelection() { return cache.status === 'done' && selStart != null && selEnd != null; }
function getSelectedText() { return hasSelection() ? selectedText(cache.words, selStart, selEnd) : ''; }

export const tool = {
  reset,

  onPointerDown(p) {
    if (cache.status !== 'done') { selStart = selEnd = null; dragging = false; return; }
    const w = hitTestWord(p, cache.words);
    if (w) { selStart = selEnd = w.order; dragging = true; }
    else { selStart = selEnd = null; dragging = false; }
  },

  onPointerMove(p) {
    if (cache.status !== 'done') return;
    setCursor(hitTestWord(p, cache.words) ? 'text' : '');
    if (!dragging) return;
    const order = nearestOrderIndex(p, cache.words);
    if (order != null) selEnd = order;
  },

  onPointerUp() { dragging = false; },

  onDoubleClick(p, env) {
    if (cache.status !== 'done') return;
    const w = hitTestWord(p, cache.words);
    if (!w) return;
    const orders = cache.words.filter((x) => x.line === w.line).map((x) => x.order);
    selStart = Math.min(...orders);
    selEnd = Math.max(...orders);
    env.requestRender();
  },

  onKeyDown(ev) {
    if (ev.key === 'Escape') {
      if (selStart != null || selEnd != null) { selStart = selEnd = null; return true; }
      return false; // nothing to clear — let the caller decide (e.g. no-op here)
    }
    return false;
  },

  drawPreview(ctx, env) {
    if (cache.status === 'running') {
      const c = canvasEl();
      const vw = c ? c.clientWidth : 800, vh = c ? c.clientHeight : 600;
      const center = env.toWorld({ x: vw / 2, y: vh / 2 });
      const text = '辨識中…';
      const fontPx = env.px(14);
      ctx.save();
      ctx.font = `${fontPx}px 'IBM Plex Sans', sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const padX = env.px(14), padY = env.px(9);
      const tw = ctx.measureText(text).width;
      ctx.fillStyle = 'rgba(17,24,39,0.85)';
      ctx.beginPath();
      const rx = center.x - tw / 2 - padX, ry = center.y - fontPx / 2 - padY;
      const rw = tw + padX * 2, rh = fontPx + padY * 2, rr = env.px(6);
      ctx.roundRect ? ctx.roundRect(rx, ry, rw, rh, rr) : ctx.rect(rx, ry, rw, rh);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(text, center.x, center.y);
      ctx.restore();
      return;
    }
    if (cache.status !== 'done' || !cache.words.length) return;
    // Faint hint under every recognised word — low-key, never obscures the image.
    ctx.save();
    ctx.fillStyle = 'rgba(80,160,255,0.08)';
    for (const w of cache.words) ctx.fillRect(w.x, w.y, w.w, w.h);
    ctx.restore();
    // Selection highlight, merged per-line to look like a web text selection.
    if (selStart != null && selEnd != null) {
      const lo = Math.min(selStart, selEnd), hi = Math.max(selStart, selEnd);
      const sel = cache.words.filter((w) => w.order >= lo && w.order <= hi);
      ctx.save();
      ctx.fillStyle = 'rgba(51,144,255,0.35)';
      for (const span of mergeSpans(sel)) ctx.fillRect(span.x, span.y, span.w, span.h);
      ctx.restore();
    }
  },
};

// ---- host wiring (main.js calls api.init once; api.activate on tool switch) ----
function init(d) {
  deps = d;
  deps.scene.onChange(() => {
    if (cache.image && cache.image !== deps.scene.baseImage) {
      invalidateIfImageChanged();
      // If the user stays on the OCR tool while the image itself changes
      // (new capture/paste/crop), re-trigger straight away.
      if (deps.app.activeToolId === 'ocrtext') activate();
    }
  });
}

const api = { init, activate, hasSelection, getSelectedText };

export default { id: 'ocrtext', hotkey: 'o', icon: 'ic-ocrtext', label: 'OCR 選字', group: 0, tool, api };

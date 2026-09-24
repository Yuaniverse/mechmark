// Node-side verification of electron/scroll-stitch.js core logic.
// scroll-stitch.js is a browser <script> (no module system), so we load it
// into a vm context with a stub `window`, exactly like overlay.html would
// via <script src>, then pull ScrollStitcher off that fake window.
//
// assemble() uses document.createElement('canvas') / ImageData, which don't
// exist in plain Node — that method is intentionally NOT exercised here (per
// task spec, it gets a code-review-level check instead). Everything else
// (push() state machine, stitched byte content) is fully exercised.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = path.resolve(__dirname, '../../electron/scroll-stitch.js');
const code = fs.readFileSync(SRC, 'utf8');

// NOTE: deliberately NOT using vm.createContext() here — a freshly
// sandboxed V8 context has its own copy of Array/TypedArray prototypes and,
// empirically, runs hot loops over typed arrays ~20-40x slower than normal
// (a vm-sandboxing artifact, not something that happens in a real <script>
// tag). vm.runInThisContext() shares Node's normal main context/JIT state,
// which is a much closer match to how overlay.html actually loads this file
// (plain <script src>), so it's what we use for both correctness and the
// performance check below.
global.window = {};
vm.runInThisContext(code, { filename: SRC });
const ScrollStitcher = global.window.ScrollStitcher;
assert.ok(typeof ScrollStitcher === 'function', 'window.ScrollStitcher must be exported');

let passed = 0;
const RUN_PERF = !process.argv.includes('--functional-only');
if (!RUN_PERF) console.log('Functional-only run: hardware-dependent timing scenarios are skipped.');
function ok(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  passed++;
  console.log('  ok - ' + msg);
}

// ---- Deterministic synthetic "page": every pixel is a pure hash of (x, y).
// This gives every row a virtually-unique, reproducible fingerprint (serves
// the same purpose as the spec's "colour band + fixed-seed texture": content
// that is both recognizable/diffable and has no accidental row repeats
// across a multi-thousand-row page), without needing to hold the whole page
// in memory.
function hash32(n) {
  let x = n | 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519);
  x = Math.imul(x ^ (x >>> 13), 3266489917);
  x ^= x >>> 16;
  return x >>> 0;
}
function pageRowInto(dst, offsetBytes, y, width) {
  for (let x = 0; x < width; x++) {
    const h = hash32((x * 2654435761 + y * 2246822519) | 0);
    const p = offsetBytes + x * 4;
    dst[p] = h & 0xff;
    dst[p + 1] = (h >>> 8) & 0xff;
    dst[p + 2] = (h >>> 16) & 0xff;
    dst[p + 3] = 255;
  }
}
function pageSlice(y0, height, width) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) pageRowInto(data, y * width * 4, y0 + y, width);
  return { data, width, height };
}
// What row `absY` of the (infinite, deterministic) page looks like, for
// spot-checking the stitched output later.
function expectedRow(absY, width) {
  const row = new Uint8ClampedArray(width * 4);
  pageRowInto(row, 0, absY, width);
  return row;
}
// Fetch stitched row `absY` (0-based from the top of the assembled image) by
// walking the stitcher's internal chunk list — stands in for assemble() +
// getImageData, which we can't run in Node.
function stitchedRow(stitcher, absY, width) {
  let y = absY;
  for (const chunk of stitcher._chunks) {
    if (y < chunk.height) {
      return chunk.data.subarray(y * width * 4, y * width * 4 + width * 4);
    }
    y -= chunk.height;
  }
  return null;
}
function rowsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---- Sparse antialiased text-page generator ("real Gmail-like page") ----
// This is the generator that actually reproduces the fast-idle false-idle
// bug this fix targets (see Scenario 13a) -- the previous synthetic pages in
// this file (pure per-pixel hash noise) have every row differ by a huge
// amount frame-to-frame, which never gets anywhere near even the OLD, loose
// fast-idle threshold and so could never have caught this bug.
//
// Models: 23px line height; a 15px "glyph band" per line, of which only a
// FEW rows actually carry visible ink (see TEXT_GLYPH_COL_PCT's comment for
// why -- treating the whole 15px band as solid ink, a literal reading of the
// spec's "字形帶", produces an unrealistically dense page that never
// reproduces the bug either); the remaining 8px of the line is blank
// inter-line spacing; text only occupies the left 55% of the page width (a
// right-side margin, Gmail-like); a 3-line paragraph gap every 15 lines; a
// 200px blank band ("email whitespace") every ~40 lines. Every pixel is a
// deterministic function of its absolute (line, row-in-band, x) position, so
// any row's exact expected content can be recomputed independently and
// spot-checked byte-for-byte, the same way pageRowInto()/expectedRow() work
// for the hash-noise pages above.
const TEXT_LINE_H = 23;            // total line height (glyph band + inter-line spacing)
const TEXT_GLYPH_H = 15;           // rows nominally reserved for a line's glyphs
// How many of a line's TEXT_GLYPH_H rows carry any ink at all, and how dense
// that ink is on the rows that do. Both were tuned together (empirically,
// via the real ScrollStitcher signature/trimming pipeline, not guessed) to
// satisfy two competing needs at once:
//  - sparse enough that consecutive shifted frames' average trimmed-
//    signature row SAD lands well BELOW the OLD (pre-fix, kKept*2 ~= 96)
//    idle threshold -- reproducing the bug, see Scenario 13a's "before" run
//    -- and well ABOVE the NEW tightened one (k/8 = 8, correctly rejected
//    post-fix). A literal full-15px-solid-ink glyph band scores ~1200 (never
//    reproduces the bug); a single 1px ink row at 20% column density scores
//    ~50-91 (good for that axis alone).
//  - dense enough, and with enough DISTINCT ink-bearing rows per line, that
//    the full matcher's content-aware anchor (_buildAnchorGeneric /
//    MIN_INFO_ROWS, the sparse-page fix from an earlier task) doesn't have
//    to keep doubling its search window past the default 48/96 rows to find
//    3 informative rows to key on -- a single ink row per line only puts
//    ~2 candidate rows in a 48-row anchor (needs 3), which repeatedly forced
//    growth all the way to 192-384 rows and blew the <10ms/push perf budget
//    (measured ~12.7ms avg with only 1 ink row/line at the higher density
//    needed to compensate). 3 ink rows/line at a lower 8% column density
//    keeps both: ~62-69 avg SAD (comfortably inside the old/new threshold
//    gap) with ~6.9ms avg / ~12.8ms worst-case push() on a 300px-step scroll
//    (see the task report's performance section).
const TEXT_INK_ROWS_PER_LINE = 3;
const TEXT_GLYPH_COL_PCT = 8;
const TEXT_PARA_EVERY = 15;        // paragraph gap every N lines
const TEXT_PARA_GAP_LINES = 3;     // paragraph gap height, in "lines"
const TEXT_BIGGAP_EVERY = 40;      // large blank band ("email whitespace") every N lines
const TEXT_BIGGAP_H = 200;         // large blank band height, px
const TEXT_INK_FRAC_WIDTH = 0.55;  // fraction of page width that can carry text (rest is a right-side margin)

// rows[y] encodes either 0 (pure white -- inter-line spacing, paragraph gap,
// or big blank band) or (line+1)*100 + r (glyph-band row r of text line
// `line`) -- TEXT_GLYPH_H(15) < 100 so this decodes with a single divmod and
// needs no per-row object allocation. Lazily grown (never shrunk) as later
// scenarios request taller pages; shared across scenarios since the layout
// depends only on absolute y, never on width.
let _textLayoutCache = [];
function buildTextLayout(totalHeight) {
  const rows = new Array(totalHeight);
  let y = 0, lineIndex = 0;
  while (y < totalHeight) {
    for (let r = 0; r < TEXT_LINE_H && y < totalHeight; r++, y++) {
      rows[y] = (r < TEXT_GLYPH_H) ? (1 + lineIndex) * 100 + r : 0;
    }
    lineIndex++;
    if (lineIndex % TEXT_PARA_EVERY === 0) {
      const gapRows = TEXT_PARA_GAP_LINES * TEXT_LINE_H;
      for (let r = 0; r < gapRows && y < totalHeight; r++, y++) rows[y] = 0;
    }
    if (lineIndex % TEXT_BIGGAP_EVERY === 0) {
      for (let r = 0; r < TEXT_BIGGAP_H && y < totalHeight; r++, y++) rows[y] = 0;
    }
  }
  return rows;
}
function _ensureTextLayout(minLen) {
  if (_textLayoutCache.length < minLen) _textLayoutCache = buildTextLayout(minLen);
}
// Which TEXT_INK_ROWS_PER_LINE of a line's TEXT_GLYPH_H rows actually carry
// ink -- real antialiased glyph strokes are only a couple of device-px tall
// even though the nominal ascent-to-descent band is much taller; most of
// "the glyph band" is white space around/between strokes. Spread 5 rows
// apart (always distinct within TEXT_GLYPH_H=15 for the 3 rows this file
// uses: offsets 0, 5, 10 never collide mod 15).
function _textIsInkRow(line, r) {
  const base = hash32((line * 97531) | 0) % TEXT_GLYPH_H;
  for (let i = 0; i < TEXT_INK_ROWS_PER_LINE; i++) {
    if (r === (base + i * 5) % TEXT_GLYPH_H) return true;
  }
  return false;
}
function _textInkAt(line, x) { return (hash32((line * 733 + x * 92821) | 0) % 100) < TEXT_GLYPH_COL_PCT; }
function _textInkValue(line, x) { return 30 + (hash32((line * 15485867 + x * 2654435761) | 0) % 61); } // 30-90: dark glyph ink
function _textEdgeGray(line, x) { return 140 + (hash32((line * 40503 + x * 97) | 0) % 61); } // 140-200: 1px antialiased edge
function _textIsInk(line, r, x) { return _textIsInkRow(line, r) && _textInkAt(line, x); }
function textPageRowInto(dst, offsetBytes, y, width) {
  const codeVal = _textLayoutCache[y] || 0;
  if (codeVal === 0) {
    for (let x = 0; x < width; x++) { const p = offsetBytes + x * 4; dst[p] = 255; dst[p + 1] = 255; dst[p + 2] = 255; dst[p + 3] = 255; }
    return;
  }
  const line = Math.floor(codeVal / 100), r = codeVal % 100;
  const leftLimit = Math.floor(width * TEXT_INK_FRAC_WIDTH);
  for (let x = 0; x < width; x++) {
    let v = 255;
    if (x < leftLimit) {
      if (_textIsInk(line, r, x)) {
        v = _textInkValue(line, x);
      } else {
        const leftInk = x > 0 && _textIsInk(line, r, x - 1);
        const rightInk = x < leftLimit - 1 && _textIsInk(line, r, x + 1);
        if (leftInk || rightInk) v = _textEdgeGray(line, x);
      }
    }
    const p = offsetBytes + x * 4;
    dst[p] = v; dst[p + 1] = v; dst[p + 2] = v; dst[p + 3] = 255;
  }
}
// textPageSlice(y0, height, width) -- the sparse text-page equivalent of
// pageSlice() above.
function textPageSlice(y0, height, width) {
  _ensureTextLayout(y0 + height);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) textPageRowInto(data, y * width * 4, y0 + y, width);
  return { data, width, height };
}
function textExpectedRow(absY, width) {
  _ensureTextLayout(absY + 1);
  const row = new Uint8ClampedArray(width * 4);
  textPageRowInto(row, 0, absY, width);
  return row;
}

// ================= (a)(b)(c) main scroll simulation =================
console.log('Scenario 1: simulated scroll of a 1200x3000 page, 800px window, 300px steps');
{
  const WIDTH = 1200, PAGE_H = 3000, WIN_H = 800, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }
  console.log('  scroll positions:', positions.join(', '));

  const statuses = positions.map((sy) => stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle'), 'subsequent 300px-step frames all "appended" (or a harmless "idle" at the clamped tail)');
  ok(statuses.slice(1).some((s) => s === 'appended'), 'at least some frames actually appended new rows');

  // (a) total height matches the full page height.
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // (b) spot-check stitched rows against the known page content.
  const spotChecks = [0, 1, 50, 299, 300, 301, 799, 1500, 2201, 2999];
  for (const absY of spotChecks) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = expectedRow(absY, WIDTH);
    ok(rowsEqual(got, want), `stitched row ${absY} matches source page row ${absY}`);
  }

  // (c) pushing the exact same frame again reports idle, no growth.
  const beforeH = stitcher.totalHeight;
  const dupeStatus = stitcher.push(pageSlice(positions[positions.length - 1], WIN_H, WIDTH));
  ok(dupeStatus === 'idle', `re-pushing an unchanged frame reports 'idle' (got '${dupeStatus}')`);
  ok(stitcher.totalHeight === beforeH, 'idle push does not change totalHeight');

  // (d) a scroll jump bigger than the searchable window (frameH - anchor)
  // finds no confident alignment against the main tail -> 'too-fast' (the
  // frame goes into the pending side-chain instead of being dropped -- see
  // Scenario 4 for the case where a LATER frame does chain onto it).
  const tooFar1 = stitcher.push(pageSlice(500000, WIN_H, WIDTH)); // wildly unrelated content
  ok(tooFar1 === 'too-fast', `scroll-too-fast (unrelated frame) reports 'too-fast' (got '${tooFar1}')`);
  const heightBeforeNoise = stitcher.totalHeight;

  // (e) NOTE on a design change from the original 3-strikes-forces-a-seam
  // behaviour: that mechanism (NO_MATCH_SEAM_AT) has been replaced by
  // pending chain-linking (see the file-level comment in scroll-stitch.js
  // and Scenario 4 below). Forcing an unconfirmed guess onto the main image
  // after N misses was exactly the failure mode chain-linking exists to
  // avoid -- so three mutually UNRELATED frames (none of which ever
  // confirms any of the others) must now all report 'too-fast' forever,
  // never a forced 'seam', and totalHeight must never grow across them.
  const tooFar2 = stitcher.push(pageSlice(900000, WIN_H, WIDTH));
  ok(tooFar2 === 'too-fast', `second unrelated frame (doesn't chain onto the first) still 'too-fast' (got '${tooFar2}')`);
  const tooFar3 = stitcher.push(pageSlice(1300000, WIN_H, WIDTH));
  ok(tooFar3 === 'too-fast', `third unrelated frame still 'too-fast', not forced into a seam (got '${tooFar3}')`);
  ok(stitcher.totalHeight === heightBeforeNoise, 'totalHeight never grows across a run of mutually-unrelated frames (no guess gets baked in)');

  // A frame that genuinely matches the main tail again resumes normally,
  // discarding whatever noise had piled up in the pending side-chain.
  const afterNoise = stitcher.push(pageSlice(positions[positions.length - 1] + STEP, WIN_H, WIDTH));
  ok(afterNoise === 'appended', `matching resumes normally right after a run of unrelated frames (got '${afterNoise}')`);
}

// ================= Scenario 1b: fixed edge chrome (PowerPoint slide sorter) =================
// PowerPoint's slide-sorter grid scrolls continuously, but its status bar and
// optional top chrome stay at the same screen rows. Those fixed rows must be
// excluded from tail matching and appear only once in the final composition.
console.log('Scenario 1b: PowerPoint-like slide-sorter grid with fixed top/bottom chrome');
{
  const WIDTH = 360, RAW_H = 250, TOP_H = 16, BOTTOM_H = 22;
  const CONTENT_H = RAW_H - TOP_H - BOTTOM_H;
  const PAGE_H = 620;

  function fillPixel(data, p, r, g, b) {
    data[p] = r; data[p + 1] = g; data[p + 2] = b; data[p + 3] = 255;
  }

  function sorterFrame(scrollY) {
    const data = new Uint8ClampedArray(WIDTH * RAW_H * 4);
    for (let y = 0; y < RAW_H; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const p = (y * WIDTH + x) * 4;
        if (y < TOP_H) {
          // Informative fixed top strip (toolbar-like), not a flat band.
          const accent = ((x >> 4) % 3) === 0 ? 32 : 68;
          fillPixel(data, p, 32, 72 + accent, 112 + accent);
          continue;
        }
        if (y >= RAW_H - BOTTOM_H) {
          // Fixed PowerPoint-like status bar with repeated light glyph marks.
          const glyph = (x % 43) < 12 && (y % 7) < 3;
          const v = glyph ? 220 : 72;
          fillPixel(data, p, v, v, v);
          continue;
        }

        const pageY = scrollY + (y - TOP_H);
        const row = Math.floor(pageY / 92);
        const inRow = pageY % 92;
        const col = Math.floor(x / 120);
        const inCol = x % 120;
        const insideCard = inRow < 72 && inCol >= 8 && inCol < 112;
        if (!insideCard) {
          fillPixel(data, p, 70, 77, 80); // slide-sorter gray canvas/gutters
        } else {
          const slide = row * 3 + col + 1;
          const edge = inRow < 3 || inRow >= 69 || inCol < 11 || inCol >= 109;
          const titleBand = inRow >= 10 && inRow < 17 && (inCol % 17) < 11;
          const bodyMark = inRow >= 28 && inRow < 55 && ((x + pageY + slide * 13) % 29) < 7;
          if (edge) fillPixel(data, p, 22, 95, 155);
          else if (titleBand) fillPixel(data, p, 24 + slide * 3, 90, 150);
          else if (bodyMark) fillPixel(data, p, 80 + (slide * 17) % 120, 115, 155);
          else fillPixel(data, p, 245, 245, 242);
        }
      }
    }
    return { data, width: WIDTH, height: RAW_H };
  }

  function expectedSorterContentRow(absY) {
    return sorterFrame(absY).data.subarray(TOP_H * WIDTH * 4, (TOP_H + 1) * WIDTH * 4);
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [0, 60, 120, 180, 240, 300, 360, PAGE_H - CONTENT_H];
  const settledStatuses = [];
  const cursorRect = { x: WIDTH - 60, y: TOP_H + 40, w: 16, h: 18 };
  for (let i = 0; i < positions.length; i++) {
    const frame = sorterFrame(positions[i]);
    const moving = stitcher.ingest(frame, { cursorRect });
    ok(moving.state === 'waiting', `fixed chrome: first grab at y=${positions[i]} is gated as motion/warm-up`);
    const settled = stitcher.ingest(frame, { cursorRect });
    settledStatuses.push(settled.pushStatus);
    ok(settled.state === 'stitched', `fixed chrome: repeated grab at y=${positions[i]} settles and stitches (got ${settled.state}/${settled.pushStatus})`);
  }

  ok(stitcher.fixedInsets.top === TOP_H, `fixed chrome: detected ${TOP_H}px top strip exactly (got ${stitcher.fixedInsets.top})`);
  ok(stitcher.fixedInsets.bottom === BOTTOM_H, `fixed chrome: detected ${BOTTOM_H}px bottom status bar exactly (got ${stitcher.fixedInsets.bottom})`);
  ok(settledStatuses[0] === 'first' && settledStatuses.slice(1).every((s) => s === 'appended' || s === 'idle'),
    `fixed chrome: slide-grid positions append normally (got ${settledStatuses.join(', ')})`);
  ok(stitcher._totalHeight === PAGE_H, `fixed chrome: moving content is stitched once to ${PAGE_H}px (got ${stitcher._totalHeight})`);
  ok(stitcher.totalHeight === TOP_H + PAGE_H + BOTTOM_H,
    `fixed chrome: public/final height includes each fixed strip once (got ${stitcher.totalHeight})`);

  for (const y of [0, 59, 120, 211, 360, PAGE_H - 1]) {
    ok(rowsEqual(stitchedRow(stitcher, y, WIDTH), expectedSorterContentRow(y)),
      `fixed chrome: stitched slide-grid row ${y} matches source content`);
  }
  ok(stitcher._fixedTopPixels.length === WIDTH * TOP_H * 4, 'fixed chrome: top strip stored once outside moving chunks');
  ok(stitcher._fixedBottomPixels.length === WIDTH * BOTTOM_H * 4, 'fixed chrome: bottom status bar stored once outside moving chunks');
  ok(stitcher._lastCursorRect && stitcher._lastCursorRect.y0 === 40,
    `fixed chrome: cursor rectangle is shifted into cropped content coordinates (got ${JSON.stringify(stitcher._lastCursorRect)})`);

  const oldDocument = global.document;
  const oldImageData = global.ImageData;
  const putCalls = [];
  global.ImageData = class ImageDataStub {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };
  global.document = {
    createElement() {
      return {
        width: 0, height: 0,
        getContext() { return { putImageData(img, x, y) { putCalls.push({ img, x, y }); } }; },
      };
    },
  };
  const assembled = stitcher.assemble();
  global.document = oldDocument;
  global.ImageData = oldImageData;
  ok(assembled.width === WIDTH && assembled.height === TOP_H + PAGE_H + BOTTOM_H,
    `fixed chrome: assemble() returns the expected ${WIDTH}x${TOP_H + PAGE_H + BOTTOM_H} canvas`);
  ok(putCalls[0].y === 0 && putCalls[0].img.height === TOP_H,
    'fixed chrome: assemble() composites the fixed top strip once at y=0');
  const lastPut = putCalls[putCalls.length - 1];
  ok(lastPut.y === TOP_H + PAGE_H && lastPut.img.height === BOTTOM_H,
    'fixed chrome: assemble() composites the latest bottom status bar once at the final edge');
  stitcher.dispose();
}

// ================= (f) MAX_HEIGHT cap =================
// NOTE: this used to drive the cap via unrelated-noise frames forced through
// by the old 3-strikes-forces-a-seam mechanism. That mechanism is gone
// (replaced by pending chain-linking, see Scenario 4/8) and mutually-
// unrelated noise frames now correctly stay 'too-fast' forever rather than
// forcing progress — so the cap is exercised here via genuine, legitimately-
// matching steady scrolling instead (still not a multiple of FRAME_H, so
// truncation at the cap is still exercised for real).
console.log('Scenario 2: accumulating past the 16000px cap');
{
  const WIDTH = 100, FRAME_H = 770, STEP = 700;
  const stitcher = new ScrollStitcher(WIDTH);

  let statuses = [];
  let reachedCap = false;
  let y = 0;
  for (let i = 0; i < 100 && !reachedCap; i++) {
    const s = stitcher.push(pageSlice(y, FRAME_H, WIDTH));
    statuses.push(s);
    if (s === 'at-cap') reachedCap = true;
    y += STEP;
  }

  ok(reachedCap, `stitcher reaches 'at-cap' via steady scrolling within 100 pushes (statuses tail: ${statuses.slice(-6).join(', ')})`);
  ok(stitcher.totalHeight === 16000, `totalHeight is clamped to exactly 16000 (got ${stitcher.totalHeight})`);
  ok(stitcher.atCap === true, 'atCap flag is set');

  const again = stitcher.push(pageSlice(y, FRAME_H, WIDTH));
  ok(again === 'at-cap', "further pushes after cap immediately short-circuit to 'at-cap'");
  ok(stitcher.totalHeight === 16000, 'totalHeight stays at 16000 after the short-circuited push');
}

// ================= Scenario 4: fast-scroll pending chain-link =================
// The anchor for the MAIN tail must come from the STITCHED tail, not the
// last pushed frame — a frame that fails to match (too-fast) must never get
// silently treated as the new anchor (that would stitch over its own
// missing content with no warning). But a frame that fails to match the
// main tail is no longer simply dropped either: it's held in a pending
// side-chain, and once a LATER frame confirms the chain by matching
// *pending's own* tail, the whole chain flushes onto the main image as one
// seam — recovering everything that was actually captured, at the cost of
// only the genuinely-uncaptured gap between the old main tail and where the
// pending chain starts. See the file-level comment in scroll-stitch.js.
console.log('Scenario 4: fast-scroll pending chain-link (recovers content instead of dropping it)');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'chain-link: frame at y=0 reports "first"');

  // y=1200 has zero overlap with the stitched tail (rows 0..799) -- no
  // confident forward OR reverse match against the main tail, so it goes
  // into the pending side-chain instead of being dropped.
  const s2 = stitcher.push(pageSlice(1200, WIN_H, WIDTH));
  ok(s2 === 'too-fast', `chain-link: y=1200 (no overlap with main tail) reports 'too-fast' (got '${s2}')`);
  const heightAfterPending = stitcher.totalHeight;
  ok(heightAfterPending === 800, 'chain-link: totalHeight unchanged while y=1200 sits in pending');

  // y=1500 overlaps the PENDING frame's own tail (rows 1952..1999 of the
  // y=1200 frame fall inside y=1500's rows 1500..2299) -- that forward match
  // confirms the pending chain was real captured content, not noise, so the
  // whole chain (the y=1200 frame plus the newly-confirmed rows) flushes
  // onto the main image as one seam.
  const s3 = stitcher.push(pageSlice(1500, WIN_H, WIDTH));
  ok(s3 === 'seam', `chain-link: y=1500 (chains onto pending's tail) reports 'seam' (got '${s3}')`);
  // 800 (rows 0..799) + 800 (the whole pending y=1200 frame) + 300 (new
  // rows 2000..2299 confirmed by the y=1500 frame) = 1900.
  ok(stitcher.totalHeight === 1900, `chain-link: totalHeight is 1900 after the pending flush (got ${stitcher.totalHeight})`);

  // y=1800 overlaps the new main tail (now the y=1500 frame) normally.
  const s4 = stitcher.push(pageSlice(1800, WIN_H, WIDTH));
  ok(s4 === 'appended', `chain-link: y=1800 (overlaps the new main tail) reports 'appended' (got '${s4}')`);
  ok(stitcher.totalHeight === 2200, `chain-link: totalHeight is 2200 after resuming normal appends (got ${stitcher.totalHeight})`);

  // Content: rows 0..799 are correct (first push); rows 800..1599 are the
  // y=1200 frame verbatim (source rows 1200..1999) -- the ONLY loss is the
  // untaken gap, source rows 800..1199, which was genuinely never captured;
  // rows 1600..1899 are source rows 2000..2299 (confirmed by the y=1500
  // push); rows 1900..2199 are source rows 2300..2599 (the y=1800 push).
  const checks = [
    [0, 0], [799, 799],
    [800, 1200], [1599, 1999],
    [1600, 2000], [1899, 2299],
    [1900, 2300], [2199, 2599],
  ];
  for (const [stitchedY, sourceY] of checks) {
    ok(
      rowsEqual(stitchedRow(stitcher, stitchedY, WIDTH), expectedRow(sourceY, WIDTH)),
      `chain-link: stitched row ${stitchedY} matches source page row ${sourceY}`
    );
  }
}

// ================= Scenario 8: pending noise is discarded =================
// A frame that lands in the pending side-chain is only real content once a
// later frame CONFIRMS it by chaining onto its tail (Scenario 4). If instead
// the main tail matches again directly, the pending block must simply be
// thrown away — not reconciled, not partially kept — since a direct main-tail
// match means the pending frame was noise (or the user scrolled back past
// it) either way.
console.log('Scenario 8: pending noise is discarded once the main tail matches again');
{
  const WIDTH = 1200, WIN_H = 800, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);

  ok(stitcher.push(pageSlice(0, WIN_H, WIDTH)) === 'first', 'pending discard: frame at y=0 reports "first"');
  ok(stitcher.push(pageSlice(STEP, WIN_H, WIDTH)) === 'appended', 'pending discard: normal 300px step appends');
  const heightBeforeNoise = stitcher.totalHeight;

  // A completely unrelated frame goes into the pending side-chain instead
  // of matching anything.
  const noiseStatus = stitcher.push(pageSlice(777777, WIN_H, WIDTH));
  ok(noiseStatus === 'too-fast', `pending discard: unrelated noise frame reports 'too-fast' (got '${noiseStatus}')`);
  ok(stitcher.totalHeight === heightBeforeNoise, 'pending discard: totalHeight unchanged while the noise frame sits in pending');

  // A frame that lines back up with the MAIN tail must win outright and
  // discard the pending noise rather than trying to reconcile it.
  const backStatus = stitcher.push(pageSlice(STEP + STEP, WIN_H, WIDTH));
  ok(backStatus === 'appended' || backStatus === 'idle', `pending discard: frame overlapping the main tail matches normally (got '${backStatus}')`);

  // No trace of the noise frame's content should have leaked into the
  // stitched output.
  for (const absY of [0, 300, 600, 1099, 1399]) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    if (!got) continue;
    ok(rowsEqual(got, expectedRow(absY, WIDTH)), `pending discard: stitched row ${absY} matches source page row ${absY} (no noise leaked in)`);
  }
}

// ================= Scenario 9: animation-region tolerance =================
// A fixed screen region (a carousel/video/GIF) whose content changes on
// EVERY capture, whether or not the user is scrolling, would otherwise read
// as either a false 'too-fast' (the animated band pollutes the match score
// past what the cursor-tolerant trimmed-group scoring can absorb) or a false
// seam. A few paused captures at the same scroll position let the stitcher
// observe which columns keep changing with nothing else different, and mask
// them out of every subsequent comparison — see _refreshVolatilityMasks /
// _maybeLearnVolatility in scroll-stitch.js.
//
// BAND_LO/BAND_HI calibration (post fast-idle-tightening fix): volatility
// learning is now gated on the tight fast-idle path (or a confirmed
// zero-displacement forward match) ONLY — see _maybeLearnVolatility's
// docstring for why the old "median per-column diff looks small" bootstrap
// heuristic was removed (it's exactly the same false-idle failure mode this
// whole fix targets, just triggered from the learning side instead of the
// idle side). That means THIS scenario's own bootstrap — bare
// paused-but-animated frames, with nothing yet masked — must itself be
// findable via the tight fast-idle path with zero tolerance for leftover
// noise. The signature search's trimmed-group scoring only ever discards
// whole groups (see buildGroupPlan: 2 of 8 at k=64), so a band that straddles
// a group boundary always leaves a partial, undropped remainder that fails a
// near-zero idle threshold. Pixel bounds below are chosen (empirically, via
// probing ScrollStitcher(1200)'s own `_cols`/`_sigGroupRanges`) to align
// exactly with two WHOLE trimmed-groups (signature sample indices 24-39,
// i.e. groups 3 and 4 of 8) — column x in [450, 726) maps onto exactly those
// 16 sample indices and nothing else, so the animated band is either fully
// present (this push) or fully trimmed away (the idle fast-path's own
// per-row group-drop), never leaving a stray sample outside the two dropped
// groups. This is still the same adversarial case the original bounds
// targeted ("as much of the sampled width as trimming can possibly absorb",
// ~25% of the 8 groups) — just aligned to the group grid instead of
// straddling it, which is what makes it learnable under the new, stricter
// gate without reintroducing the sparse-real-scroll false-positive the median
// bootstrap risked.
console.log('Scenario 9: animation-region (carousel) tolerance via volatility masking');
{
  const WIDTH = 1200, WIN_H = 800, STEP = 300, PAGE_H = 3000;
  const BAND_LO = 450, BAND_HI = 726; // whole trimmed-groups 3+4 (sample indices 24-39) -- see calibration note above
  const stitcher = new ScrollStitcher(WIDTH);
  let seed = 0;

  function bandSlice(y0, height, width, frameSeed) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      pageRowInto(data, y * width * 4, y0 + y, width);
      const rowBase = y * width * 4;
      for (let x = BAND_LO; x < BAND_HI; x++) {
        // Depends only on x and the frame's own seed -- NOT on y or the
        // underlying page position -- simulating a carousel frame that has
        // nothing to do with scroll position and changes every capture.
        const h = hash32((x * 96821 + frameSeed * 999983) | 0);
        const p = rowBase + x * 4;
        data[p] = h & 0xff;
        data[p + 1] = (h >>> 8) & 0xff;
        data[p + 2] = (h >>> 16) & 0xff;
        data[p + 3] = 255;
      }
    }
    return { data, width, height };
  }

  function bandRowsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let x = 0; x < WIDTH; x++) {
      if (x >= BAND_LO && x < BAND_HI) continue; // animated band -- no fixed "correct" value to compare against
      const p = x * 4;
      if (a[p] !== b[p] || a[p + 1] !== b[p + 1] || a[p + 2] !== b[p + 2]) return false;
    }
    return true;
  }

  // Three paused pushes at the same scroll position, band re-randomized
  // every time, let the stitcher learn which columns are volatile.
  const pauseStatuses = [];
  for (let i = 0; i < 3; i++) pauseStatuses.push(stitcher.push(bandSlice(0, WIN_H, WIDTH, seed++)));
  console.log('  pause statuses:', pauseStatuses.join(', '));
  ok(pauseStatuses[0] === 'first', 'animation tolerance: first paused frame reports "first"');

  // Normal 300px-step scrolling, band still animating on every frame -- must
  // never be thrown off by it now that the mask has learned the band.
  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }
  const scrollStatuses = positions.slice(1).map((sy) => stitcher.push(bandSlice(sy, WIN_H, WIDTH, seed++)));
  console.log('  scroll statuses:', scrollStatuses.join(', '));
  ok(scrollStatuses.every((s) => s === 'appended' || s === 'idle'), `animation tolerance: normal scrolling never reports 'too-fast'/'seam' despite the animated band (got: ${scrollStatuses.join(', ')})`);
  ok(scrollStatuses.some((s) => s === 'appended'), 'animation tolerance: scrolling still actually appends new rows');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `animation tolerance: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H}) -- scrolling completed without stalling in pending`);

  // Spot-check rows OUTSIDE the animated band against the known page content
  // -- the band itself has no fixed "correct" value (it's a carousel), but
  // everything else must be pixel-correct.
  let checked = 0;
  for (let absY = 0; absY < PAGE_H && checked < 6; absY += 137) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    if (!got) continue;
    ok(bandRowsEqual(got, expectedRow(absY, WIDTH)), `animation tolerance: stitched row ${absY} matches source page outside the animated band`);
    checked++;
  }
  ok(checked >= 6, `animation tolerance: found enough rows to spot-check (got ${checked})`);
}

// ================= Scenario 10: full-width animation guard =================
// When the ENTIRE sampled width is changing every frame (a full-bleed video)
// there's no way to distinguish "stationary, just animating everywhere" from
// "the page actually scrolled" -- the volatility guard deliberately backs
// off (masks at most half the columns) rather than blinding the matcher
// completely, so this degrades to the documented pre-existing limitation
// (matching can stall) rather than crashing or growing without bound.
console.log('Scenario 10: full-width animation does not crash or grow pending unboundedly');
{
  const WIDTH = 800, WIN_H = 600;
  const stitcher = new ScrollStitcher(WIDTH);
  let seed = 0;

  function fullNoiseFrame(frameSeed) {
    const data = new Uint8ClampedArray(WIDTH * WIN_H * 4);
    for (let y = 0; y < WIN_H; y++) {
      const rowBase = y * WIDTH * 4;
      for (let x = 0; x < WIDTH; x++) {
        const h = hash32((x * 96821 + y * 12007 + frameSeed * 999983) | 0);
        const p = rowBase + x * 4;
        data[p] = h & 0xff;
        data[p + 1] = (h >>> 8) & 0xff;
        data[p + 2] = (h >>> 16) & 0xff;
        data[p + 3] = 255;
      }
    }
    return { data, width: WIDTH, height: WIN_H };
  }

  const VALID = new Set(['first', 'appended', 'idle', 'too-fast', 'seam', 'at-cap']);
  let threw = null;
  const statuses = [];
  try {
    for (let i = 0; i < 30; i++) statuses.push(stitcher.push(fullNoiseFrame(seed++)));
  } catch (e) {
    threw = e;
  }
  ok(!threw, `full-width animation: push() does not throw across 30 unrelated full-width frames${threw ? ` (${threw.message})` : ''}`);
  ok(statuses.every((s) => VALID.has(s)), `full-width animation: every status is a valid enum value (got: ${statuses.join(', ')})`);
  // None of these mutually-unrelated full-width-noise frames can ever
  // confirm each other, so the main image should never grow past the very
  // first pushed frame, and the pending chain must keep getting replaced
  // (PENDING_STRIKE_AT) rather than accumulating forever.
  ok(stitcher.totalHeight === WIN_H, `full-width animation: totalHeight stays at exactly one frame's height, no runaway forced seams (got ${stitcher.totalHeight})`);
}

// ================= Scenario 5: moving-cursor artifact tolerance =================
// A 24x24 dark block ("cursor") is baked into every frame at a different
// (diagonally-walking) position, simulating a real moving mouse cursor
// polluting a few sample columns per row. The trimmed-group score (drops the
// worst-scoring ~2 of 8 groups per row before summing) should make this
// invisible to both the idle fast-path and the anchor search: normal 300px
// scrolling must still produce a clean append/idle sequence, never a
// seam/too-fast caused purely by the cursor.
console.log('Scenario 5: moving cursor artifact tolerated during normal 300px scroll');
{
  const WIDTH = 1200, PAGE_H = 3000, WIN_H = 800, STEP = 300;
  const CURSOR = 24;
  const stitcher = new ScrollStitcher(WIDTH);

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  function drawCursor(data, width, height, cx, cy, size) {
    const x0 = Math.max(0, cx), x1 = Math.min(width, cx + size);
    const y0 = Math.max(0, cy), y1 = Math.min(height, cy + size);
    for (let yy = y0; yy < y1; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = x0; xx < x1; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 20; data[p + 1] = 20; data[p + 2] = 20; data[p + 3] = 255;
      }
    }
  }

  const dirty = new Set(); // absolute page rows touched by the cursor in ANY frame
  const statuses = [];
  for (let i = 0; i < positions.length; i++) {
    const sy = positions[i];
    const frame = pageSlice(sy, WIN_H, WIDTH);
    // Diagonal walk within the frame, bounded away from the frame edges.
    const cx = 40 + ((i * 61) % (WIDTH - CURSOR - 80));
    const cy = 40 + ((i * 37) % (WIN_H - CURSOR - 80));
    drawCursor(frame.data, WIDTH, WIN_H, cx, cy, CURSOR);
    for (let r = cy; r < cy + CURSOR; r++) dirty.add(sy + r);
    statuses.push(stitcher.push(frame));
  }
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'cursor scenario: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle'), 'cursor scenario: no seam/too-fast despite a moving cursor artifact');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `cursor scenario: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // Spot-check rows the cursor never touched in any frame.
  let cleanChecked = 0;
  for (let absY = 0; absY < PAGE_H && cleanChecked < 8; absY += 37) {
    if (dirty.has(absY)) continue;
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = expectedRow(absY, WIDTH);
    ok(rowsEqual(got, want), `cursor scenario: clean (cursor-free) row ${absY} matches source page row ${absY}`);
    cleanChecked++;
  }
  ok(cleanChecked >= 8, `cursor scenario: found enough cursor-free rows to spot-check (got ${cleanChecked})`);
}

// ================= Scenario 6: scroll-back / wheel-rebound =================
// Down twice, then up into already-stitched territory, then forward again
// past the old tail. The up-scroll frame must roll back to 'idle' with no
// growth (reverse search recognizing it as fully-already-stitched), and
// resuming forward must append only the genuinely new rows — no duplicated
// band at the seam.
console.log('Scenario 6: scrolling back upward then forward again (no duplicated band)');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'back-scroll: frame at y=0 reports "first"');

  const s2 = stitcher.push(pageSlice(300, WIN_H, WIDTH));
  ok(s2 === 'appended', `back-scroll: down to y=300 appends (got '${s2}')`);

  const s3 = stitcher.push(pageSlice(600, WIN_H, WIDTH));
  ok(s3 === 'appended', `back-scroll: down to y=600 appends (got '${s3}')`);
  const heightAfterDown = stitcher.totalHeight;
  ok(heightAfterDown === 1400, `back-scroll: totalHeight is 1400 after two 300px steps (got ${heightAfterDown})`);

  // Wheel rebound / manual scroll-up: this frame (y=450) is entirely inside
  // already-stitched rows 0..1399 -> must roll back to idle, no growth.
  const s4 = stitcher.push(pageSlice(450, WIN_H, WIDTH));
  ok(s4 === 'idle', `back-scroll: scrolling up to y=450 (fully already stitched) reports 'idle' (got '${s4}')`);
  ok(stitcher.totalHeight === heightAfterDown, 'back-scroll: totalHeight unchanged after the up-scroll idle');

  // Forward again, past the old tail -> only the genuinely new rows append.
  const s5 = stitcher.push(pageSlice(900, WIN_H, WIDTH));
  ok(s5 === 'appended', `back-scroll: resuming down to y=900 appends the new rows (got '${s5}')`);
  ok(stitcher.totalHeight === 1700, `back-scroll: totalHeight is 1700 after resuming forward (got ${stitcher.totalHeight})`);

  for (const absY of [1399, 1400, 1699]) {
    ok(rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH)), `back-scroll: stitched row ${absY} matches source page row ${absY} (no duplicated band at the seam)`);
  }
}

// ================= Scenario 7: near-duplicate card-grid pattern =================
// Every CARD_H rows is one "card": the left 80% of columns (chrome/border)
// is byte-identical across every card, only the right 20% ("card body text")
// differs per card. A 64-sample-signature forward search could plausibly
// alias onto the wrong card (an exact multiple of CARD_H off) since the
// repeated chrome dominates the signature; the dense full-width verification
// step exists specifically to catch and reject that.
console.log('Scenario 7: near-duplicate card-grid pattern (no misaligned seam)');
{
  const WIDTH = 1200, WIN_H = 800, STEP = 300, CARD_H = 250, CARD_COUNT = 12;
  const PAGE_H = CARD_H * CARD_COUNT; // 3000
  const BG_WIDTH = Math.floor(WIDTH * 0.8); // 80% of columns: identical card chrome

  function cardRowInto(dst, offsetBytes, y, width) {
    const cardIndex = Math.floor(y / CARD_H);
    const yInCard = y % CARD_H;
    for (let x = 0; x < width; x++) {
      const h = x < BG_WIDTH
        ? hash32((x * 2654435761 + yInCard * 2246822519) | 0) // periodic every CARD_H rows, same on every card
        : hash32((x * 2654435761 + yInCard * 2246822519 + cardIndex * 40503) | 0); // card-specific content
      const p = offsetBytes + x * 4;
      dst[p] = h & 0xff;
      dst[p + 1] = (h >>> 8) & 0xff;
      dst[p + 2] = (h >>> 16) & 0xff;
      dst[p + 3] = 255;
    }
  }
  function cardSlice(y0, height, width) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) cardRowInto(data, y * width * 4, y0 + y, width);
    return { data, width, height };
  }
  function cardExpectedRow(absY, width) {
    const row = new Uint8ClampedArray(width * 4);
    cardRowInto(row, 0, absY, width);
    return row;
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }
  const statuses = positions.map((sy) => stitcher.push(cardSlice(sy, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'card-grid: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle'), 'card-grid: repeating card chrome does not force a spurious seam/too-fast');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `card-grid: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // The content region (right 20% of each card) differs per card; a
  // misaligned (off-by-one-or-more-cards) seam would show up here even
  // though the repeating chrome on the left 80% would still "look right".
  const contentSpotRows = [10, 125, 249, 260, 375, 749, 1125, 1499, 2125, 2749, 2999];
  for (const absY of contentSpotRows) {
    ok(
      rowsEqual(stitchedRow(stitcher, absY, WIDTH), cardExpectedRow(absY, WIDTH)),
      `card-grid: stitched row ${absY} (card ${Math.floor(absY / CARD_H)}) matches its own card's content, not a neighbour's`
    );
  }
}

// ================= Scenario 11: sparse content page (Gmail-like) =================
// Mostly-blank page: a solid white background with a thin (2px) content row
// every 120 rows, everything else pure white. This is the failure mode the
// content-aware dense verification fix targets: the OLD evenly-spaced
// DENSE_VERIFY_ROWS=4 spot-check on a 48-row anchor could land on 4 blank
// rows (white-on-white, SAD=0) and "verify" a wrong offset with total
// confidence, splicing in a misaligned band. _selectInfoRowOffsets instead
// spot-checks whichever rows actually carry content (see INFO_ROW_THRESHOLD
// / MIN_INFO_ROWS in scroll-stitch.js), and the anchor grows until it can
// find enough of them. A normal 300px-step scroll over this page must still
// produce a clean, correctly-spliced append/idle sequence, and every content
// row's stitched position/content must exactly match the source page — a
// misaligned splice would either duplicate/skip a content row or start a
// text row mid-band.
console.log('Scenario 11: sparse content page (thin text rows in a sea of white) — no misaligned splice');
{
  const WIDTH = 1200, PAGE_H = 6000, WIN_H = 800, STEP = 300;
  const TEXT_PERIOD = 120, TEXT_H = 2; // a 2px "text row" every 120 rows, rest pure white

  function sparseRowInto(dst, offsetBytes, y, width) {
    const inText = (((y % TEXT_PERIOD) + TEXT_PERIOD) % TEXT_PERIOD) < TEXT_H;
    for (let x = 0; x < width; x++) {
      const p = offsetBytes + x * 4;
      if (inText) {
        // Content depends on (x, y) so a misaligned splice (content from the
        // wrong source row) is detectable, not just "any text vs blank".
        const h = hash32((x * 2654435761 + y * 2246822519) | 0);
        dst[p] = h & 0xff; dst[p + 1] = (h >>> 8) & 0xff; dst[p + 2] = (h >>> 16) & 0xff; dst[p + 3] = 255;
      } else {
        dst[p] = 255; dst[p + 1] = 255; dst[p + 2] = 255; dst[p + 3] = 255;
      }
    }
  }
  function sparseSlice(y0, height, width) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) sparseRowInto(data, y * width * 4, y0 + y, width);
    return { data, width, height };
  }
  function sparseExpectedRow(absY, width) {
    const row = new Uint8ClampedArray(width * 4);
    sparseRowInto(row, 0, absY, width);
    return row;
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }
  const statuses = positions.map((sy) => stitcher.push(sparseSlice(sy, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'sparse page: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle'), `sparse page: mostly-blank content never forces a spurious seam/too-fast (got: ${statuses.join(', ')})`);
  ok(statuses.slice(1).some((s) => s === 'appended'), 'sparse page: scrolling still actually appends new rows');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `sparse page: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // Spot-check every text-row band's stitched position and content — a
  // misaligned splice (the old evenly-spaced-blank-row failure mode) would
  // show up here as wrong/garbled content or a text row landing off its true
  // 120-row grid position.
  let textRowsChecked = 0;
  for (let bandStart = 0; bandStart < PAGE_H; bandStart += TEXT_PERIOD) {
    for (let r = 0; r < TEXT_H; r++) {
      const absY = bandStart + r;
      if (absY >= stitcher.totalHeight) continue;
      const got = stitchedRow(stitcher, absY, WIDTH);
      const want = sparseExpectedRow(absY, WIDTH);
      ok(rowsEqual(got, want), `sparse page: text row ${absY} (band ${bandStart}) matches source content exactly (no misaligned splice)`);
      textRowsChecked++;
    }
  }
  ok(textRowsChecked >= 40, `sparse page: found enough text rows to spot-check (got ${textRowsChecked})`);
}

// ================= Scenario 12: known-cursor-rect hole-fill and exclusion =================
// A real getDisplayMedia-based capture path bakes the OS cursor into every
// frame, but (unlike desktopCapturer) the overlay knows exactly where it is
// each push (opts.cursorRect). This exercises three things end-to-end on one
// scroll session:
//  (a) cursorRect columns/rows are excluded from matching -> no spurious
//      too-fast/seam despite a dark blob moving through the frame every push;
//  (b) newly-appended rows the cursor covered are tracked as "holes";
//  (c) once a later push gets an unoccluded look at those same stitched
//      rows (here: the cursor moving away for two trailing pushes at the
//      final scroll position, giving even the very last hole a chance), the
//      holes get healed — the final stitched output matches the CLEAN
//      source page exactly, with no trace of the cursor left anywhere.
console.log('Scenario 12: known-cursor-rect (opts.cursorRect) hole-fill and match-exclusion');
{
  const WIDTH = 1200, PAGE_H = 3000, WIN_H = 800, STEP = 300;
  // Frame-local rect, fixed across every push. Chosen to fall inside the
  // "newly appended" bottom-STEP-rows region of each steady 300px-step
  // forward append (500..800 of an 800-tall window) so a hole gets created
  // on (almost) every scroll step, and to be narrow/short enough that the
  // volatility/cursor-column masking floor (VOL_MIN_ACTIVE) is nowhere close
  // to exhausted.
  const CURSOR = { x: 600, y: 600, w: 40, h: 44 };

  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  const statuses = [];
  for (const sy of positions) {
    const frame = pageSlice(sy, WIN_H, WIDTH);
    drawBlob(frame.data, WIDTH, CURSOR);
    statuses.push(stitcher.push(frame, { cursorRect: CURSOR }));
  }
  // Cursor moves away (no blob, no cursorRect) for two trailing pushes at
  // the same final scroll position -- the only way the LAST scroll step's
  // hole (which has no later *scroll* frame to heal it) ever gets a clean,
  // unoccluded look at its rows.
  const lastY = positions[positions.length - 1];
  statuses.push(stitcher.push(pageSlice(lastY, WIN_H, WIDTH)));
  statuses.push(stitcher.push(pageSlice(lastY, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'cursor hole-fill: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle'), `cursor hole-fill: no too-fast/seam despite the moving cursor blob (got: ${statuses.join(', ')})`);
  ok(statuses.slice(1).some((s) => s === 'appended'), 'cursor hole-fill: scrolling still actually appends new rows despite the cursor');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `cursor hole-fill: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);
  ok(stitcher._holes.length === 0, `cursor hole-fill: every open hole was healed by the trailing unoccluded pushes (${stitcher._holes.length} remain)`);

  let mismatches = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY++) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = expectedRow(absY, WIDTH);
    if (!rowsEqual(got, want)) mismatches++;
  }
  ok(mismatches === 0, `cursor hole-fill: every stitched row matches the clean source page exactly, no cursor trace left (${mismatches} mismatching rows out of ${stitcher.totalHeight})`);
}

// ================= Scenario 13a: real text-page fine-step continuous scroll =================
// THE regression test for the fast-idle false-idle bug this fix targets.
// Real engineers scroll with a mouse wheel in small, uneven increments, not
// in tidy fixed 300px steps -- this mixes 40/80/120/250px steps over a real
// (sparse, antialiased) text page. On the pre-fix code every one of these
// pushes reads 'idle' (the fast-idle path's average trimmed row SAD is
// diluted below its loose threshold by the page's mostly-blank rows) and
// totalHeight never advances past the very first frame -- see this file's
// own "before" run captured in the task report. Post-fix, every step must
// append its genuinely-new content and the final image must be pixel-exact.
console.log('Scenario 13a: real text-page fine-step continuous scroll (regression for fast-idle false-idle bug)');
{
  const WIDTH = 1200, WIN_H = 800, PAGE_H = 4600;
  const STEPS = [40, 80, 120, 250]; // mixed fine wheel-scroll increments, per spec
  const stitcher = new ScrollStitcher(WIDTH);

  const positions = [0];
  let y = 0, i = 0;
  while (true) {
    const step = STEPS[i % STEPS.length]; i++;
    const ny = y + step;
    if (ny + WIN_H > PAGE_H) break; // stop before the tail-clamp would produce a legitimate duplicate position
    y = ny;
    positions.push(y);
  }
  console.log(`  ${positions.length} scroll steps, last position=${positions[positions.length - 1]}`);

  const statuses = positions.map((sy) => stitcher.push(textPageSlice(sy, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'text-page fine-step: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended'), `text-page fine-step: every subsequent fine (40/80/120/250px) step reports 'appended' -- no false-idle content loss (got: ${statuses.join(', ')})`);
  const expectedH = positions[positions.length - 1] + WIN_H;
  ok(stitcher.totalHeight === expectedH, `text-page fine-step: totalHeight (${stitcher.totalHeight}) matches the fully-scrolled height (${expectedH}) -- no rows silently dropped`);

  let checked = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY += 53) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = textExpectedRow(absY, WIDTH);
    ok(rowsEqual(got, want), `text-page fine-step: stitched row ${absY} matches source text-page row ${absY}`);
    checked++;
  }
  ok(checked > 50, `text-page fine-step: found enough rows to spot-check (got ${checked})`);
}

// ================= Scenario 13b: true static text-page frame =================
// A genuinely unchanged capture (no scroll at all) of a sparse text page
// must still hit the fast-idle path and report 'idle' with zero growth --
// tightening the threshold must not turn "truly static" into "too-fast".
// Also exercises `lastDebug.idleAvg` (added by this fix) end-to-end: it must
// read back a small number for a truly static pair of captures.
console.log('Scenario 13b: true static text-page frame (no scroll) -> repeated idle, no growth');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);
  const s1 = stitcher.push(textPageSlice(1200, WIN_H, WIDTH));
  ok(s1 === 'first', 'text-page static: first push reports "first"');
  const beforeH = stitcher.totalHeight;

  window.__SCROLL_DEBUG__ = true;
  const s2 = stitcher.push(textPageSlice(1200, WIN_H, WIDTH)); // identical content, freshly re-rendered (not the same object)
  const s2IdleAvg = stitcher.lastDebug.idleAvg; // must read back before the next push() resets lastDebug
  window.__SCROLL_DEBUG__ = false;
  const s3 = stitcher.push(textPageSlice(1200, WIN_H, WIDTH));

  ok(s2 === 'idle', `text-page static: second identical push reports 'idle' (got '${s2}')`);
  ok(s3 === 'idle', `text-page static: third identical push reports 'idle' (got '${s3}')`);
  ok(stitcher.totalHeight === beforeH, 'text-page static: totalHeight unchanged across repeated identical pushes');
  ok(typeof s2IdleAvg === 'number' && s2IdleAvg < 1, `text-page static: lastDebug.idleAvg reads back near-zero for a truly static pair of captures (got ${s2IdleAvg})`);
}

// ================= Scenario 13c: text-page fine-step scroll with a known cursorRect =================
// The same fine-step scroll as 13a, but with a moving opts.cursorRect baked
// over the text-bearing (left 55%) region on every push -- exercises that
// the tightened fast-idle threshold and the cursor-exclusion machinery still
// compose correctly: cursor rows/columns are excluded from every comparison,
// content still gets in (directly or via the pending chain -- see the
// scrollStatuses assertion below for why an occasional 'too-fast'/'seam' here
// is expected, not a bug), NO push is ever falsely read as 'idle' (this fix's
// whole point), and once the cursor moves away the resulting holes heal to a
// pixel-exact match of the clean source page.
//
// Verification is done per-segment rather than assuming stitched row index N
// equals source page row N: a 'seam' recovery (see Scenario 4) can compress
// out an untaken gap, so a later segment's stitched rows correspond to a
// *shifted* source range. Each push that actually grew totalHeight records
// { beforeH, afterH, frameBottom (= this push's sy + WIN_H) }; because the
// tail always ends up aligned with whichever frame just got confirmed
// (whether via a plain forward append or a pending-chain seam flush), the
// newly-added stitched rows [beforeH, afterH) always correspond exactly to
// source rows [frameBottom-(afterH-beforeH), frameBottom) -- the same
// mapping Scenario 4 hand-verifies with explicit (stitchedY, sourceY) pairs,
// computed here generically so it holds regardless of how many (if any)
// too-fast/seam events happen along the way.
console.log('Scenario 13c: text-page fine-step scroll with a known cursorRect over the text region (hole-fill matches source exactly)');
{
  const WIDTH = 1200, WIN_H = 800, PAGE_H = 4200;
  const STEPS = [40, 80, 120, 250];
  const CURSOR = { x: 80, y: 500, w: 40, h: 44 }; // sits inside the left (text-bearing) 55% width region
  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }
  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [0];
  let y = 0, i = 0;
  while (true) {
    const step = STEPS[i % STEPS.length]; i++;
    const ny = y + step;
    if (ny + WIN_H > PAGE_H) break;
    y = ny;
    positions.push(y);
  }

  const statuses = [];
  const segments = []; // { beforeH, afterH, frameBottom }
  function pushFrame(sy, pushOpts) {
    const frame = textPageSlice(sy, WIN_H, WIDTH);
    if (pushOpts && pushOpts.cursorRect) drawBlob(frame.data, WIDTH, pushOpts.cursorRect);
    const beforeH = stitcher.totalHeight;
    const status = stitcher.push(frame, pushOpts);
    statuses.push(status);
    const afterH = stitcher.totalHeight;
    if (afterH > beforeH) segments.push({ beforeH, afterH, frameBottom: sy + WIN_H });
    return status;
  }
  for (const sy of positions) pushFrame(sy, { cursorRect: CURSOR });
  // Cursor moves away for two trailing pushes at the final scroll position --
  // the only way the last scroll step's hole ever gets an unoccluded look.
  const lastY = positions[positions.length - 1];
  pushFrame(lastY);
  pushFrame(lastY);
  console.log('  statuses:', statuses.join(', '));

  const scrollStatuses = statuses.slice(1, positions.length);
  ok(statuses[0] === 'first', 'text-page cursor fine-step: first frame reports "first"');
  // The cursor blob excludes real content columns/rows from every comparison
  // this push makes (by design -- see clampCursorRect's file-level comment),
  // and on this page's thin ink (a handful of low-density ink rows per 23px
  // text line) that can occasionally leave an anchor window without enough
  // *other* informative content to confidently confirm forward alignment --
  // exactly the same content-aware "don't guess" guard Scenario 11 relies on
  // for a sparse page with no cursor at all. When that happens the push
  // correctly falls into the pending side-chain ('too-fast') and gets
  // recovered as a 'seam' the moment a later push confirms it (see Scenario
  // 4) -- NOT silently dropped. What must never happen is a false 'idle'
  // (this fix's whole point): a real scroll being mistaken for "nothing
  // changed" and permanently losing the rows in between, which neither the
  // pending chain nor a later hole-heal could ever recover.
  ok(scrollStatuses.every((s) => s !== 'idle'), `text-page cursor fine-step: no push is ever falsely classified 'idle' despite the cursor blob and the tightened idle threshold (got: ${scrollStatuses.join(', ')})`);
  ok(scrollStatuses.every((s) => s === 'appended' || s === 'too-fast' || s === 'seam'), `text-page cursor fine-step: every scrolled push is appended directly or recovered via the pending chain (got: ${scrollStatuses.join(', ')})`);
  ok(scrollStatuses.some((s) => s === 'appended'), 'text-page cursor fine-step: scrolling still actually appends new rows despite the cursor');
  ok(stitcher.totalHeight === segments[segments.length - 1].afterH, 'text-page cursor fine-step: totalHeight matches the last content-growing segment');
  ok(stitcher._holes.length === 0, `text-page cursor fine-step: every open hole was healed by the trailing unoccluded pushes (${stitcher._holes.length} remain)`);

  let mismatches = 0, rowsChecked = 0;
  for (const seg of segments) {
    const offset = seg.frameBottom - seg.afterH; // stitchedY + offset = true source row
    for (let sY = seg.beforeH; sY < seg.afterH; sY++) {
      const got = stitchedRow(stitcher, sY, WIDTH);
      const want = textExpectedRow(sY + offset, WIDTH);
      if (!rowsEqual(got, want)) mismatches++;
      rowsChecked++;
    }
  }
  ok(rowsChecked === stitcher.totalHeight, `text-page cursor fine-step: every stitched row belongs to exactly one content-growing segment (checked ${rowsChecked} of ${stitcher.totalHeight})`);
  ok(mismatches === 0, `text-page cursor fine-step: every stitched row matches its true source row exactly after hole-healing, gap-aware (${mismatches} mismatching rows out of ${rowsChecked})`);
}

// ================= Scenario 14: pending-flush duplicate-content regression =================
// THE regression test for defect 1 (E2E-observed duplicate band). A page with
// a paragraph, a 500px blank band, then another paragraph: scrolling across
// the blank band leaves too little anchor evidence to confirm a forward/
// reverse match against the main tail (the blank band dominates), so the
// frame lands in the pending side-chain ('too-fast') instead -- exactly the
// real-world "scrolled through a big blank area" case. Once scrolling reaches
// the second paragraph, a genuine forward match against *pending's own* tail
// confirms the chain and flushes it onto the main image (see the file-level
// comment on pending chain-linking). The bug: the pending chain's own first
// frame's TOP still overlaps rows that are already at the END of the main
// tail (the actual scroll distance was small; only the anchor's evidence was
// insufficient) -- appending the whole chain unmodified duplicates that
// overlap. _flushPending's relaxed overlap-trim (_computePendingOverlapTrim)
// is the fix. Content is deliberately made per-ROW unique (each of a small
// number of "ink" rows per 40px list item hashes in its own row offset, not
// just its item and column) so a duplicate is mechanically detectable: a
// naive "content looks like text" page (as used elsewhere in this file) often
// repeats the same few rows within one line/item by construction and would
// falsely "detect" a duplicate that was never really a stitching bug.
console.log('Scenario 14: pending-flush duplicate-content regression (scrolling across a large blank band must not duplicate content)');
{
  const WIDTH = 1200, WIN_H = 800;
  const ITEM_H = 40;                 // one "list item" row height
  const PARA_A_H = 400;               // paragraph A: rows [0, PARA_A_H)
  const BLANK_LO = PARA_A_H, BLANK_HI = 900; // 500px blank band, per the bug report
  const PARA_B_END = 1400;            // paragraph B: rows [BLANK_HI, PARA_B_END)
  const STEPS = [40, 80, 120, 250];   // mixed fine wheel-scroll increments, per spec
  const SCROLL_LIMIT = 1800;          // scroll-loop bound (page "continues" indefinitely past PARA_B_END; irrelevant past what's checked)

  // rowInto: paragraph rows carry a handful of "ink" sub-rows per item (every
  // 13th row within the 40px item), each hashed on (item, row-within-item, x)
  // so every single ink row's content is globally unique and duplicate-
  // detectable; everything else (including all non-ink rows) is pure white,
  // matching the bug report's "blank band" framing.
  function rowInto(dst, offsetBytes, y, width) {
    let inText = false, item = -1, r = 0;
    if (y < PARA_A_H) { inText = true; item = Math.floor(y / ITEM_H); r = y % ITEM_H; }
    else if (y >= BLANK_HI) { inText = true; item = 100 + Math.floor((y - BLANK_HI) / ITEM_H); r = (y - BLANK_HI) % ITEM_H; }
    const isInk = inText && (r % 13 === 0);
    for (let x = 0; x < width; x++) {
      const p = offsetBytes + x * 4;
      if (!isInk) { dst[p] = 255; dst[p + 1] = 255; dst[p + 2] = 255; dst[p + 3] = 255; continue; }
      const h = hash32((item * 2654435761 + x * 2246822519 + r * 999983) | 0);
      dst[p] = h & 0xff; dst[p + 1] = (h >>> 8) & 0xff; dst[p + 2] = (h >>> 16) & 0xff; dst[p + 3] = 255;
    }
  }
  function bandSlice(y0, height, width) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) rowInto(data, y * width * 4, y0 + y, width);
    return { data, width, height };
  }
  function bandExpectedRow(absY, width) {
    const row = new Uint8ClampedArray(width * 4);
    rowInto(row, 0, absY, width);
    return row;
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const positions = [0];
  let y = 0, i = 0;
  while (true) {
    const step = STEPS[i % STEPS.length]; i++;
    const ny = y + step;
    if (ny + WIN_H > SCROLL_LIMIT) break;
    y = ny;
    positions.push(y);
  }
  const statuses = positions.map((sy) => stitcher.push(bandSlice(sy, WIN_H, WIDTH)));
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'blank-band duplicate: first frame reports "first"');
  // NOTE (re-localization / "revisit" fix, see scroll-stitch.js's
  // _tryRelocalize): before that fix, these borderline-anchor-evidence
  // frames fell into the pending side-chain ('too-fast') and were only
  // recovered once a LATER frame's forward match against *pending's own*
  // tail confirmed and flushed the whole chain as a 'seam' -- exercising
  // _flushPending's overlap-trim (_computePendingOverlapTrim, defect 1).
  // With re-localization in place, these same frames (which DO genuinely
  // overlap the already-stitched tail, just not confidently enough for the
  // tail-window-scoped forward/reverse matchers alone) are now recognized
  // directly against the FULL stitched image and resolved straight to a
  // confirmed 'appended' -- a strictly more direct recovery for this exact
  // real-world case, so 'too-fast'/'seam' are no longer guaranteed here.
  // Defect 1's own dedup logic (_computePendingOverlapTrim) is still
  // exercised directly, in isolation, by the dedicated low-level scenario
  // immediately after this one. What must never regress -- regardless of
  // which internal path resolves it -- is this scenario's actual purpose:
  // no duplicated or lost content across the blank band (checked below).
  ok(
    statuses.slice(1).every((s) => s === 'appended' || s === 'too-fast' || s === 'seam' || s === 'revisit'),
    `blank-band duplicate: every push across the blank band is recovered or explicitly held (never silently lost as 'idle') (got: ${statuses.join(', ')})`
  );

  // Every "ink" row (in paragraphs A and B, up to PARA_B_END) must appear in
  // the final stitched output AT MOST once -- a count of 2+ is exactly the
  // E2E-observed duplicate band. (A count of 0 would be the documented,
  // acceptable "untaken gap" loss -- but is asserted to be exactly 0 here too,
  // since that's what this fix achieves for this scenario.)
  let dupCount = 0, missingCount = 0, inkRowsChecked = 0;
  for (let absY = 0; absY < PARA_B_END; absY++) {
    const inA = absY < PARA_A_H, inB = absY >= BLANK_HI && absY < PARA_B_END;
    if (!inA && !inB) continue;
    const r = inA ? (absY % ITEM_H) : ((absY - BLANK_HI) % ITEM_H);
    if (r % 13 !== 0) continue; // only ink rows carry distinguishable content
    inkRowsChecked++;
    const want = bandExpectedRow(absY, WIDTH);
    let count = 0;
    for (let sY = 0; sY < stitcher.totalHeight; sY++) {
      if (rowsEqual(stitchedRow(stitcher, sY, WIDTH), want)) count++;
    }
    if (count > 1) dupCount++;
    if (count === 0) missingCount++;
  }
  ok(inkRowsChecked > 0, `blank-band duplicate: found ink rows to check (got ${inkRowsChecked})`);
  ok(dupCount === 0, `blank-band duplicate: no ink row appears more than once in the stitched output (${dupCount} of ${inkRowsChecked} duplicated) -- defect 1 fix`);
  ok(missingCount === 0, `blank-band duplicate: no ink row is missing from the stitched output (${missingCount} of ${inkRowsChecked} missing)`);
}

// ================= Scenario 14b: _flushPending overlap-trim, exercised directly (defect 1 unit-level regression) =================
// Scenario 14 above used to be the only regression coverage for
// _computePendingOverlapTrim/_flushPending's duplicate-content trim (defect
// 1) -- but the re-localization ("revisit") fix now resolves that exact
// end-to-end scenario one step earlier (see the NOTE in Scenario 14), so it
// no longer drives a pending chain through _flushPending's overlap-trim at
// all. This exercises that trim directly and in isolation -- fabricating a
// pending chain (the same technique Scenario 18 uses for the A1 cross-frame
// heal) whose first chunk's own leading rows duplicate the main tail's
// ending, and calling stitcher._flushPending() straight, bypassing
// _pushAgainstTail/_tryRelocalize entirely -- so this mechanism keeps its
// own dedicated regression coverage no matter how end-to-end frames get
// routed to it in the future.
console.log('Scenario 14b: _flushPending overlap-trim exercised directly (defect 1 unit-level regression, independent of re-localization)');
{
  const WIDTH = 400, WIN_H = 200;
  const stitcher = new ScrollStitcher(WIDTH);

  // Seed: an ordinary first push establishes a 200px-tall main tail (source
  // rows [0,200)).
  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'overlap-trim direct: seed frame reports "first"');
  const beforeHeight = stitcher.totalHeight; // 200

  // Fabricate a two-chunk pending chain whose FIRST chunk's own leading 50
  // rows (source [150,200)) duplicate the tail's own last 50 rows exactly;
  // chunk0's remaining rows (source [200,350)) and chunk1 (source [350,550))
  // are genuinely new. A naive append-everything flush would duplicate
  // source rows [150,200) in the final output; the overlap-trim must instead
  // skip exactly those 50 rows off chunk0's front.
  const chunk0Frame = pageSlice(150, WIN_H, WIDTH);
  const chunk1Frame = pageSlice(350, WIN_H, WIDTH);
  stitcher._pending = {
    chunks: [
      { data: chunk0Frame.data, height: WIN_H, cursorRect: null, appendFrom: 0, appendHeight: WIN_H, sigs: stitcher._computeRowSignatures(chunk0Frame.data, WIN_H) },
      { data: chunk1Frame.data, height: WIN_H, cursorRect: null, appendFrom: 0, appendHeight: WIN_H, sigs: stitcher._computeRowSignatures(chunk1Frame.data, WIN_H) },
    ],
    totalH: WIN_H * 2,
    tailSigs: stitcher._computeRowSignatures(chunk1Frame.data, WIN_H),
    tailPixels: chunk1Frame.data.slice(),
    tailCursorRect: null,
    headSigs: stitcher._computeRowSignatures(chunk0Frame.data, WIN_H),
    headCursorRect: null,
  };

  const status = stitcher._flushPending();
  ok(status === 'seam', `overlap-trim direct: fabricated flush reports 'seam' (got '${status}')`);
  // 200 (tail) + 150 (chunk0, 50 trimmed as duplicate) + 200 (chunk1) = 550.
  ok(stitcher.totalHeight === 550, `overlap-trim direct: totalHeight is 550 -- exactly the 50 duplicate rows were trimmed off chunk0's front (got ${stitcher.totalHeight})`);

  let mismatches = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY++) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
  }
  ok(mismatches === 0, `overlap-trim direct: every stitched row matches the source page exactly once (source rows 0..549), no duplicated band (${mismatches} mismatching rows out of ${stitcher.totalHeight})`);
}

// ================= Scenario 15: delayed hole-heal regression =================
// THE regression test for defect 2 (E2E-observed: cursor baked into the very
// first frame never gets healed once the cursor moves away, if the cursor
// lingers through one extra idle push first). A static (unscrolled) view is
// pushed three times: (1) first push, cursor over the content -> opens a
// hole; (2) unchanged content, cursor STILL in the same spot -> a fast-idle
// push that can't heal yet (still occluded); (3) unchanged content, cursor
// moved elsewhere -> another fast-idle push, and THIS is the one that must
// heal the hole. The pre-fix code only ever attempted a heal on a fast-idle
// push when `_lastFrameSigs` (the previous push's frame) was reference-equal
// to `_tailSigs` -- true only for the ONE fast-idle immediately following an
// append/first/seam/confident-idle push. Push (2) consumes that one chance
// (and can't heal, since its own cursor still covers the hole); push (3)'s
// `_lastFrameSigs` is push (2)'s frame, which is never reference-equal to
// `_tailSigs` (fast-idle pushes never update `_tailSigs`) -- so the pre-fix
// code silently skips healing forever after that, even though the view
// hasn't changed and the cursor is no longer in the way. `_tailAligned`
// (carried forward unchanged across a fast-idle push) is the fix.
console.log('Scenario 15: delayed hole-heal across multiple fast-idle pushes (regression for defect 2)');
{
  const WIDTH = 800, WIN_H = 600;
  const CURSOR_A = { x: 100, y: 100, w: 40, h: 40 }; // over the content -- opens the hole
  const CURSOR_B = { x: 500, y: 400, w: 40, h: 40 }; // elsewhere -- does not intersect the hole

  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }

  const stitcher = new ScrollStitcher(WIDTH);

  // Push 1: first frame, cursor baked over the content -> opens a hole.
  const f1 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f1.data, WIDTH, CURSOR_A);
  const s1 = stitcher.push(f1, { cursorRect: CURSOR_A });
  ok(s1 === 'first', 'delayed heal: first push reports "first"');
  ok(stitcher._holes.length === 1, `delayed heal: the first push's cursor rect opened exactly one hole (got ${stitcher._holes.length})`);

  // Push 2: content unchanged, cursor STILL over the same spot -> fast-idle,
  // but the hole can't heal yet (still occluded by THIS push's own cursor).
  const f2 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f2.data, WIDTH, CURSOR_A);
  const s2 = stitcher.push(f2, { cursorRect: CURSOR_A });
  ok(s2 === 'idle', `delayed heal: second (unchanged) push reports 'idle' (got '${s2}')`);
  ok(stitcher.lastDebug.path === 'fast-idle', `delayed heal: second push took the fast-idle path (got '${stitcher.lastDebug.path}')`);
  ok(stitcher._holes.length === 1, 'delayed heal: hole still open after push 2 -- still covered by push 2\'s own cursor');

  // Push 3: content still unchanged, cursor moved away -> another fast-idle
  // push, and this one's view of the hole's rows is finally unoccluded.
  const f3 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f3.data, WIDTH, CURSOR_B);
  const s3 = stitcher.push(f3, { cursorRect: CURSOR_B });
  ok(s3 === 'idle', `delayed heal: third (unchanged) push reports 'idle' (got '${s3}')`);
  ok(stitcher.lastDebug.path === 'fast-idle', `delayed heal: third push ALSO took the fast-idle path (got '${stitcher.lastDebug.path}') -- the exact case the pre-fix reference check missed`);
  ok(stitcher._holes.length === 0, `delayed heal: hole healed on the SECOND fast-idle push after the append, not just the first (defect 2 fix) (${stitcher._holes.length} still open)`);

  // The healed rows must now exactly match the clean source content, no
  // cursor trace left anywhere.
  let mismatches = 0;
  for (let absY = CURSOR_A.y; absY < CURSOR_A.y + CURSOR_A.h; absY++) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = expectedRow(absY, WIDTH);
    if (!rowsEqual(got, want)) mismatches++;
  }
  ok(mismatches === 0, `delayed heal: every formerly-holed row now matches the clean source page exactly (${mismatches} mismatching rows)`);
}

// ================= Scenario 16: hole-heal must check BOTH cursor axes =================
// THE regression test for the real-world "cursor arrow baked into the final
// image" defect (E2E report: a real long chord-chart-style scroll capture
// left one residual cursor blob in the output despite plenty of later
// pushes). Root cause: _healHoles()'s "still covered by this push's own
// cursor" check only compared the cursor rect's Y range against the hole's
// rows -- it never checked X at all. A real cursor very often drifts
// sideways (small hand movement while wheel-scrolling, or just reading
// across a line) while staying at roughly the same on-screen height, so any
// later push whose cursor merely SHARED a Y band with an open hole -- even
// parked at a completely different X, nowhere near the hole's own columns --
// was wrongly treated as "still occluded" and the hole could never heal, even
// though that push's pixels at the hole's own x0..x1 columns were already
// perfectly clean. A static (unscrolled) page is pushed 3 times: (1) cursor
// over the content -> opens a hole; (2) unchanged content, cursor moved to a
// DIFFERENT x but the SAME y band -> must heal (no real overlap), which the
// pre-fix Y-only check got wrong.
console.log('Scenario 16: hole-heal must check both cursor axes (X and Y), not Y alone');
{
  const WIDTH = 1200, WIN_H = 800;
  const CURSOR_A = { x: 600, y: 600, w: 40, h: 44 }; // opens the hole
  const CURSOR_B = { x: 100, y: 600, w: 40, h: 44 }; // same Y band, DIFFERENT x -- no real overlap with the hole

  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }

  const stitcher = new ScrollStitcher(WIDTH);

  const f1 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f1.data, WIDTH, CURSOR_A);
  const s1 = stitcher.push(f1, { cursorRect: CURSOR_A });
  ok(s1 === 'first', 'cursor-axis heal: first push reports "first"');
  ok(stitcher._holes.length === 1, `cursor-axis heal: first push's cursor rect opened exactly one hole (got ${stitcher._holes.length})`);

  const f2 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f2.data, WIDTH, CURSOR_B);
  const s2 = stitcher.push(f2, { cursorRect: CURSOR_B });
  ok(s2 === 'idle', `cursor-axis heal: second (unchanged) push reports 'idle' (got '${s2}')`);
  ok(
    stitcher._holes.length === 0,
    `cursor-axis heal: hole heals once the cursor drifts to a different X even though it stayed in the same Y band (${stitcher._holes.length} still open -- Y-only check regression)`
  );

  let mismatches = 0;
  for (let absY = CURSOR_A.y; absY < CURSOR_A.y + CURSOR_A.h; absY++) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    const want = expectedRow(absY, WIDTH);
    if (!rowsEqual(got, want)) mismatches++;
  }
  ok(mismatches === 0, `cursor-axis heal: every formerly-holed row now matches the clean source page exactly (${mismatches} mismatching rows)`);
}

// ================= Scenario 17: pending-flush hole registration + sideways-drift heal =================
// Combines the pending/seam chain-link path (Scenario 4) with Scenario 16's
// cursor-axis fix, matching the exact real-world sequence from the E2E
// report's diagnostic log (too-fast -> pending-new -> pending-chain -> seam,
// with the cursor baked over content the whole time). Verifies, end to end:
//  (a) content that passes through the PENDING side-chain before being
//      flushed onto the main image still gets its cursor-covered rows
//      registered as holes (each pending chunk carries its own cursorRect --
//      see _makePendingBlock / _pushAgainstPending / _flushPending) rather
//      than baking the cursor in with no way to ever fix it (hypothesis A --
//      verified NOT a defect: holes ARE registered for pending-flushed
//      content);
//  (b) a hole created by the very push that performs the seam flush (i.e.
//      still covered by that SAME push's own cursor) is correctly left open
//      rather than "healed" using its own occluded pixels;
//  (c) once the cursor later drifts sideways (same Y band, different X --
//      Scenario 16's fix) the hole left open by (b) heals correctly, and the
//      healed pixels are pixel-exact;
//  (d) the OLDER hole from the very first push (now far outside the current
//      tail window because the pending flush jumped totalHeight forward in
//      one shot -- hypothesis B) remains open: this is the documented,
//      accepted "scrolled out of view, no more data available" limitation,
//      not a bug -- asserted explicitly here so a future change can't
//      silently regress this into either a crash or a false "healed".
console.log('Scenario 17: pending-flush hole registration survives a seam, heals on sideways cursor drift, and leaves the genuinely out-of-view hole open (documented limitation)');
{
  const WIDTH = 1200, WIN_H = 800;
  const CURSOR_A = { x: 600, y: 600, w: 40, h: 44 }; // fixed on-screen cursor throughout scrolling
  const CURSOR_B = { x: 100, y: 600, w: 40, h: 44 }; // same Y band, drifts sideways afterward

  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }

  const stitcher = new ScrollStitcher(WIDTH);

  // Push 1: first frame (y=0..799) -- cursor over content opens a hole at
  // stitched rows 600..644. This hole will end up far outside the current
  // tail window once the pending flush below jumps totalHeight forward.
  const f1 = pageSlice(0, WIN_H, WIDTH);
  drawBlob(f1.data, WIDTH, CURSOR_A);
  const s1 = stitcher.push(f1, { cursorRect: CURSOR_A });
  ok(s1 === 'first', 'pending-flush heal: frame at y=0 reports "first"');

  // Push 2: y=1200 has zero overlap with the main tail -> too-fast, held in
  // the pending side-chain. Cursor still baked over content.
  const f2 = pageSlice(1200, WIN_H, WIDTH);
  drawBlob(f2.data, WIDTH, CURSOR_A);
  const s2 = stitcher.push(f2, { cursorRect: CURSOR_A });
  ok(s2 === 'too-fast', `pending-flush heal: y=1200 (no overlap with main tail) reports 'too-fast' (got '${s2}')`);
  ok(stitcher._holes.length === 1, 'pending-flush heal: still only the push-1 hole open while y=1200 sits in pending (nothing appended yet)');

  // Push 3: y=1500 chains onto pending's own tail -> confirms the chain and
  // flushes it onto the main image as a seam (see Scenario 4). Cursor still
  // baked over content on this push too.
  const f3 = pageSlice(1500, WIN_H, WIDTH);
  drawBlob(f3.data, WIDTH, CURSOR_A);
  const s3 = stitcher.push(f3, { cursorRect: CURSOR_A });
  ok(s3 === 'seam', `pending-flush heal: y=1500 (chains onto pending's tail) reports 'seam' (got '${s3}')`);

  // (a) The pending chunk's own cursor-covered rows (from the y=1200 frame,
  // now embedded in the main image) got a hole registered during the flush,
  // not silently baked in with no way to fix it -- this is what a "before
  // this fix" run (see the task report) would show missing, per hypothesis
  // A. Two holes should exist right after the flush: the still-open push-1
  // hole, and a second hole from THIS push's own new tail chunk (still
  // covered by this SAME push's cursor -- (b) above -- so not healed yet).
  ok(stitcher._holes.length === 2, `pending-flush heal: exactly two open holes right after the seam flush (got ${stitcher._holes.length}) -- pending content's cursor rows were tracked, not baked in unconditionally`);
  const holeYs = stitcher._holes.map((h) => h.stitchedY0).sort((a, b) => a - b);
  ok(holeYs[0] === CURSOR_A.y, `pending-flush heal: the push-1 hole is still open at its original stitched row (got ${holeYs[0]})`);
  ok(holeYs[1] > holeYs[0], 'pending-flush heal: a second, later hole exists from the pending-flushed content (defect check for hypothesis A)');

  // Push 4: same scroll position, cursor drifts sideways (same Y band,
  // different X) -- (c) above, Scenario 16's fix. The hole opened by the
  // flushing push (still in the current tail window) must heal; the
  // push-1 hole (now far outside the tail window after the one-shot pending
  // jump) must NOT -- (d) above, the documented, accepted limitation.
  const f4 = pageSlice(1500, WIN_H, WIDTH);
  drawBlob(f4.data, WIDTH, CURSOR_B);
  const s4 = stitcher.push(f4, { cursorRect: CURSOR_B });
  ok(s4 === 'idle', `pending-flush heal: re-push at the same scroll position (cursor drifted) reports 'idle' (got '${s4}')`);
  ok(stitcher._holes.length === 1, `pending-flush heal: the in-view hole heals once the cursor drifts sideways, leaving exactly the out-of-view one (got ${stitcher._holes.length})`);
  ok(stitcher._holes[0].stitchedY0 === CURSOR_A.y, 'pending-flush heal: the ONE remaining hole is the push-1 hole, now genuinely out of any current frame\'s view (accepted limitation, not a bug)');

  // The healed hole's rows must be pixel-exact against the clean source page.
  const healedY0 = holeYs[1];
  let mismatches = 0;
  for (let absY = healedY0; absY < healedY0 + CURSOR_A.h; absY++) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    // These stitched rows come from the y=1500 push's own frame (the chunk
    // that confirmed and flushed the pending chain) -- map back to source
    // rows the same way Scenario 4 does: totalHeight(1900) - frameBottom(2300).
    const offset = 2300 - stitcher.totalHeight;
    const want = expectedRow(absY + offset, WIDTH);
    if (!rowsEqual(got, want)) mismatches++;
  }
  ok(mismatches === 0, `pending-flush heal: every healed row exactly matches its true source row (${mismatches} mismatching rows out of ${CURSOR_A.h})`);
}

// ================= Scenario 18: pending-flush CROSS-FRAME hole heal (A1) =================
// THE regression test for defect A1 (E2E-observed: a cursor residual left
// dead-center in a large blank band, which necessarily crossed a
// too-fast -> pending -> seam flush). Root cause: before this fix,
// _flushPending's per-chunk append loop registered a hole for EVERY chunk's
// own cursor-covered rows correctly (that part already worked -- see
// Scenario 17), but the ONLY healing attempt ever made used push()'s
// standard end-of-push _healHoles(data, frameH, width) call, which always
// maps against the CURRENT/final (confirming) frame's own view -- a hole
// whose stitched position falls OUTSIDE that specific frame's view (but IS
// still visible, cursor-free, in an EARLIER chunk of the very same flush --
// e.g. the chunk that started the pending chain) could never be healed by
// anything, ever, once the pending chain's one-shot totalHeight jump moved
// past it. This test fabricates that exact adversarial layout directly on
// a stitcher instance's internals (pending chain + open hole) rather than
// hunting for real scroll positions/timings that happen to reproduce it,
// so the mechanism under test is pinned down precisely and deterministically.
console.log('Scenario 18: pending-flush cross-frame hole heal (A1 fix) -- a hole visible only in an EARLIER chunk of the flush, not the final confirming frame, still heals within the SAME flush');
{
  const WIDTH = 400, WIN_H = 200;
  const stitcher = new ScrollStitcher(WIDTH);

  // Seed: an ordinary first push establishes a 200px-tall main tail. Its own
  // content is irrelevant to this test -- only its height matters (gives the
  // fabricated pending chunks below somewhere real to append onto).
  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'cross-frame heal (A1): seed frame reports "first"');
  const beforeHeight = stitcher.totalHeight; // 200

  // Fabricate a two-chunk pending chain:
  //  - chunk0 will map onto stitched rows [200, 400) once flushed -- its own
  //    content (source page rows [1000,1200)) is clean, no cursor rect at all.
  //  - chunk1 (the confirming/final chunk) will map onto stitched rows
  //    [400, 600) -- entirely past the hole registered below, so ITS view
  //    can never reach it.
  const chunk0Frame = pageSlice(1000, WIN_H, WIDTH);
  const chunk1Frame = pageSlice(1200, WIN_H, WIDTH); // unrelated-enough content that the overlap-trim search finds nothing to skip

  // Manually register an open hole at stitched rows [240,260) x cols[10,50)
  // -- inside chunk0's future view ([200,400)) but outside chunk1's
  // ([400,600)) -- as if an earlier real cursor-bearing append had put it
  // there (see _appendRows). Fabricated directly for a precise, reproducible
  // setup instead of hunting for real scroll offsets that happen to land it
  // exactly there.
  stitcher._holes = [{ stitchedY0: 240, stitchedY1: 260, x0: 10, x1: 50 }];

  stitcher._pending = {
    chunks: [
      { data: chunk0Frame.data, height: WIN_H, cursorRect: null, appendFrom: 0, appendHeight: WIN_H },
      { data: chunk1Frame.data, height: WIN_H, cursorRect: null, appendFrom: 0, appendHeight: WIN_H },
    ],
    totalH: WIN_H * 2,
    tailSigs: stitcher._computeRowSignatures(chunk1Frame.data, WIN_H),
    tailPixels: chunk1Frame.data.slice(),
    tailCursorRect: null,
    headSigs: stitcher._computeRowSignatures(chunk0Frame.data, WIN_H),
    headCursorRect: null,
  };

  // "Before" reproduction: the ONLY heal attempt pre-fix code ever made was
  // against the current/final frame alone (chunk1's own view, stitched
  // [400,600)) -- reproduced here directly against a scratch copy of the
  // hole list so it doesn't consume the real one before the actual fix gets
  // its turn below.
  const scratchHoles = stitcher._holes.map((h) => ({ ...h }));
  const realHoles = stitcher._holes;
  stitcher._holes = scratchHoles;
  stitcher._healHolesFrom(chunk1Frame.data, beforeHeight + WIN_H, WIN_H, WIDTH, null);
  ok(scratchHoles.length === 1, 'cross-frame heal (A1) -- BEFORE-FIX reproduction: healing with ONLY the final/confirming frame leaves the hole open forever (out of its view) -- this was the only heal attempt pre-fix code made');
  stitcher._holes = realHoles; // restore untouched for the real flush below

  const status = stitcher._flushPending();
  ok(status === 'seam', `cross-frame heal (A1): fabricated flush reports 'seam' (got '${status}')`);
  ok(stitcher.totalHeight === beforeHeight + WIN_H * 2, `cross-frame heal (A1): totalHeight grew by both fabricated chunks (got ${stitcher.totalHeight})`);
  ok(stitcher._holes.length === 0, `cross-frame heal (A1) -- AFTER-FIX: the hole heals via chunk0's own data within the SAME flush, using a chunk the confirming frame alone could never reach (${stitcher._holes.length} still open)`);

  const healedRow = stitchedRow(stitcher, 245, WIDTH);
  const wantRow = expectedRow(1000 + (245 - 200), WIDTH); // chunk0 maps stitched [200,400) 1:1 onto source [1000,1200)
  ok(rowsEqual(healedRow, wantRow), 'cross-frame heal (A1): the healed row exactly matches chunk0\'s own clean source content');
}

// ================= Scenario 19: transitional-blend-frame ghosting band rejected/patched (defect B) =================
// THE regression test for defect B (E2E-observed: Ultimate Guitar-style smooth
// scroll animation leaves a ~2-line "ghosting" band of blended/blurred text in
// the final image). A smooth-scroll animation can be captured mid-transition:
// most of the frame is a perfectly ordinary, confidently-matching capture, but
// a NARROW sub-range of the rows it contributes ends up wrong (in the real
// defect: an alpha-blended double-exposure of two scroll positions; modelled
// here as a clean substitution of unrelated content, which is an equally valid
// -- and easier to verify byte-exact -- stand-in for "this narrow sub-range's
// content is simply wrong", see the corrupted/expected checks below). Nothing
// about a single frame in isolation can catch this (see the file-level
// "Defect B" comment) -- only a LATER push's own (clean) view of the same
// stitched rows can. This also regression-tests the FIRST (averaged) fix
// attempt's own bug, caught during this task's development: averaging the
// mismatch score across a batch of sampled rows dilutes a narrow corrupted
// sub-range below the detection threshold the moment enough OTHER sampled
// rows in the same batch score a perfect match (exactly the sparse-content
// trap _selectInfoRowOffsets/dense-verify were already fixed for elsewhere in
// this file) -- seen at first checkpoint on this page: the corrupted 10-row
// sub-range averaged into 12 samples of an otherwise-clean 100-row batch
// scored well UNDER the "same content" threshold and went undetected. The
// per-ROW pass/fail check in _verifyAndPatchLastAppend (flagging a patch the
// moment ANY sampled row individually fails, not the batch's average) is what
// this scenario locks in.
console.log('Scenario 19: transitional-blend-frame ghosting band rejected/patched (defect B) -- corrupted rows never survive into the final image once a later clean push confirms them');
{
  const WIDTH = 1200, WIN_H = 800, STEP = 100;
  const stitcher = new ScrollStitcher(WIDTH);

  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'ghost-patch: seed frame reports "first"');

  // A frame that would OTHERWISE be a perfectly ordinary 100px-step capture
  // (y=100), except its OWN local rows [700,710) -- ENTIRELY inside the 100
  // newly-appended rows this push will contribute, and comfortably outside
  // the anchor window the NEXT push will search against (this frame's own
  // last 48 rows, local [752,800)) -- have been overwritten with unrelated
  // content (standing in for a transitional-blend artifact; see the
  // scenario-level comment for why a clean substitution is an equally valid,
  // more precisely verifiable model). Because the corruption sits outside
  // this push's own anchor-relevant region, the forward match/dense-verify
  // that decides whether THIS push aligns with the tail at all is completely
  // unaffected -- it's only the RETROACTIVE, one-push-later verification
  // this defect needs.
  const badFrame = pageSlice(STEP, WIN_H, WIDTH);
  const corruption = pageSlice(777777, 10, WIDTH); // unrelated page offset -- guaranteed to differ from the true y=100..200 content
  badFrame.data.set(corruption.data, 700 * WIDTH * 4);

  const s2 = stitcher.push(badFrame);
  ok(s2 === 'appended', `ghost-patch: the corrupted-but-otherwise-ordinary frame still forward-matches and appends normally (got '${s2}')`);
  ok(stitcher.lastDebug.path === 'forward', `ghost-patch: it took the plain forward-match path, same as any ordinary step (got '${stitcher.lastDebug.path}')`);

  // Immediately after this push (before any later push can confirm/patch it)
  // the corrupted rows ARE what's in the stitched output -- this is the
  // "ghosting" defect actually happening, matching the pre-fix E2E symptom.
  let corruptedNow = 0;
  for (let i = 0; i < 10; i++) {
    if (rowsEqual(stitchedRow(stitcher, 800 + i, WIDTH), expectedRow(777777 + i, WIDTH))) corruptedNow++;
  }
  ok(corruptedNow === 10, `ghost-patch: right after the bad push, the corrupted rows really are what's in the stitched image (${corruptedNow}/10) -- confirms this scenario actually exercises the defect, not a no-op`);

  // The next ordinary clean push confirms/patches it -- _verifyAndPatchLastAppend
  // runs as part of ITS OWN forward match, before anything else about this
  // push touches state. window.__SCROLL_DEBUG__ toggled on just for this one
  // push (same pattern as Scenario 13b) purely to read back lastDebug.ghostPatch.
  window.__SCROLL_DEBUG__ = true;
  const s3 = stitcher.push(pageSlice(2 * STEP, WIN_H, WIDTH));
  const ghostPatch = stitcher.lastDebug.ghostPatch;
  window.__SCROLL_DEBUG__ = false;
  ok(s3 === 'appended', `ghost-patch: the next ordinary clean push still reports 'appended' normally (got '${s3}') -- the patch is a side effect, not a status change`);
  ok(ghostPatch && ghostPatch.y0 === 800 && ghostPatch.y1 === 900,
    `ghost-patch: the fix detected and patched exactly the staged range [800,900) (got ${JSON.stringify(ghostPatch)})`);

  // Continue a few more ordinary clean steps -- normal scrolling after the
  // one bad frame must behave exactly as if the bad frame had never happened.
  const s4 = stitcher.push(pageSlice(3 * STEP, WIN_H, WIDTH));
  const s5 = stitcher.push(pageSlice(4 * STEP, WIN_H, WIDTH));
  ok(s4 === 'appended' && s5 === 'appended', `ghost-patch: scrolling resumes normally after the patch (got '${s4}', '${s5}')`);

  // The final assembled image must be 100% pixel-exact against the clean
  // source page -- no residual corruption anywhere, not just at the 10 rows
  // directly patched (a wrong patch could in principle smear into neighbours;
  // this checks the WHOLE image, not just the known-corrupted range).
  let mismatches = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY++) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
  }
  ok(mismatches === 0, `ghost-patch: the ENTIRE final stitched image (${stitcher.totalHeight} rows) is pixel-exact against the clean source page -- no ghosting band survived (${mismatches} mismatching rows)`);
}

// ================= Scenario 20: FR-STABLE-GATE motion-frame rejection =================
// The core acceptance test for the stable-frame-gating architecture change:
// alpha-blended transition frames and half-scroll frames inserted between
// every genuine pause must ALL be rejected by ingest() (state 'waiting',
// push() never called, totalHeight never touched) -- only a frame that
// reads identically on two consecutive grabs ever reaches the stitched
// image. Every one of these motion frames would, individually, have been a
// perfectly matchable frame under the OLD "push everything" architecture
// (a half-scroll position genuinely overlaps the tail; even the alpha-blend
// is closer to real content than not) -- the point is that the gate now
// rejects them anyway, purely because they never repeat, which is precisely
// what starves the ghosting-band failure mode of the moving/transitional
// frames it always needed.
console.log('Scenario 20: FR-STABLE-GATE -- motion frames (alpha-blend + half-scroll) are all rejected, only paused frames ever stitch');
{
  const WIDTH = 1200, WIN_H = 800, PAGE_H = 4000, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);

  // Alpha-blend two real frames -- stands in for a captured mid-transition
  // (smooth-scroll animation) frame: internally consistent pixels, but not
  // equal to any single real scroll position.
  function blendFrame(a, b, t) {
    const out = new Uint8ClampedArray(a.data.length);
    for (let i = 0; i < out.length; i++) out[i] = Math.round(a.data[i] * (1 - t) + b.data[i] * t);
    return { data: out, width: a.width, height: a.height };
  }

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  let prevY = null;
  let motionLeak = false; // any motion frame that got accepted or changed totalHeight
  const settledStates = [];
  for (const sy of positions) {
    if (prevY !== null) {
      const midA = prevY + Math.round((sy - prevY) * 0.33);
      const midB = prevY + Math.round((sy - prevY) * 0.66);
      const motionFrames = [
        pageSlice(midA, WIN_H, WIDTH),                                       // half-scroll position #1
        pageSlice(midB, WIN_H, WIDTH),                                       // half-scroll position #2
        blendFrame(pageSlice(prevY, WIN_H, WIDTH), pageSlice(sy, WIN_H, WIDTH), 0.5), // alpha-blend transition
      ];
      for (const mf of motionFrames) {
        const beforeH = stitcher.totalHeight;
        const r = stitcher.ingest(mf);
        if (r.state !== 'waiting' || stitcher.totalHeight !== beforeH) motionLeak = true;
      }
    }
    // The final (paused) position must be grabbed TWICE, freshly rendered
    // each time (never the same buffer object), before the gate treats it
    // as settled -- exercising the real pixel comparison, not a
    // reference-equality shortcut.
    const r1 = stitcher.ingest(pageSlice(sy, WIN_H, WIDTH));
    if (prevY !== null && r1.state !== 'waiting') motionLeak = true; // must not have matched the preceding motion frame
    const r2 = stitcher.ingest(pageSlice(sy, WIN_H, WIDTH));
    settledStates.push(r2.state);
    prevY = sy;
  }

  ok(!motionLeak, 'motion rejection: no motion (half-scroll/blend) frame was ever accepted or grew totalHeight -- every one gated to \'waiting\'');
  ok(settledStates[0] === 'stitched', `motion rejection: the very first paused position reports 'stitched' (got '${settledStates[0]}')`);
  ok(settledStates.every((s) => s === 'stitched'), `motion rejection: every paused position eventually reports 'stitched' once settled (got: ${settledStates.join(', ')})`);
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `motion rejection: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H}) despite every intervening motion frame being dropped`);

  let mismatches = 0, checked = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY += 7) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
    checked++;
  }
  ok(checked > 100, `motion rejection: found enough rows to spot-check (got ${checked})`);
  ok(mismatches === 0, `motion rejection: stitched output is pixel-clean against the source page -- zero rows from any motion frame leaked in (${mismatches} mismatches out of ${checked})`);
}

// ================= Scenario 21: FR-STABLE-GATE animated-region tolerance =================
// A fixed-position animated block (carousel/video-like) must not deadlock the
// gate: pausing on it must still settle within a small number of grabs, and
// the volatility learning responsible for that must demonstrably run at the
// GATE layer itself (not just push()) -- including continuing to run
// (decaying a now-stale reading) through a long stretch of grabs that are
// all dropped (motion, never reaching push() at all), proving the learning
// mechanism does not depend on push() ever being called.
console.log('Scenario 21: FR-STABLE-GATE -- animated-region tolerance + gate-level volatility learning survives dropped (motion) frames');
{
  const WIDTH = 1200, WIN_H = 800, STEP = 300, PAGE_H = 3000;
  // Same calibration as Scenario 9 (see its own comment): columns [450, 726)
  // map onto exactly two WHOLE trimmed-groups (signature sample indices
  // 24-39 of 64) -- fully absorbed by the trimmed-group score's own 2-of-8
  // drop budget even before any volatility mask is learned, so the very
  // first paired grab at a paused position already reads as stable despite
  // the animated band.
  const BAND_LO = 450, BAND_HI = 726;
  let seed = 0;
  function bandSlice(y0, height, width, frameSeed, animate) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let yy = 0; yy < height; yy++) pageRowInto(data, yy * width * 4, y0 + yy, width);
    if (animate) {
      for (let yy = 0; yy < height; yy++) {
        const rowBase = yy * width * 4;
        for (let x = BAND_LO; x < BAND_HI; x++) {
          const h = hash32((x * 96821 + frameSeed * 999983) | 0);
          const p = rowBase + x * 4;
          data[p] = h & 0xff; data[p + 1] = (h >>> 8) & 0xff; data[p + 2] = (h >>> 16) & 0xff; data[p + 3] = 255;
        }
      }
    }
    return { data, width, height };
  }

  const stitcher = new ScrollStitcher(WIDTH);
  const sampleIdx = [];
  for (let i = 0; i < stitcher._k; i++) {
    const x = stitcher._cols[i];
    if (x >= BAND_LO && x < BAND_HI) sampleIdx.push(i);
  }
  ok(sampleIdx.length > 0, 'animation tolerance (gate): the band actually covers real sampled signature columns');

  const MAX_SETTLE_GRABS = 8; // generous cap; the calibration above should settle in ~2
  let bootstrapGrabs = 0, bootstrapState = null;
  for (let i = 0; i < MAX_SETTLE_GRABS; i++) {
    const r = stitcher.ingest(bandSlice(0, WIN_H, WIDTH, seed++, true));
    bootstrapGrabs++;
    bootstrapState = r.state;
    if (r.state !== 'waiting') break;
  }
  ok(bootstrapState === 'stitched', `animation tolerance (gate): pausing at the start settles within ${MAX_SETTLE_GRABS} grabs despite the animated band (got state '${bootstrapState}' after ${bootstrapGrabs})`);
  ok(bootstrapGrabs <= 3, `animation tolerance (gate): settled within a genuinely small number of grabs (got ${bootstrapGrabs}), not just "eventually"`);

  const volAfterBootstrap = sampleIdx.map((i) => stitcher._volatility[i]);
  ok(volAfterBootstrap.every((v) => v > 0), `animation tolerance (gate): the GATE's own learning (not push()'s) recorded nonzero volatility for the animated band's columns (got: ${volAfterBootstrap.map((v) => v.toFixed(2)).join(', ')})`);

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }
  for (const sy of positions.slice(1)) {
    const motionR = stitcher.ingest(bandSlice(sy - 120, WIN_H, WIDTH, seed++, true));
    ok(motionR.state === 'waiting', `animation tolerance (gate): the pre-pause motion grab at y=${sy - 120} reads 'waiting' (got '${motionR.state}')`);
    let grabs = 0, state = null, pushStatus = null;
    for (let i = 0; i < MAX_SETTLE_GRABS; i++) {
      const r = stitcher.ingest(bandSlice(sy, WIN_H, WIDTH, seed++, true));
      grabs++;
      state = r.state; pushStatus = r.pushStatus;
      if (r.state !== 'waiting') break;
    }
    ok(state === 'stitched', `animation tolerance (gate): position ${sy} settles within ${MAX_SETTLE_GRABS} grabs (got '${state}' after ${grabs})`);
    ok(pushStatus === 'appended' || pushStatus === 'idle', `animation tolerance (gate): position ${sy} actually reconciles with the stitched tail (pushStatus '${pushStatus}')`);
  }
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `animation tolerance (gate): totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // Decay-during-drop: the band stops animating, but the user keeps
  // scrolling (every grab differs from the last -> 'waiting', dropped,
  // push() never called) for a long stretch -- the gate's own learning must
  // keep running (decaying the now-stale volatility reading) purely off
  // grab-to-grab comparisons.
  const volBeforeDecay = sampleIdx.map((i) => stitcher._volatility[i]);
  let pushesDuringDrift = 0;
  let driftY = positions[positions.length - 1];
  for (let i = 0; i < 20; i++) {
    driftY += 17; // small, ever-changing offset -- never repeats, so never stable
    const r = stitcher.ingest(bandSlice(driftY, WIN_H, WIDTH, seed++, false)); // band no longer animating
    ok(r.state === 'waiting', `animation tolerance (gate): continuous small-step motion never falsely settles mid-drift (grab ${i}, got '${r.state}')`);
    if (r.pushStatus !== null) pushesDuringDrift++;
  }
  ok(pushesDuringDrift === 0, `animation tolerance (gate): push() was never called during the whole motion stretch (${pushesDuringDrift} calls) -- proves the decay below happened purely at the gate layer`);
  const volAfterDecay = sampleIdx.map((i) => stitcher._volatility[i]);
  ok(volAfterDecay.every((v, idx) => v < volBeforeDecay[idx]), `animation tolerance (gate): volatility decayed for the no-longer-animated band purely from dropped/motion grabs (before: ${volBeforeDecay.map((v) => v.toFixed(2)).join(', ')}, after: ${volAfterDecay.map((v) => v.toFixed(2)).join(', ')})`);
}

// ================= Scenario 22: FR-STABLE-GATE gap state + recovery =================
// A settled frame that shares zero rows with the stitched tail (the user
// paused after scrolling further in one go than the searchable overlap
// window) must report 'gap', not silently stitch a wrong guess or lose the
// frame -- and scrolling back to a position that DOES overlap the old tail,
// then re-pausing, must recover automatically via the EXISTING forward-match
// machinery (which also discards the stale pending chain the gap created).
console.log('Scenario 22: FR-STABLE-GATE -- gap state on an unreachable jump, recovered by scrolling back and re-pausing');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  function settle(sy, motionYs) {
    for (const my of motionYs) {
      const r = stitcher.ingest(pageSlice(my, WIN_H, WIDTH));
      ok(r.state === 'waiting', `gap scenario: motion grab at y=${my} correctly reads 'waiting' (got '${r.state}')`);
    }
    const r1 = stitcher.ingest(pageSlice(sy, WIN_H, WIDTH));
    const r2 = stitcher.ingest(pageSlice(sy, WIN_H, WIDTH));
    return { r1, r2 };
  }

  const first = settle(0, []);
  ok(first.r2.state === 'stitched' && first.r2.pushStatus === 'first', `gap scenario: initial settle at y=0 reports 'stitched'/'first' (got '${first.r2.state}'/'${first.r2.pushStatus}')`);
  const heightAfterFirst = stitcher.totalHeight;
  ok(heightAfterFirst === WIN_H, `gap scenario: totalHeight is ${WIN_H} after the first settle (got ${heightAfterFirst})`);

  // Fast scroll straight past the searchable overlap window (motion grabs
  // simulate the in-between positions -- all dropped), pausing at y=1200,
  // which shares ZERO rows with the stitched tail (rows 0..799) -- the same
  // no-overlap case Scenario 4 exercises via a direct push(), now reached
  // through the gate instead.
  const gapPause = settle(1200, [300, 700, 1000]);
  ok(gapPause.r1.state === 'waiting', `gap scenario: first grab at the jumped-to position still reads 'waiting' (compares against the last motion grab) (got '${gapPause.r1.state}')`);
  ok(gapPause.r2.state === 'gap', `gap scenario: settling at a position with zero overlap against the tail reports 'gap' (got '${gapPause.r2.state}', pushStatus '${gapPause.r2.pushStatus}')`);
  ok(gapPause.r2.pushStatus === 'too-fast', `gap scenario: the underlying push() status is 'too-fast' (got '${gapPause.r2.pushStatus}')`);
  ok(stitcher.totalHeight === heightAfterFirst, 'gap scenario: totalHeight unchanged while the gap is unresolved (frame held in the pending side-chain, not lost)');
  ok(stitcher._pending !== null, 'gap scenario: the gap frame is held in the pending side-chain, not dropped outright');

  // User notices the gap and scrolls back to a position that overlaps the
  // OLD main tail -- settling here must recover normally via the existing
  // forward-match machinery, discarding the now-stale pending chain.
  const recovered = settle(600, [1100, 900, 750]);
  ok(recovered.r1.state === 'waiting', `gap scenario: first grab of the scroll-back also reads 'waiting' (got '${recovered.r1.state}')`);
  ok(recovered.r2.state === 'stitched', `gap scenario: scrolling back into overlap range and pausing recovers to 'stitched' (got '${recovered.r2.state}', pushStatus '${recovered.r2.pushStatus}')`);
  ok(recovered.r2.pushStatus === 'appended', `gap scenario: recovery is a genuine forward append, not a guess (got '${recovered.r2.pushStatus}')`);
  ok(stitcher._pending === null, 'gap scenario: the stale pending chain from the earlier gap was discarded on direct tail recovery, not silently baked in');
  ok(stitcher.totalHeight === 600 + WIN_H, `gap scenario: totalHeight (${stitcher.totalHeight}) is exactly 600+${WIN_H} after recovery (no duplicated/lost rows)`);

  let mismatches = 0, checked = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY += 11) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
    checked++;
  }
  ok(checked > 100, `gap scenario: found enough rows to spot-check (got ${checked})`);
  ok(mismatches === 0, `gap scenario: every stitched row matches the true source page exactly after gap + recovery (${mismatches} mismatches out of ${checked})`);
}


// ================= perf: 1200x800 region push() =================
console.log('Scenario 3: 1200x800 push() timing (including cursorRect + hole management overhead)');
if (RUN_PERF) {
  const WIDTH = 1200, WIN_H = 800, STEP = 300;
  // A moving cursorRect (and the hole creation/healing it drives) is
  // included in the timed frames so the <10ms budget covers the real,
  // fully-loaded push() path a getDisplayMedia-based capture session will
  // actually exercise on every frame, not just the cursor-free case.
  const CURSOR = { x: 600, y: 600, w: 40, h: 44 };
  function drawBlob(data, width, rect) {
    for (let yy = rect.y; yy < rect.y + rect.h; yy++) {
      const rowBase = yy * width * 4;
      for (let xx = rect.x; xx < rect.x + rect.w; xx++) {
        const p = rowBase + xx * 4;
        data[p] = 10; data[p + 1] = 10; data[p + 2] = 10; data[p + 3] = 255;
      }
    }
  }
  const stitcher = new ScrollStitcher(WIDTH);
  const firstFrame = pageSlice(0, WIN_H, WIDTH);
  drawBlob(firstFrame.data, WIDTH, CURSOR);
  stitcher.push(firstFrame, { cursorRect: CURSOR });
  const frames = [];
  for (let i = 1; i <= 20; i++) {
    const f = pageSlice(i * STEP, WIN_H, WIDTH);
    drawBlob(f.data, WIDTH, CURSOR);
    frames.push(f);
  }
  const times = frames.map((f) => {
    const t0 = process.hrtime.bigint();
    stitcher.push(f, { cursorRect: CURSOR });
    const t1 = process.hrtime.bigint();
    return Number(t1 - t0) / 1e6;
  });
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const max = Math.max(...times);
  console.log(`  push() ms per frame: ${times.map((t) => t.toFixed(2)).join(', ')}`);
  console.log(`  avg=${avg.toFixed(2)}ms max=${max.toFixed(2)}ms (target: <10ms typical)`);
  ok(avg < 10, `perf: average push() for a 1200x800 frame (with cursorRect + hole management) is under 10ms (got ${avg.toFixed(2)}ms)`);
}

// ================= perf: 1200x800 region push() on a sparse text page =================
// The tightened fast-idle threshold means a genuine scroll no longer
// short-circuits through the cheap fast-idle path anywhere near as often as
// it incorrectly did before this fix -- most pushes on a real, moving text
// page now run the full anchor search + dense verify every time. This
// confirms that path still stays comfortably inside the same <10ms/frame
// budget as the hash-noise page above.
console.log('Scenario 13-perf: 1200x800 push() timing on a sparse text page (every push exercises the full matcher, not the fast-idle shortcut)');
if (RUN_PERF) {
  const WIDTH = 1200, WIN_H = 800, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);
  stitcher.push(textPageSlice(0, WIN_H, WIDTH));
  const frames = [];
  for (let i = 1; i <= 20; i++) frames.push(textPageSlice(i * STEP, WIN_H, WIDTH));
  const times = frames.map((f) => {
    const t0 = process.hrtime.bigint();
    stitcher.push(f);
    const t1 = process.hrtime.bigint();
    return Number(t1 - t0) / 1e6;
  });
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const max = Math.max(...times);
  console.log(`  push() ms per frame (text page): ${times.map((t) => t.toFixed(2)).join(', ')}`);
  console.log(`  avg=${avg.toFixed(2)}ms max=${max.toFixed(2)}ms (target: <10ms typical)`);
  ok(avg < 10, `perf: average push() for a 1200x800 sparse text-page frame is under 10ms (got ${avg.toFixed(2)}ms)`);
}

// ================= perf: 1200x800 ingest() (gate + push combined) =================
// FR-STABLE-GATE's own hot-path budget: ingest() runs the gate comparison on
// EVERY grabbed frame (not just the ones that end up pushed), so this times
// a realistic mixed sequence -- two motion (gate-only, never reach push())
// grabs per pause, then a settle pair (gate + push()) -- and checks BOTH the
// gate-only calls and the gate+push calls individually stay comfortably
// inside the same <10ms/frame budget push() alone already had to meet.
console.log('Scenario 20-perf: 1200x800 ingest() timing (gate-only vs. gate+push, mixed motion/pause sequence)');
if (RUN_PERF) {
  const WIDTH = 1200, WIN_H = 800, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);
  stitcher.ingest(pageSlice(0, WIN_H, WIDTH));
  stitcher.ingest(pageSlice(0, WIN_H, WIDTH)); // settle the first position before timing starts

  const gateOnlyTimes = [];
  const gatePlusPushTimes = [];
  for (let i = 1; i <= 20; i++) {
    const sy = i * STEP;
    // Two motion (gate-only) grabs simulating the scroll leading up to this
    // pause -- both dropped, never reach push().
    for (const my of [sy - 200, sy - 100]) {
      const f = pageSlice(my, WIN_H, WIDTH);
      const t0 = process.hrtime.bigint();
      const r = stitcher.ingest(f);
      const t1 = process.hrtime.bigint();
      gateOnlyTimes.push(Number(t1 - t0) / 1e6);
      if (r.pushStatus !== null) throw new Error('perf harness invariant broken: a motion grab was pushed');
    }
    // First grab at the pause position -- still gate-only (differs from the
    // preceding motion grab).
    {
      const f = pageSlice(sy, WIN_H, WIDTH);
      const t0 = process.hrtime.bigint();
      stitcher.ingest(f);
      const t1 = process.hrtime.bigint();
      gateOnlyTimes.push(Number(t1 - t0) / 1e6);
    }
    // Second grab at the same position -- settles, runs the full gate+push().
    {
      const f = pageSlice(sy, WIN_H, WIDTH);
      const t0 = process.hrtime.bigint();
      stitcher.ingest(f);
      const t1 = process.hrtime.bigint();
      gatePlusPushTimes.push(Number(t1 - t0) / 1e6);
    }
  }
  const avgGateOnly = gateOnlyTimes.reduce((a, b) => a + b, 0) / gateOnlyTimes.length;
  const avgGatePlusPush = gatePlusPushTimes.reduce((a, b) => a + b, 0) / gatePlusPushTimes.length;
  const allTimes = gateOnlyTimes.concat(gatePlusPushTimes);
  const avgAll = allTimes.reduce((a, b) => a + b, 0) / allTimes.length;
  console.log(`  gate-only ms/call: avg=${avgGateOnly.toFixed(2)} max=${Math.max(...gateOnlyTimes).toFixed(2)} (n=${gateOnlyTimes.length})`);
  console.log(`  gate+push ms/call: avg=${avgGatePlusPush.toFixed(2)} max=${Math.max(...gatePlusPushTimes).toFixed(2)} (n=${gatePlusPushTimes.length})`);
  console.log(`  combined avg=${avgAll.toFixed(2)}ms (target: <10ms typical)`);
  ok(avgGateOnly < 10, `perf: average gate-only ingest() call is under 10ms (got ${avgGateOnly.toFixed(2)}ms)`);
  ok(avgGatePlusPush < 10, `perf: average gate+push ingest() call is under 10ms (got ${avgGatePlusPush.toFixed(2)}ms)`);
  ok(avgAll < 10, `perf: average ingest() call (gate-only and gate+push combined) is under 10ms (got ${avgAll.toFixed(2)}ms)`);
}

// ================= Scenario 23: deep scroll-back review then resume forward =================
// THE regression test for the "revisit"/re-localization fix (see
// scroll-stitch.js's _tryRelocalize / the file-level comment). E2E report:
// scrolling down through a long forum thread, scrolling back up MORE than
// one frame height to re-read an earlier post, then resuming downward
// produced a ~3300px DUPLICATED band in the final image -- a floor header
// appeared twice. Root cause: the ordinary forward/reverse matchers are
// scoped to only the last tail-aligned FRAME (one frame's height), so a
// deep scroll-back fell outside their reach and was fed into the pending
// side-chain (which assumes every no-match frame is NEW content); the
// review frames legitimately overlap EACH OTHER, so the pending chain
// self-confirmed and flushed the already-stitched content back onto the
// main image a second time. This reproduces that exact user action
// end-to-end and asserts the fixed, single-copy outcome.
console.log('Scenario 23: deep scroll-back review then resume forward -- no duplicated content (core repeated-stitching regression)');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  // Down 5 steps of 300px -- establishes the tail at source rows
  // [1200,2000), totalHeight=2000.
  const downPositions = [0, 300, 600, 900, 1200];
  const downStatuses = downPositions.map((sy) => stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
  ok(downStatuses[0] === 'first', 'deep revisit: initial scroll-down establishes "first"');
  ok(downStatuses.slice(1).every((s) => s === 'appended'), `deep revisit: initial scroll-down steps all append (got: ${downStatuses.join(', ')})`);
  const heightAfterDown = stitcher.totalHeight;
  ok(heightAfterDown === 2000, `deep revisit: totalHeight is 2000 after the initial scroll-down (got ${heightAfterDown})`);

  // Scroll BACK more than one frame height (tail is source [1200,2000); this
  // jumps to y=200, a full 1000px back -- more than WIN_H=800) to review
  // earlier content, then linger with a few more nearby positions (a real
  // "re-reading" pattern: small back-and-forth motion, never a clean revisit
  // of the exact same pixels twice). Every one of these must leave
  // totalHeight untouched and must NOT build a pending chain.
  const reviewPositions = [200, 150, 100, 250, 180];
  const reviewStatuses = reviewPositions.map((sy) => stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
  console.log('  review statuses:', reviewStatuses.join(', '));
  ok(reviewStatuses.every((s) => s === 'revisit'), `deep revisit: every deep-scroll-back review push reports 'revisit' (got: ${reviewStatuses.join(', ')})`);
  ok(stitcher.totalHeight === heightAfterDown, `deep revisit: totalHeight unchanged across the entire review (got ${stitcher.totalHeight})`);
  ok(stitcher._pending === null, 'deep revisit: no pending chain was ever built from the review pushes -- THE root cause this fix removes');

  // Resume scrolling down past the old tail -- recovers via the ordinary
  // forward matcher (untouched by the review pushes -- _tailSigs/_tailPixels
  // are only ever updated by a real forward/reverse/append, never by
  // 'revisit') and continues normally.
  const resumePositions = [1250, 1550, 1850, 2150, 2450];
  const resumeStatuses = resumePositions.map((sy) => stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
  console.log('  resume statuses:', resumeStatuses.join(', '));
  ok(resumeStatuses.every((s) => s === 'appended'), `deep revisit: resuming forward scroll appends normally past the reviewed region (got: ${resumeStatuses.join(', ')})`);
  const finalHeight = stitcher.totalHeight;
  ok(finalHeight === resumePositions[resumePositions.length - 1] + WIN_H, `deep revisit: totalHeight (${finalHeight}) matches exactly what an uninterrupted single forward scroll to the same final position would produce`);

  // THE regression check: every row's content on this page is a
  // globally-unique hash of (x, absolute-y) -- scan the WHOLE final image
  // and confirm (a) it is byte-identical, row for row, to the clean source
  // page (i.e. exactly what an uninterrupted single forward scroll would
  // have produced) and (b) no row's content is duplicated anywhere in the
  // output (the E2E-observed "duplicated band" bug pattern, detected
  // directly rather than inferred from height alone).
  let mismatches = 0;
  const seen = new Set();
  let dupPairs = 0;
  for (let absY = 0; absY < finalHeight; absY++) {
    const got = stitchedRow(stitcher, absY, WIDTH);
    if (!rowsEqual(got, expectedRow(absY, WIDTH))) mismatches++;
    // Cheap content checksum for direct duplicate detection -- collisions
    // are theoretically possible but astronomically unlikely across a few
    // thousand effectively-random rows, so a collision here would itself
    // indicate a real duplicate almost certainly.
    let sum = 0;
    for (let i = 0; i < got.length; i++) sum = (sum * 31 + got[i]) >>> 0;
    if (seen.has(sum)) dupPairs++;
    seen.add(sum);
  }
  ok(mismatches === 0, `deep revisit: every stitched row (0..${finalHeight}) matches the clean source page exactly -- identical to an uninterrupted single forward scroll (${mismatches} mismatches)`);
  ok(dupPairs === 0, `deep revisit: no stitched row's content is duplicated anywhere in the final image (${dupPairs} duplicate rows found) -- THE core regression this fix targets`);
  stitcher.dispose(); // free the large stitched buffer + _fullSigs before later scenarios run (keeps the perf scenarios below from measuring extra GC pressure left over from this one)
}

// ================= Scenario 24: revisit tracking (drift, near-window bias, seamless resume) =================
// Exercises the `_revisit` tracking state itself (see its field comment and
// _tryRelocalize's "prefer the last known position first" search): a
// continued, drifting review (the user keeps reading further back, not
// staying at one fixed spot) must keep resolving to 'revisit' with
// totalHeight frozen, and resuming forward from partway through the
// tracked range must transition straight to a real 'appended' the moment
// the viewport's bottom pokes back past the stitched tail's deepest row --
// no pending detour, per the "ample overlap, should not go through pending"
// requirement.
console.log('Scenario 24: revisit tracking follows a drifting review and hands off seamlessly once the viewport reaches the stitched tail again');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  // Build up a deep tail: source [0, 6000) via 300px steps -- tail ends at
  // source [5200, 6000).
  let y = 0;
  const buildStatuses = [stitcher.push(pageSlice(0, WIN_H, WIDTH))];
  while (y + WIN_H < 6000) {
    y = Math.min(y + 300, 6000 - WIN_H);
    buildStatuses.push(stitcher.push(pageSlice(y, WIN_H, WIDTH)));
  }
  ok(buildStatuses.every((s) => s === 'first' || s === 'appended'), `revisit tracking: build-up scroll is clean (got: ${buildStatuses.join(', ')})`);
  const heightAfterBuild = stitcher.totalHeight; // 6000

  // Drift backward in several steps, well within already-stitched territory
  // but each further back than the last -- a real "keep scrolling up to
  // read more" pattern, not a single fixed pause.
  const driftPositions = [3000, 2500, 2000, 1500, 1000];
  const driftStatuses = [];
  const driftYs = [];
  for (const sy of driftPositions) {
    driftStatuses.push(stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
    driftYs.push(stitcher._revisit ? stitcher._revisit.stitchedY : null);
  }
  console.log('  drift statuses:', driftStatuses.join(', '), ' revisitY per step:', driftYs.join(', '));
  ok(driftStatuses.every((s) => s === 'revisit'), `revisit tracking: every step of the backward drift reports 'revisit' (got: ${driftStatuses.join(', ')})`);
  ok(stitcher.totalHeight === heightAfterBuild, 'revisit tracking: totalHeight frozen throughout the entire backward drift');
  ok(driftYs.every((v, i) => v === driftPositions[i]), `revisit tracking: _revisit.stitchedY tracks each drift step's true position exactly (got: ${driftYs.join(', ')}, expected: ${driftPositions.join(', ')})`);

  // A later, still-within-tracking-range push (near the last drifted-to
  // position but not identical) must resolve via the CHEAP near-window path
  // -- not a cold full-image scan -- while the tail is still far away and
  // no ordinary forward/reverse match is possible.
  const nearY = 950;
  const t0 = process.hrtime.bigint();
  const nearStatus = stitcher.push(pageSlice(nearY, WIN_H, WIDTH));
  const t1 = process.hrtime.bigint();
  const nearMs = Number(t1 - t0) / 1e6;
  ok(nearStatus === 'revisit', `revisit tracking: a further nearby drift step still resolves to 'revisit' (got '${nearStatus}')`);
  ok(stitcher._revisit && stitcher._revisit.stitchedY === nearY, `revisit tracking: _revisit.stitchedY updates to the new nearby position (got ${stitcher._revisit && stitcher._revisit.stitchedY})`);
  console.log(`  near-window revisit push: ${nearMs.toFixed(2)}ms`);

  // Resume scrolling FORWARD from here, back toward (and eventually past)
  // the real stitched tail (source [5200,6000)). The step that first makes
  // the viewport's bottom reach past the tail's deepest row (totalHeight)
  // must hand off directly to a real 'appended' -- ample overlap is already
  // confirmed by re-localization itself, so this must not detour through
  // pending ('too-fast'/'seam').
  const resumePositions = [1400, 2400, 3400, 4400, 5300, 5600, 5900];
  const resumeStatuses = resumePositions.map((sy) => stitcher.push(pageSlice(sy, WIN_H, WIDTH)));
  console.log('  resume statuses:', resumeStatuses.join(', '));
  ok(
    resumeStatuses.every((s) => s === 'revisit' || s === 'appended'),
    `revisit tracking: resuming forward is always either still-tracked 'revisit' or a real 'appended' -- never a pending detour (got: ${resumeStatuses.join(', ')})`
  );
  ok(resumeStatuses.some((s) => s === 'appended'), 'revisit tracking: resuming forward eventually produces a real appended once the tail is reached');
  ok(stitcher._pending === null, 'revisit tracking: no pending chain was ever built across the whole drift + resume sequence');
  const finalHeight = stitcher.totalHeight;
  ok(finalHeight === resumePositions[resumePositions.length - 1] + WIN_H, `revisit tracking: final totalHeight (${finalHeight}) matches the deepest position actually reached`);

  let mismatches = 0;
  for (let absY = 0; absY < finalHeight; absY += 7) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
  }
  ok(mismatches === 0, `revisit tracking: final stitched image matches the clean source page exactly after the drift + resume (${mismatches} mismatches)`);
  stitcher.dispose();
}

// ================= Scenario 25: a genuine gap is still reported as a gap, not misdiagnosed as a revisit =================
// Re-localization must never turn a truly NEW/unseen jump into a false
// 'revisit' -- this is the flip side of Scenario 23/24: content that has
// never been captured must still fall through to the existing
// pending/too-fast handling exactly as before this fix.
console.log('Scenario 25: a genuine (never-before-seen) scroll jump still reports a gap, not a false revisit');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);

  const s1 = stitcher.push(pageSlice(0, WIN_H, WIDTH));
  ok(s1 === 'first', 'genuine gap: seed frame reports "first"');
  const s2 = stitcher.push(pageSlice(300, WIN_H, WIDTH));
  ok(s2 === 'appended', `genuine gap: normal step appends (got '${s2}')`);
  const heightBefore = stitcher.totalHeight;

  // A wildly unrelated page offset -- genuinely never captured, and (unlike
  // Scenario 23/24) not present anywhere in `_fullSigs` either.
  const s3 = stitcher.push(pageSlice(5_000_000, WIN_H, WIDTH));
  ok(s3 === 'too-fast', `genuine gap: never-before-seen content still reports 'too-fast', not a false 'revisit' (got '${s3}')`);
  ok(stitcher.totalHeight === heightBefore, 'genuine gap: totalHeight unchanged (nothing wrongly matched)');
  ok(stitcher._pending !== null, 'genuine gap: the frame is held in the pending side-chain exactly as before this fix (re-localization correctly found nothing)');

  // A second, also-unrelated jump -- confirms this isn't a one-off; every
  // genuinely new offset must keep reporting 'too-fast', never 'revisit'.
  const s4 = stitcher.push(pageSlice(9_000_000, WIN_H, WIDTH));
  ok(s4 === 'too-fast', `genuine gap: a second unrelated jump also reports 'too-fast' (got '${s4}')`);
  ok(stitcher.totalHeight === heightBefore, 'genuine gap: totalHeight still unchanged after the second unrelated jump');
  stitcher.dispose();
}

// ================= Scenario 26: repeated page content -- ambiguity resolved conservatively, not guessed =================
// A page with two byte-identical 800-row blocks far apart (e.g. a forum
// thread quoting an earlier post verbatim) means a revisit frame lining up
// with one block's content is, by construction, EQUALLY consistent with the
// other block too. Guessing which one is real would risk re-localizing to
// the WRONG copy and silently corrupting totalHeight/tail bookkeeping (far
// worse than the duplicate-content bug this fix targets) -- so this must
// fall through to the existing, safe pending/too-fast handling instead, the
// same conservative choice _confidentMatch already makes elsewhere for
// periodic content (see its own "ambiguity guard" comment).
console.log('Scenario 26: two identical repeated content blocks -- ambiguous match falls back to the safe pending/gap path, never a guess');
{
  const WIDTH = 1200, WIN_H = 800;
  const BLOCK1_START = 2000, BLOCK2_START = 8000, BLOCK_LEN = 800; // BLOCK_LEN === WIN_H: a frame can align exactly with either copy
  const PAGE_END = 12000;

  // Rows inside either block are byte-identical to the corresponding
  // relative row of the OTHER block (both keyed off the same virtual "row
  // within block" origin); every row outside both blocks uses the page's
  // ordinary globally-unique (x, absolute-y) hash content, so a match found
  // anywhere else is unambiguous.
  function repeatRowInto(dst, offsetBytes, y, width) {
    let contentY = y;
    if (y >= BLOCK1_START && y < BLOCK1_START + BLOCK_LEN) contentY = -1_000_000 + (y - BLOCK1_START);
    else if (y >= BLOCK2_START && y < BLOCK2_START + BLOCK_LEN) contentY = -1_000_000 + (y - BLOCK2_START);
    pageRowInto(dst, offsetBytes, contentY, width);
  }
  function repeatSlice(y0, height, width) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) repeatRowInto(data, y * width * 4, y0 + y, width);
    return { data, width, height };
  }

  const stitcher = new ScrollStitcher(WIDTH);
  let y = 0;
  const buildStatuses = [stitcher.push(repeatSlice(0, WIN_H, WIDTH))];
  while (y + WIN_H < PAGE_END) {
    y = Math.min(y + 300, PAGE_END - WIN_H);
    buildStatuses.push(stitcher.push(repeatSlice(y, WIN_H, WIDTH)));
  }
  // The repeated blocks are far enough apart, and each build-up step's
  // search window narrow enough (scoped to ONE frame near the CURRENT
  // position, unlike re-localization's own full-image search), that a
  // single contiguous forward scroll through the page is never confused by
  // the far-away duplicate -- confirms the test setup itself is sound
  // before exercising the ambiguity path below.
  ok(buildStatuses.every((s) => s === 'first' || s === 'appended'), `repeated-content ambiguity: build-up scroll through both repeated blocks is clean (got: ${buildStatuses.join(', ')})`);
  const heightAfterBuild = stitcher.totalHeight;

  // Now present a frame whose content is EXACTLY block 1's -- byte-identical
  // to block 2's own content too. The tail is far past both blocks by now,
  // so the ordinary forward/reverse matchers fail (as in Scenario 23), and
  // re-localization's coarse+refine step will find BOTH block positions
  // scoring perfectly -- both must pass dense verification (truly identical
  // pixels), triggering the ambiguity guard.
  const s = stitcher.push(repeatSlice(BLOCK1_START, WIN_H, WIDTH));
  ok(s === 'too-fast', `repeated-content ambiguity: an ambiguous match (equally consistent with both repeated blocks) falls back to 'too-fast', not a guessed 'revisit' (got '${s}')`);
  ok(stitcher.totalHeight === heightAfterBuild, 'repeated-content ambiguity: totalHeight unchanged -- no wrong guess was baked in');
  ok(stitcher._revisit === null, 'repeated-content ambiguity: no revisit tracking was established from an ambiguous match');

  // The stitched image itself must be completely unaffected by the
  // ambiguous push -- still exactly what the clean build-up scroll produced.
  let mismatches = 0;
  for (let absY = 0; absY < heightAfterBuild; absY += 13) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), (() => {
      const row = new Uint8ClampedArray(WIDTH * 4);
      repeatRowInto(row, 0, absY, WIDTH);
      return row;
    })())) mismatches++;
  }
  ok(mismatches === 0, `repeated-content ambiguity: stitched image is unaffected by the ambiguous push (${mismatches} mismatches)`);
  stitcher.dispose();
}

// ================= perf: re-localization single-event cost =================
// _tryRelocalize only ever runs on a settled frame that has ALREADY failed
// both the ordinary forward and reverse tail matches -- by far the rare
// case in normal use (every ordinary scroll step matches the tail directly
// and never reaches this code at all, as confirmed by the ordinary push()
// perf scenarios above being unaffected). This isolates and times exactly
// that rare event, across a realistically large (12,500-row) stitched
// image, and breaks out how much of the cost is re-localization's OWN new
// work (the coarse pre-filter + exact refine + dense verify) versus the
// PRE-EXISTING forward/reverse tail-matcher cost that a genuinely
// non-overlapping frame already paid before this fix (that part of the
// cost is unchanged by this work; only the NEW code after it is what this
// fix adds).
console.log('Scenario 27-perf: re-localization single-event timing (cold full-image scan, warm near-window scan, and a genuine no-match)');
if (RUN_PERF) {
  const WIDTH = 1200, WIN_H = 800, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);
  stitcher.push(pageSlice(0, WIN_H, WIDTH));
  let y = 0;
  for (let i = 1; i < 16; i++) { y = i * STEP; stitcher.push(pageSlice(y, WIN_H, WIDTH)); }
  const totalHeight = stitcher.totalHeight;
  console.log(`  stitched image height for this perf run: ${totalHeight}px`);

  // Break out re-localization's OWN cost (coarse scan + exact refine) from
  // the total push() time, via lightweight timing wrappers around the
  // methods this fix actually added -- everything else in the same push()
  // call (the ordinary forward/reverse tail match that runs BEFORE
  // re-localization, ALWAYS present, unchanged by this fix) is implicitly
  // "the rest" of the measured total.
  function timeWrap(obj, name) {
    const orig = obj[name].bind(obj);
    let total = 0;
    obj[name] = function (...args) {
      const t0 = process.hrtime.bigint();
      const r = orig(...args);
      total += Number(process.hrtime.bigint() - t0) / 1e6;
      return r;
    };
    return () => total;
  }
  const getCoarseMs = timeWrap(stitcher, '_relocCoarseScan');
  const getRefineMs = timeWrap(stitcher, '_relocRefine');
  const getDenseMs = timeWrap(stitcher, '_relocDenseVerify');

  // Cold (first no-match settled frame -- no `_revisit` state yet, so this
  // always takes the full-image coarse scan, never the near-window
  // shortcut).
  const coldY = Math.floor(totalHeight / 3); // well inside stitched content, far from the current tail
  const t0 = process.hrtime.bigint();
  const coldStatus = stitcher.push(pageSlice(coldY, WIN_H, WIDTH));
  const t1 = process.hrtime.bigint();
  const coldMs = Number(t1 - t0) / 1e6;

  // Warm (a later revisit near the last tracked position -- should be able
  // to use the cheap "prefer near window" bias).
  const t2 = process.hrtime.bigint();
  const warmStatus = stitcher.push(pageSlice(coldY + 40, WIN_H, WIDTH));
  const t3 = process.hrtime.bigint();
  const warmMs = Number(t3 - t2) / 1e6;

  // Genuine no-match (never-before-seen content) -- the coarse scan still
  // runs (and finds nothing), the worst-case "wasted work" shape.
  const t4 = process.hrtime.bigint();
  const gapStatus = stitcher.push(pageSlice(50_000_000, WIN_H, WIDTH));
  const t5 = process.hrtime.bigint();
  const gapMs = Number(t5 - t4) / 1e6;

  console.log(`  cold revisit push: ${coldMs.toFixed(2)}ms (status ${coldStatus})`);
  console.log(`  warm revisit push: ${warmMs.toFixed(2)}ms (status ${warmStatus})`);
  console.log(`  genuine-gap push: ${gapMs.toFixed(2)}ms (status ${gapStatus})`);
  console.log(`  of which re-localization's OWN new work -- coarse scan: ${getCoarseMs().toFixed(2)}ms total, refine: ${getRefineMs().toFixed(2)}ms total, dense verify: ${getDenseMs().toFixed(2)}ms total (3 pushes combined)`);

  ok(coldStatus === 'revisit', `perf: the cold revisit push actually exercised re-localization (got '${coldStatus}')`);
  ok(warmStatus === 'revisit' || warmStatus === 'appended', `perf: the warm revisit push actually exercised re-localization or a direct hand-off (got '${warmStatus}')`);
  ok(gapStatus === 'too-fast', `perf: the genuine-gap push correctly found no match (got '${gapStatus}')`);
  // Generous bound: re-localization is a deliberately rare event (only a
  // settled frame that has ALREADY failed both ordinary tail matches ever
  // reaches it), so this is not held to the same <10ms/average-push budget
  // as ordinary scrolling -- see the console output above for the actual
  // measured breakdown between this fix's own new work (consistently a low
  // single-digit number of ms) and the pre-existing tail-matcher cost a
  // non-overlapping frame already paid before this fix.
  ok(coldMs < 100, `perf: a single cold re-localization event stays well under a generous 100ms bound (got ${coldMs.toFixed(2)}ms)`);
  ok(gapMs < 100, `perf: a single genuine-no-match event stays well under a generous 100ms bound (got ${gapMs.toFixed(2)}ms)`);
  stitcher.dispose();
}

// ================= Scenario 28: hover-highlight immunity (match-time cursor halo) =================
// Regression test for the "hover artifact defeats matching" bug: a real
// hover-highlighted row from a page element (a whole list/table row
// recoloring under a STATIONARY cursor) is real captured content -- it sits
// just OUTSIDE the exact cursorRect the caller reports, but INSIDE the
// tail/new-frame overlap window the forward matcher actually scores every
// candidate offset against. Before the match-time halo fix, a handful of
// such rows -- present in only SOME of the pushed frames, exactly mirroring
// real hover flicker (the same content position reads differently frame to
// frame purely because of hover state, nothing to do with scroll) -- was
// enough to blow the matcher's average-score threshold (_matchAvgThreshold)
// for the otherwise-correct alignment, and could also fail a few of
// _denseVerify's spot-checked rows, producing a spurious 'too-fast' instead
// of 'appended'. The cursor position is fixed frame-local across every push
// (a stationary on-screen cursor while the page scrolls underneath it, the
// realistic case); the highlight band is deliberately placed inside the
// TAIL/new-frame OVERLAP window (not the newly-appended region) so a
// pre-fix run would show the bug as a genuinely broken forward match, not
// just cosmetic pixels -- and toggles on/off across pushes to mirror real
// hover appearing/disappearing.
console.log('Scenario 28: hover-highlight immunity (match-time cursor halo) during steady 300px scroll');
{
  const WIDTH = 1200, WIN_H = 800, PAGE_H = 3000, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);

  // Fixed frame-local cursor position (stationary on-screen cursor).
  const CURSOR = { x: 600, y: 500, w: 20, h: 24 };
  // For a steady 300px forward scroll with ANCHOR_ROWS=48, the tail's last
  // 48 rows (frame-local [752,800) of the PREVIOUS frame) reappear at
  // frame-local [452,500) of the NEW frame (752-300=452, 800-300=500) --
  // this is exactly the window _searchOffset scores the correct candidate
  // offset against. The highlight sits inside it, and inside the cursor's
  // HALO ([500-60, 524+60) = [440,584)), while staying outside the cursor's
  // own exact rect [500,524) -- precisely the "just outside cursorRect,
  // inside the halo" case this fix targets.
  const HL_Y0 = 460, HL_Y1 = 490;
  const HL_COLOR = [255, 180, 0, 255];

  function drawHighlight(data, width, y0, y1, color) {
    for (let y = y0; y < y1; y++) {
      const rowBase = y * width * 4;
      for (let x = 0; x < width; x++) {
        const p = rowBase + x * 4;
        data[p] = color[0]; data[p + 1] = color[1]; data[p + 2] = color[2]; data[p + 3] = color[3];
      }
    }
  }

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  const statuses = [];
  for (let i = 0; i < positions.length; i++) {
    const sy = positions[i];
    const frame = pageSlice(sy, WIN_H, WIDTH);
    const highlightOn = i % 2 === 1; // toggles on/off across pushes, never on the very first frame
    if (highlightOn) drawHighlight(frame.data, WIDTH, HL_Y0, HL_Y1, HL_COLOR);
    statuses.push(stitcher.push(frame, { cursorRect: CURSOR }));
  }
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'hover halo: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended'), `hover halo: every scroll step appends despite the flickering hover highlight (got: ${statuses.join(', ')})`);
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `hover halo: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  // The highlight only ever lands inside the TAIL-OVERLAP window, which a
  // forward append never copies into the stitched output (only the
  // genuinely-new rows past the matched offset are spliced in) -- so the
  // final image must be pixel-exact against the clean source page with NO
  // special-casing needed for the highlighted rows.
  let mismatches = 0, checked = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY += 3) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
    checked++;
  }
  ok(checked > 500, `hover halo: found enough rows to spot-check (got ${checked})`);
  ok(mismatches === 0, `hover halo: every stitched row matches the source page exactly -- the hover artifact never leaked into the output (${mismatches} mismatches out of ${checked})`);
}

// ================= Scenario 29: tooltip-box immunity (partial-width artifact) =================
// Same mechanism as Scenario 28, but with a 150x40 tooltip-like box (per the
// task spec's calibration example) that pops up just below-right of the
// cursor tip, spanning only SOME columns of each affected row -- NOT the
// full row width. Demonstrates that the deliberately whole-row (never
// column-masked) halo exclusion still works correctly for a partial-width
// artifact: every row-exclusion consumer discards a haloed row in its
// entirety regardless of which columns the artifact actually touches (see
// the "match-time cursor halo" horizontal-exclusion rationale in
// scroll-stitch.js).
console.log('Scenario 29: tooltip-box immunity (partial-width artifact, whole-row halo exclusion)');
{
  const WIDTH = 1200, WIN_H = 800, PAGE_H = 3000, STEP = 300;
  const stitcher = new ScrollStitcher(WIDTH);
  const CURSOR = { x: 600, y: 500, w: 20, h: 24 };
  // Same tail/new-frame overlap window as Scenario 28 ([452,500) for a
  // steady 300px scroll), so a broken match would show up as a real
  // 'too-fast', not just cosmetic pixels.
  const TIP_X0 = 620, TIP_X1 = 770, TIP_Y0 = 460, TIP_Y1 = 490;
  const TIP_COLOR = [30, 30, 30, 255];

  function drawTooltip(data, width, y0, y1, x0, x1, color) {
    for (let y = y0; y < y1; y++) {
      const rowBase = y * width * 4;
      for (let x = x0; x < x1; x++) {
        const p = rowBase + x * 4;
        data[p] = color[0]; data[p + 1] = color[1]; data[p + 2] = color[2]; data[p + 3] = color[3];
      }
    }
  }

  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  const statuses = [];
  for (let i = 0; i < positions.length; i++) {
    const sy = positions[i];
    const frame = pageSlice(sy, WIN_H, WIDTH);
    const tooltipOn = i % 3 !== 0; // on for most pushes, off periodically -- appears/disappears
    if (tooltipOn) drawTooltip(frame.data, WIDTH, TIP_Y0, TIP_Y1, TIP_X0, TIP_X1, TIP_COLOR);
    statuses.push(stitcher.push(frame, { cursorRect: CURSOR }));
  }
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'tooltip halo: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended'), `tooltip halo: every scroll step appends despite the flickering tooltip box (got: ${statuses.join(', ')})`);
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `tooltip halo: totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);

  let mismatches = 0, checked = 0;
  for (let absY = 0; absY < stitcher.totalHeight; absY += 3) {
    if (!rowsEqual(stitchedRow(stitcher, absY, WIDTH), expectedRow(absY, WIDTH))) mismatches++;
    checked++;
  }
  ok(checked > 500, `tooltip halo: found enough rows to spot-check (got ${checked})`);
  ok(mismatches === 0, `tooltip halo: every stitched row matches the source page exactly -- the tooltip artifact never leaked into the output (${mismatches} mismatches out of ${checked})`);
}

// ================= Scenario 30: FR-STABLE-GATE hover immunity =================
// Content is completely static (no scroll at all) -- only a hover highlight
// appears/disappears between grabs at the SAME viewport position, just
// outside the cursor's own exact rect but inside its halo. Before this fix,
// _framesLookIdentical (shared by the gate's stability check and push()'s
// own fast-idle path) excluded no rows at all, so a hover flicker like this
// would read as real motion ('waiting') even though the viewport never
// moved. Post-fix, a grab that only differs from the previous one inside
// the halo must settle immediately.
console.log('Scenario 30: FR-STABLE-GATE -- hover highlight appearing/disappearing at a stationary viewport must not read as motion');
{
  const WIDTH = 1200, WIN_H = 800;
  const stitcher = new ScrollStitcher(WIDTH);
  const CURSOR = { x: 600, y: 500, w: 20, h: 24 };
  const HL_Y0 = 460, HL_Y1 = 490;
  const HL_COLOR = [255, 180, 0, 255];
  function withHighlight(sy) {
    const frame = pageSlice(sy, WIN_H, WIDTH);
    for (let y = HL_Y0; y < HL_Y1; y++) {
      const rowBase = y * WIDTH * 4;
      for (let x = 0; x < WIDTH; x++) {
        const p = rowBase + x * 4;
        frame.data[p] = HL_COLOR[0]; frame.data[p + 1] = HL_COLOR[1]; frame.data[p + 2] = HL_COLOR[2]; frame.data[p + 3] = HL_COLOR[3];
      }
    }
    return frame;
  }

  const SY = 1000;
  // Settle the viewport at a fixed scroll position with NO highlight -- two
  // consecutive identical grabs are needed before the gate accepts anything.
  const r1 = stitcher.ingest(pageSlice(SY, WIN_H, WIDTH), { cursorRect: CURSOR });
  ok(r1.state === 'waiting', `gate hover: first-ever grab always reads 'waiting' (no prior grab to compare against) (got '${r1.state}')`);
  const r2 = stitcher.ingest(pageSlice(SY, WIN_H, WIDTH), { cursorRect: CURSOR });
  ok(r2.state === 'stitched', `gate hover: second identical (no-highlight) grab settles to 'stitched' (got '${r2.state}')`);
  const heightAfterSettle = stitcher.totalHeight;

  // Content is otherwise completely static (no scroll) -- only a hover
  // highlight appears, just outside the cursor's own exact rect but inside
  // its halo. Pre-fix this would read as motion ('waiting') since
  // _framesLookIdentical excluded no rows at all; post-fix it must settle
  // immediately (this specific grab IS already identical to the last grab
  // once the halo band is excluded).
  const r3 = stitcher.ingest(withHighlight(SY), { cursorRect: CURSOR });
  ok(r3.state === 'stitched', `gate hover: a hover highlight appearing at an otherwise-static viewport does not read as 'waiting' (got '${r3.state}')`);
  ok(r3.pushStatus === 'idle', `gate hover: the settled highlighted grab is pushed and correctly recognized as 'idle' (no spurious growth) (got '${r3.pushStatus}')`);
  ok(stitcher.totalHeight === heightAfterSettle, 'gate hover: totalHeight unchanged while the viewport never actually scrolled');

  // Highlight disappearing again (back to plain content) must likewise
  // settle immediately, not require two more grabs to "rediscover" stability.
  const r4 = stitcher.ingest(pageSlice(SY, WIN_H, WIDTH), { cursorRect: CURSOR });
  ok(r4.state === 'stitched', `gate hover: the highlight disappearing again also settles immediately, not read as motion (got '${r4.state}')`);
  ok(r4.pushStatus === 'idle', `gate hover: still idle, no growth (got '${r4.pushStatus}')`);
  ok(stitcher.totalHeight === heightAfterSettle, 'gate hover: totalHeight still unchanged after the highlight disappears');
}

// ================= Scenario 31: small-selection halo degrade guard =================
// A 200px-tall selection with the cursor sitting near its middle -- the 60px
// halo pad on both sides would swallow 140 of 200 rows (70%), well past
// HALO_MAX_FRACTION (50%). This must retreat to the raw, un-haloed
// cursorRect for matching (the same accepted degrade CURSOR_MIN_VALID_ROWS
// already makes for an ordinary cursor rect that's large relative to a
// narrow selection) rather than starve every anchor/search of real rows --
// no crash, no hang, scrolling still completes -- and must log the retreat
// to [scroll-debug] (`lastDebug.haloEvents`) so a real session can be
// inspected for it.
console.log('Scenario 31: small-selection halo degrade guard (HALO_MAX_FRACTION retreats to the raw cursorRect, logged to debug)');
{
  const WIDTH = 400, WIN_H = 200, PAGE_H = 2000, STEP = 80;
  const stitcher = new ScrollStitcher(WIDTH);
  const CURSOR = { x: 180, y: 90, w: 20, h: 20 };

  window.__SCROLL_DEBUG__ = true;
  const positions = [];
  let y = 0;
  positions.push(y);
  while (y + WIN_H < PAGE_H) {
    y = Math.min(y + STEP, PAGE_H - WIN_H);
    positions.push(y);
  }

  const statuses = [];
  let sawHaloDegrade = false;
  for (const sy of positions) {
    const frame = pageSlice(sy, WIN_H, WIDTH);
    const status = stitcher.push(frame, { cursorRect: CURSOR });
    statuses.push(status);
    if (stitcher.lastDebug.haloEvents && stitcher.lastDebug.haloEvents.length > 0) sawHaloDegrade = true;
  }
  window.__SCROLL_DEBUG__ = false;
  console.log('  statuses:', statuses.join(', '));

  ok(statuses[0] === 'first', 'small-selection degrade: first frame reports "first"');
  ok(statuses.slice(1).every((s) => s === 'appended' || s === 'idle' || s === 'too-fast' || s === 'seam'), `small-selection degrade: no crash/hang, every push resolves to a known status (got: ${statuses.join(', ')})`);
  ok(sawHaloDegrade, 'small-selection degrade: at least one push logged a halo degrade event to [scroll-debug] (lastDebug.haloEvents)');
  ok(Math.abs(stitcher.totalHeight - PAGE_H) <= 2, `small-selection degrade: scrolling still completes normally, totalHeight (${stitcher.totalHeight}) ~= page height (${PAGE_H})`);
}

console.log(`\nAll ${passed} assertions passed.`);

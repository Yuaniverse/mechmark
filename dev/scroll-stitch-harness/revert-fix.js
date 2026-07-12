'use strict';
const fs = require('fs');
const path = require('path');
const FIXED = 'C:/Users/esp02/AppData/Local/Temp/claude/D--coding-mechmark/f7857c60-3121-4282-a7e5-264ce4377db5/scratchpad/scroll-stitch-fixed.js';
const OUT = 'C:/Users/esp02/AppData/Local/Temp/claude/D--coding-mechmark/f7857c60-3121-4282-a7e5-264ce4377db5/scratchpad/scroll-stitch-original.js';
let src = fs.readFileSync(FIXED, 'utf8');

function mustReplace(hay, from, to) {
  const idx = hay.indexOf(from);
  if (idx === -1) throw new Error('pattern not found:\n' + from.slice(0, 200));
  return hay.slice(0, idx) + to + hay.slice(idx + from.length);
}

// Reverse edit 7 (learnedStationary gate + call site)
src = mustReplace(src,
`      // Volatility learning is gated on a much narrower, reliable signal than
      // "status happens to be idle" — see _maybeLearnVolatility for why a
      // reverse (scroll-back) rollback, which also reports 'idle' but
      // represents a genuine change of scroll position, must NOT be treated
      // as "the user didn't scroll" for learning purposes. \`lastDebug.path\`
      // is always populated (a couple of cheap string writes, independent of
      // the \`_dbg\` debug-detail flag), so this reads it unconditionally.
      const learnedStationary = this.lastDebug.path === 'fast-idle'
        || (this.lastDebug.path === 'forward' && status === 'idle');
      this._maybeLearnVolatility(prevSigs, frameSigs, learnedStationary);
      this._lastFrameSigs = frameSigs;`,
`      this._maybeLearnVolatility(prevSigs, frameSigs, status === 'idle');
      this._lastFrameSigs = frameSigs;`);

// Reverse edit 6 (idleAvg field in lastDebug literal)
src = mustReplace(src,
`        ? { status: null, path: null, cursorRect: null, anchor: null, candidates: null, denseVerify: null, ambiguous: null, volMaskedCols: 0, holeEvents: [], idleAvg: null }`,
`        ? { status: null, path: null, cursorRect: null, anchor: null, candidates: null, denseVerify: null, ambiguous: null, volMaskedCols: 0, holeEvents: [] }`);

// Reverse edit 5 (idleAvg capture in _framesLookIdentical)
src = mustReplace(src,
`    // Whole-frame "nothing changed since last push" fast path — much cheaper
    // than a full anchor search, and the common case while the user pauses.
    // [scroll-debug] The computed average is always recorded into
    // \`lastDebug.idleAvg\` when debugging is on (regardless of pass/fail) so
    // an E2E session can read back exactly how close a real push came to the
    // (deliberately tight — see _idleRowSad) fast-idle bar.
    _framesLookIdentical(prevSigs, curSigs) {
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return false;
      let total = 0;
      for (let y = 0; y < n; y++) total += this._trimmedSigSAD(prevSigs[y], curSigs[y]);
      const avg = total / n;
      if (this._dbg) this.lastDebug.idleAvg = avg;
      return avg < this._idleRowSad * this._volScale;
    }`,
`    // Whole-frame "nothing changed since last push" fast path — much cheaper
    // than a full anchor search, and the common case while the user pauses.
    _framesLookIdentical(prevSigs, curSigs) {
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return false;
      let total = 0;
      for (let y = 0; y < n; y++) total += this._trimmedSigSAD(prevSigs[y], curSigs[y]);
      return total / n < this._idleRowSad * this._volScale;
    }`);

// Reverse edit 4 (the whole _maybeLearnVolatility method + docstring)
const NEW_METHOD_START = `    // Fold this push's frame-to-frame per-column change into the volatility
    // EWMA, but only when the caller (push()) has already established`;
const NEW_METHOD_END_MARK = `      for (let i = 0; i < k; i++) vol[i] = VOL_EWMA_OLD * vol[i] + VOL_EWMA_NEW * d[i];
    }`;
{
  const startIdx = src.indexOf(NEW_METHOD_START);
  if (startIdx === -1) throw new Error('new method start not found');
  const endMarkIdx = src.indexOf(NEW_METHOD_END_MARK, startIdx);
  if (endMarkIdx === -1) throw new Error('new method end not found');
  const endIdx = endMarkIdx + NEW_METHOD_END_MARK.length;
  const OLD_METHOD = `    // Fold this push's frame-to-frame per-column change into the volatility
    // EWMA, but only when this comparison plausibly represents "the user
    // didn't scroll" — otherwise a real scroll (which legitimately changes
    // almost every column) would itself get mistaken for animation and mask
    // out the whole frame.
    //
    // \`statusIsIdle\` (this push's own idle classification) is the obvious
    // signal, but relying on it alone deadlocks: an animated band wide
    // enough to fail the idle fast-path's overall average threshold is
    // exactly the case this feature exists to fix, yet without ANY masking
    // yet learned, that same band also reliably fails dense verification
    // (which has zero trimming tolerance by design), so push() never
    // classifies a paused-but-animated frame as 'idle' in the first place —
    // nothing would ever bootstrap the mask. Instead this also accepts a
    // push as "probably stationary" whenever the *median* per-column diff is
    // small, even if the *mean*/overall pipeline said otherwise: a genuine
    // scroll changes a clear majority of columns (median is large), while a
    // paused frame with only an animated region differing changes a
    // minority (median stays near zero) — and unlike a plain mean, the
    // median isn't dragged over threshold by that minority, so this works
    // even before a single column has been flagged volatile.
    _maybeLearnVolatility(prevSigs, curSigs, statusIsIdle) {
      if (!prevSigs) return;
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return;
      const k = this._k;
      const d = this._volDiff;
      for (let i = 0; i < k; i++) d[i] = 0;
      for (let y = 0; y < n; y++) {
        const p = prevSigs[y], c = curSigs[y];
        for (let i = 0; i < k; i++) d[i] += Math.abs(p[i] - c[i]);
      }
      for (let i = 0; i < k; i++) d[i] /= n;

      // A known cursor rect (this push's or the previous push's) is exact,
      // per-push knowledge — it must not get folded into the learned
      // volatility EWMA (that would mean re-"discovering" via slow EWMA
      // convergence something we're already told outright, and could bleed
      // into masking real content columns the cursor merely happened to
      // pass over once).
      const curCr = this._curCursorRect, prevCr = this._lastCursorRect;
      if (curCr || prevCr) {
        const cols = this._cols;
        for (let i = 0; i < k; i++) {
          const x = cols[i];
          if ((curCr && x >= curCr.x0 && x < curCr.x1) || (prevCr && x >= prevCr.x0 && x < prevCr.x1)) d[i] = 0;
        }
      }

      let looksStationary = statusIsIdle;
      if (!looksStationary) {
        const sorted = this._volSortScratch;
        sorted.set(d);
        sorted.sort();
        looksStationary = sorted[k >> 1] < VOL_STATIONARY_MEDIAN;
      }

      const vol = this._volatility;
      if (looksStationary) {
        for (let i = 0; i < k; i++) vol[i] = VOL_EWMA_OLD * vol[i] + VOL_EWMA_NEW * d[i];
      } else {
        for (let i = 0; i < k; i++) vol[i] *= VOL_DECAY;
      }
    }`;
  src = src.slice(0, startIdx) + OLD_METHOD + src.slice(endIdx);
}

// Reverse edit 3 (_volSortScratch field restore)
src = mustReplace(src,
`      this._volDiff = null;        // Float64Array(k) scratch for _maybeLearnVolatility

      const k = sampleCount(width);
      this._k = k;
      this._cols = sampleColumns(width, k);
      this._volatility = new Float32Array(k);
      this._volDiff = new Float64Array(k);`,
`      this._volDiff = null;        // Float64Array(k) scratch for _maybeLearnVolatility
      this._volSortScratch = null; // Float64Array(k) scratch for the same

      const k = sampleCount(width);
      this._k = k;
      this._cols = sampleColumns(width, k);
      this._volatility = new Float32Array(k);
      this._volDiff = new Float64Array(k);
      this._volSortScratch = new Float64Array(k);`);

// Reverse edit 2 (_idleRowSad computation + comment block)
src = mustReplace(src,
`      this._sameRowSad = kKept * 8;
      this._matchAvgThreshold = this._sameRowSad;       // avg row SAD for an offset to be worth dense-verifying
      this._marginRatio = 1.25;                         // how close to bestScore counts as a "near-tied" alternative offset
      // Whole-frame "nothing changed since last push" fast path (see
      // _framesLookIdentical). A genuinely static capture (no scroll at all)
      // has per-pixel-identical rows -- SAD 0 -- so this only needs to
      // tolerate a blinking text-caret / a handful of sub-pixel rendering
      // jitter samples, NOT "most rows happen to look similar". It must NOT
      // be loose enough to average away a real scroll on a sparse page
      // (mostly-blank rows diluting the few rows that actually changed) --
      // that was exactly the bug: on a sparse antialiased-text page every
      // continuous-scroll push falsely read as idle and totalHeight never
      // grew. Scaled off the raw sample count k (not kKept) so it stays
      // proportionally tiny regardless of trimming: k/8 is "one sample's
      // worth of a real difference, on average, is already too much".
      // Getting this too tight has an acceptable failure mode (a truly
      // static frame just falls through to the full matcher, which finds a
      // perfect 0-score match and still reports idle); getting it too loose
      // silently drops real content, which is why this errs hard toward
      // "tight".
      this._idleRowSad = Math.max(4, k / 8);
      this._uniformRowRange = 10;                        // per-row max-min below this = flat row`,
`      this._sameRowSad = kKept * 8;
      this._matchAvgThreshold = this._sameRowSad;       // avg row SAD for an offset to be worth dense-verifying
      this._marginRatio = 1.25;                         // how close to bestScore counts as a "near-tied" alternative offset
      this._idleRowSad = Math.max(4, kKept * 2);         // tighter: whole-frame "nothing changed"
      this._uniformRowRange = 10;                        // per-row max-min below this = flat row`);

// Reverse edit 1 (VOL_STATIONARY_MEDIAN constant)
src = mustReplace(src,
`  const VOL_MIN_ACTIVE = 8;          // floor of unmasked samples (signature- or dense-side) before masking is abandoned for a push rather than starving the matcher of signal`,
`  const VOL_MIN_ACTIVE = 8;          // floor of unmasked samples (signature- or dense-side) before masking is abandoned for a push rather than starving the matcher of signal
  const VOL_STATIONARY_MEDIAN = 4;   // median per-column frame-to-frame diff below which two consecutive captures are treated as "the page didn't scroll" for volatility-learning purposes — see _maybeLearnVolatility`);

fs.writeFileSync(OUT, src, 'utf8');
console.log('Reverted file written to', OUT, 'length', src.length);

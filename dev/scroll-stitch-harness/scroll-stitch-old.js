// ===== ScrollStitcher (Phase 3: long/scroll screenshot) =====
// Loaded by overlay.html as a plain <script> (no module system, no Node APIs —
// this file must run standalone in the overlay's Chromium renderer). Style
// follows overlay.js: 'use strict', small helpers, comments explain *why*.
//
// The overlay captures the selected region every ~300ms while the user
// manually scrolls the target window underneath it. Each capture is handed to
// push(imageData) as a full frame of the selection. We don't know the scroll
// delta — only the pixels — so we find where the new frame's content lines up
// with the bottom of what we've already stitched (by comparing lightweight
// per-row "signatures" instead of full RGBA rows, which keeps this cheap
// enough to run every 300ms without hitching the overlay).
//
// Public API is unchanged: push(imageData) returns one of
// 'first' | 'appended' | 'idle' | 'too-fast' | 'seam' | 'at-cap', plus
// totalHeight / atCap / assemble() / dispose(). Everything below this line is
// implementation detail the caller does not need to know about.
//
// Robustness notes (why this file is more than a naive row-diff):
//  - A moving mouse cursor (or any small localized change — a lazy-loading
//    thumbnail, a hover animation) baked into the captured frame pollutes a
//    handful of sample columns per row. Row comparisons are done as a
//    "trimmed group score": each row's samples are split into up to 8
//    contiguous groups, and the worst-scoring groups are dropped before
//    summing — a small moving artifact can only ever dominate one or two
//    groups, so it gets discarded rather than inflating the whole row's
//    score. See trimmedSAD() / buildGroupPlan().
//  - Forward-searching for a match is occasionally fooled by a repeating
//    pattern (card grids, table rows) at the cheap 64-sample-per-row
//    signature resolution. A confident forward match is therefore always
//    followed by a denser spot-check (full-width, stride-8 sampling) at a
//    few real rows before it's trusted — see _denseVerify(). Unlike the
//    coarse signature search, this spot-check does NOT use trimmed-group
//    scoring: trimming exists to shrug off a cursor-sized artifact, but the
//    very thing that tells two near-duplicate rows (e.g. two cards' body
//    text) apart is often *also* a small, localized run of samples — a
//    trimmed comparator would discard that discriminating run right along
//    with any cursor pollution and "verify" a wrong-card match anyway.
//    Instead each spot-checked row is scored as a single full-row SAD
//    against a threshold wide enough to absorb a cursor-sized artifact
//    (roughly 3-4 polluted samples) but well below what a genuinely
//    different row (e.g. a neighbouring card's differing content column)
//    produces, and verification only requires 3 of the 4 spot-checked rows
//    to pass — so even the rare row where a cursor artifact does tip a
//    single row over threshold doesn't sink the whole verification.
//  - Scrolling backward (or a wheel rebound) means the new frame's content
//    already exists in the stitched output; a forward search naturally finds
//    nothing. When forward search (or its dense verification) fails, we also
//    try a *reverse* search — does the new frame's top edge match somewhere
//    inside the previously-stitched tail? If so we either recognize the
//    frame as fully-already-stitched (report 'idle', no growth) or append
//    only the genuinely-new overflow past the old tail. See
//    _tryReverseMatch().
//  - A frame that aligns with neither the stitched tail (forward) nor inside
//    it (reverse) isn't necessarily junk — it's often just a fast scroll
//    that jumped clean past any overlap. Rather than dropping it (and
//    everything until a match resumes), it's held in a "pending" side-chain:
//    each further non-matching frame is tried against *pending's own* tail,
//    and the moment one confirms (a genuine forward match), the whole
//    pending chain is flushed onto the main image as a single seam. This
//    keeps every row that was actually captured; only the untaken gap
//    between the old main tail and the pending chain's start is ever lost.
//    See _pushAgainstPending() / _flushPending().
//  - A carousel/video/GIF occupying a fixed screen region changes on every
//    capture whether or not the user is scrolling, which otherwise reads as
//    either a false "nothing lines up" (too-fast) or a false seam. Whenever
//    two consecutive captures otherwise look like the user paused (see
//    _maybeLearnVolatility for exactly what counts), each sample column's
//    frame-to-frame delta is folded into a per-column EWMA "volatility"
//    score; columns whose score climbs past a threshold are masked out of
//    every subsequent comparison (coarse signature search, dense verify, the
//    idle fast-path) until they quiet back down. See _refreshVolatilityMasks().
//
// Known remaining limitations (accepted trade-offs, not bugs):
//  - A sticky header/footer that stays fixed while the page scrolls behind it
//    will get baked into the stitched image repeatedly (we have no notion of
//    "this row belongs to a fixed layer").
//  - Volatility masking can only tolerate an animated region up to half of
//    the sampled columns (see _refreshVolatilityMasks) — beyond that the
//    guard deliberately backs off rather than blinding the matcher
//    completely, so a full-bleed video/animation still degrades to the old
//    behaviour (matching can stall in 'too-fast'/pending churn until the
//    animation stops or scrolling resumes it past the affected region).
//  - Horizontal scrolling is not supported.
(() => {
  'use strict';

  // ---- Tunables ----
  const MAX_HEIGHT = 16000;      // device px; hard cap on the stitched image height
  const SIG_SAMPLES = 64;        // K: sample points per row signature
  const MARGIN_LEFT = 8;         // avoid focus-ring pixels at the selection's left edge
  const MARGIN_RIGHT = 32;       // avoid a scrollbar thumb at the selection's right edge
  const ANCHOR_ROWS = 48;        // A: rows of already-stitched tail used to search for the new frame
  const DENSE_STRIDE = 8;        // full-width sampling stride for dense match verification
  const DENSE_VERIFY_ROWS = 4;   // V: how many rows to spot-check with dense sampling
  const GROUP_COUNT_MAX = 8;     // G: trimmed-score group count at full sample resolution
  const MAX_DENSE_CANDIDATES = 8; // cap on how many near-tied signature offsets get dense-verified per search
  const PENDING_STRIKE_AT = 2;   // consecutive pending-tail mismatches before the pending chain is abandoned and restarted

  // Volatility (animated-region) tolerance tunables — see _refreshVolatilityMasks
  // and _maybeLearnVolatility for how these are used.
  const VOLATILE_THRESHOLD = 8;      // EWMA'd per-column avg abs diff (0-255 grayscale) above which a sample column is treated as animating rather than real, position-dependent page content
  const VOL_EWMA_OLD = 0.6;          // weight kept from the running EWMA on each learning observation
  const VOL_EWMA_NEW = 0.4;          // weight given to the newly observed per-column diff
  const VOL_DECAY = 0.98;            // per-push multiplicative decay applied on every push that ISN'T a learning observation, so a mis-flagged column can recover
  const VOL_MIN_ACTIVE = 8;          // floor of unmasked samples (signature- or dense-side) before masking is abandoned for a push rather than starving the matcher of signal
  const VOL_STATIONARY_MEDIAN = 4;   // median per-column frame-to-frame diff below which two consecutive captures are treated as "the page didn't scroll" for volatility-learning purposes — see _maybeLearnVolatility

  // Split `len` sample indices into up to GROUP_COUNT_MAX contiguous groups
  // and decide how many of the worst-scoring groups get dropped when scoring
  // a row pair. Degrades gracefully as len shrinks (narrow selections, or the
  // coarse dense-sampling row) so there's always at least a handful of groups
  // left un-dropped, never an all-or-nothing trim.
  function buildGroupPlan(len) {
    const G = Math.max(1, Math.min(GROUP_COUNT_MAX, len));
    const dropCount = Math.floor(G / 4); // 25% of groups, e.g. 2 of 8 at full res
    const base = Math.floor(len / G);
    const rem = len % G;
    const ranges = [];
    let idx = 0;
    for (let g = 0; g < G; g++) {
      const size = base + (g < rem ? 1 : 0);
      ranges.push([idx, idx + size]);
      idx += size;
    }
    // Nominal "surviving sample count" used only to scale SAD thresholds —
    // the actual dropped groups vary call-to-call (whichever score highest),
    // but this gives a stable expected magnitude to compare sums against.
    const kKept = Math.round(len * (G - dropCount) / G);
    return { ranges, dropCount, kKept };
  }

  // Trimmed group SAD between two same-length sample rows: sum of per-group
  // absolute differences, with the worst `dropCount` groups discarded before
  // summing. `scratch` is a caller-owned Float64Array sized to ranges.length,
  // reused across calls to avoid per-row allocation in hot search loops.
  // Falls back to a plain full-row SAD when dropCount is 0 (degrades to the
  // pre-trimming behaviour for very narrow/coarse inputs).
  //
  // `mask`, if given (a Uint8Array of the same length as a row, 1 = active),
  // excludes flagged-volatile sample columns from every sum entirely (see
  // _refreshVolatilityMasks) — an animated region contributes nothing to
  // either the group scores or the drop decision, rather than reliably
  // winning the "worst group" slot and eating into the trim budget that
  // would otherwise protect against a cursor-sized artifact. Left `null`
  // (the common case, no animation detected) this is identical to the
  // original unmasked behaviour with no extra per-element branching cost.
  //
  // This runs tens of thousands of times per push() (once per anchor-row x
  // candidate-offset pair scanned by _searchOffset before early-exit kicks
  // in), so the group-drop step is a linear top-k scan rather than a full
  // sort: dropCount is always tiny (<=2 of at most 8 groups at the current
  // tunables), so repeatedly picking the current max out of G<=8 values is
  // fewer comparisons in practice than an 8-element sort, and — unlike
  // scratch.sort() — never allocates/dispatches a sort implementation.
  function trimmedSAD(a, b, ranges, dropCount, scratch, mask) {
    const G = ranges.length;
    if (dropCount <= 0) {
      let s = 0;
      if (!mask) {
        for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
      } else {
        for (let i = 0; i < a.length; i++) if (mask[i]) s += Math.abs(a[i] - b[i]);
      }
      return s;
    }
    let total = 0;
    for (let g = 0; g < G; g++) {
      const r = ranges[g];
      let s = 0;
      if (!mask) {
        for (let i = r[0]; i < r[1]; i++) s += Math.abs(a[i] - b[i]);
      } else {
        for (let i = r[0]; i < r[1]; i++) if (mask[i]) s += Math.abs(a[i] - b[i]);
      }
      scratch[g] = s;
      total += s;
    }
    for (let d = 0; d < dropCount; d++) {
      let maxIdx = 0, maxVal = scratch[0];
      for (let g = 1; g < G; g++) {
        if (scratch[g] > maxVal) { maxVal = scratch[g]; maxIdx = g; }
      }
      total -= maxVal;
      scratch[maxIdx] = -Infinity; // exclude from the remaining drop rounds
    }
    return total;
  }

  // How many sample columns to use, and where, for a given selection width.
  // Degrades gracefully for narrow selections instead of crashing or sampling
  // out of bounds.
  function sampleCount(width) {
    let usable = width - MARGIN_LEFT - MARGIN_RIGHT;
    if (usable < 8) usable = width; // margins don't fit a narrow selection — use full width
    return Math.max(4, Math.min(SIG_SAMPLES, usable));
  }

  function sampleColumns(width, k) {
    let lo = MARGIN_LEFT, hi = width - MARGIN_RIGHT;
    if (hi - lo < k) { lo = 0; hi = width; } // too narrow for margins — fall back to full span
    hi = Math.max(hi, lo + 1);
    const cols = new Int32Array(k);
    for (let i = 0; i < k; i++) {
      const t = k === 1 ? 0 : i / (k - 1);
      let x = Math.round(lo + t * (hi - lo - 1));
      if (x < 0) x = 0;
      if (x > width - 1) x = width - 1;
      cols[i] = x;
    }
    return cols;
  }

  class ScrollStitcher {
    constructor(width) {
      if (!width || width <= 0) throw new Error('ScrollStitcher: width must be > 0');
      this._width = width;
      this._chunks = [];       // { data: Uint8ClampedArray, height } — stitched RGBA row runs
      this._totalHeight = 0;
      this._atCap = false;
      this._lastFrameSigs = null; // row signatures of the most recent pushed frame
      this._lastFrameH = 0;       // height of the most recent pushed frame — used as a "typical frame size" reference by assemble()'s pending-flush-or-drop decision

      // Signatures + full pixel buffer of the last frame whose bottom row IS
      // the stitched output's bottom row (updated on first/appended/seam and
      // confident-idle pushes, NOT on 'too-fast'). The anchor must come from
      // here, not from _lastFrameSigs: after a too-fast push the last frame
      // was never appended, and matching against it would silently stitch
      // over the gap. _tailPixels backs the dense verification step and the
      // reverse (back-scroll) search — kept as a full RGBA copy (one frame's
      // worth, a few MB) rather than re-deriving it from the chunk list,
      // which may have been sliced/truncated at the MAX_HEIGHT cap.
      this._tailSigs = null;
      this._tailPixels = null;

      // A frame that fails to align with the main stitched tail (forward or
      // reverse) is held here instead of being dropped outright — see the
      // file-level comment on pending chain-linking. Shape:
      //   { chunks: [{data, height}, ...], totalH, tailSigs, tailPixels }
      // `chunks` accumulates only the genuinely-new rows of each frame that
      // successfully chained onto the previous pending tail (the very first
      // chunk is the whole starting frame); `tailSigs`/`tailPixels` mirror
      // the main image's own tail bookkeeping, scoped to the pending chain.
      this._pending = null;
      this._pendingStrike = 0; // consecutive pending-tail mismatches; reset on every successful chain link or replacement

      // Per-sample-column EWMA of frame-to-frame change, used to detect and
      // mask out animated regions (carousels, video, GIFs) that would
      // otherwise pollute every comparison below. See
      // _refreshVolatilityMasks / _maybeLearnVolatility.
      this._volatility = null; // Float32Array(k), allocated below once k is known
      this._volMask = null;        // Uint8Array(k) | null — null means "no masking needed this push"
      this._volActiveK = 0;
      this._volScale = 1;
      this._denseVolMask = null;   // Uint8Array(denseLen) | null — nearest-neighbour projection of _volMask onto dense sample indices
      this._denseVolScale = 1;
      this._volDiff = null;        // Float64Array(k) scratch for _maybeLearnVolatility
      this._volSortScratch = null; // Float64Array(k) scratch for the same

      const k = sampleCount(width);
      this._k = k;
      this._cols = sampleColumns(width, k);
      this._volatility = new Float32Array(k);
      this._volDiff = new Float64Array(k);
      this._volSortScratch = new Float64Array(k);

      const sigPlan = buildGroupPlan(k);
      this._sigGroupRanges = sigPlan.ranges;
      this._sigDropCount = sigPlan.dropCount;
      this._sigGroupScratch = new Float64Array(sigPlan.ranges.length);
      const kKept = sigPlan.kKept;
      this._kKept = kKept;

      // Dense verification deliberately does NOT use the trimmed-group
      // scoring the signature search relies on (see the file-level comment
      // for why: trimming a near-duplicate row's few discriminating samples
      // right along with cursor pollution defeats the whole point of the
      // spot-check). Instead it's a single plain full-row SAD per spot-check
      // row, judged against a threshold wide enough to absorb a handful of
      // cursor-polluted samples (roughly DENSE_STRIDE-spaced, so a
      // cursor-sized artifact only ever touches 3-4 of them) but tight
      // enough to reject a row whose difference comes from real, different
      // content (e.g. a neighbouring card's body text) — see _denseVerify().
      const denseLen = Math.max(1, Math.ceil(width / DENSE_STRIDE));
      this._denseLen = denseLen;
      this._denseMatchThreshold = Math.max(60, denseLen * 4);

      // A single "SAD < this = same row" threshold, scaled to however many
      // samples survive trimming (kKept, not the raw K=64), per spec. Reused,
      // at different multiples, for row-match / frame-idle / anchor-
      // uniformity decisions below.
      this._sameRowSad = kKept * 8;
      this._matchAvgThreshold = this._sameRowSad;       // avg row SAD for an offset to be worth dense-verifying
      this._marginRatio = 1.25;                         // how close to bestScore counts as a "near-tied" alternative offset
      this._idleRowSad = Math.max(4, kKept * 2);         // tighter: whole-frame "nothing changed"
      this._uniformRowRange = 10;                        // per-row max-min below this = flat row
      this._uniformInterRowSad = this._sameRowSad / 2;    // rows-are-alike-to-each-other threshold
    }

    get totalHeight() { return this._totalHeight; }
    get atCap() { return this._atCap; }

    // Per-row lightweight signature: K grayscale samples across the row,
    // avoiding the left focus-ring / right scrollbar margins.
    _computeRowSignatures(data, height) {
      const { _cols: cols, _k: k, _width: width } = this;
      const sigs = new Array(height);
      for (let y = 0; y < height; y++) {
        const row = new Uint8ClampedArray(k);
        const rowBase = y * width * 4;
        for (let i = 0; i < k; i++) {
          const p = rowBase + cols[i] * 4;
          row[i] = (data[p] + 2 * data[p + 1] + data[p + 2]) >> 2;
        }
        sigs[y] = row;
      }
      return sigs;
    }

    _refreshVolatilityMasks() {
      const k = this._k;
      const vol = this._volatility;
      let volCount = 0;
      for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) volCount++;
      if (volCount === 0) {
        this._volMask = null; this._volActiveK = k; this._volScale = 1;
        this._denseVolMask = null; this._denseVolScale = 1;
        return;
      }
      const mask = new Uint8Array(k).fill(1);
      if (volCount > k / 2) {
        const idx = [];
        for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) idx.push(i);
        idx.sort((a, b) => vol[b] - vol[a]);
        const cap = Math.floor(k / 2);
        for (let j = 0; j < cap; j++) mask[idx[j]] = 0;
      } else {
        for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) mask[i] = 0;
      }
      let activeK = 0;
      for (let i = 0; i < k; i++) if (mask[i]) activeK++;
      if (activeK < VOL_MIN_ACTIVE) {
        this._volMask = null; this._volActiveK = k; this._volScale = 1;
        this._denseVolMask = null; this._denseVolScale = 1;
        return;
      }
      this._volMask = mask;
      this._volActiveK = activeK;
      this._volScale = activeK / k;

      const denseLen = this._denseLen;
      const cols = this._cols;
      const denseMask = new Uint8Array(denseLen);
      let ci = 0;
      for (let j = 0; j < denseLen; j++) {
        const x = j * DENSE_STRIDE;
        while (ci < cols.length - 1 && Math.abs(cols[ci + 1] - x) <= Math.abs(cols[ci] - x)) ci++;
        denseMask[j] = mask[ci];
      }
      let denseActive = 0;
      for (let j = 0; j < denseLen; j++) if (denseMask[j]) denseActive++;
      if (denseActive < VOL_MIN_ACTIVE) {
        this._denseVolMask = null; this._denseVolScale = 1;
      } else {
        this._denseVolMask = denseMask;
        this._denseVolScale = denseActive / denseLen;
      }
    }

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
    }

    _trimmedSigSAD(a, b) {
      return trimmedSAD(a, b, this._sigGroupRanges, this._sigDropCount, this._sigGroupScratch, this._volMask);
    }

    _denseSAD(a, b) {
      const mask = this._denseVolMask;
      let s = 0;
      if (!mask) {
        for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
      } else {
        for (let i = 0; i < a.length; i++) if (mask[i]) s += Math.abs(a[i] - b[i]);
      }
      return s;
    }

    _framesLookIdentical(prevSigs, curSigs) {
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return false;
      let total = 0;
      for (let y = 0; y < n; y++) total += this._trimmedSigSAD(prevSigs[y], curSigs[y]);
      return total / n < this._idleRowSad * this._volScale;
    }

    _isUniform(rows) {
      const mask = this._volMask;
      let maxRange = 0;
      for (const r of rows) {
        let mn = 255, mx = 0;
        for (let i = 0; i < r.length; i++) {
          if (mask && !mask[i]) continue;
          const v = r[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        const range = mx - mn;
        if (range > maxRange) maxRange = range;
      }
      if (maxRange > this._uniformRowRange) return false;
      if (rows.length < 2) return true;
      let inter = 0;
      for (let i = 1; i < rows.length; i++) inter += this._trimmedSigSAD(rows[i - 1], rows[i]);
      return inter / (rows.length - 1) < this._uniformInterRowSad * this._volScale;
    }

    _buildAnchorGeneric(sigs, srcH, fromTop) {
      if (!sigs || srcH < 1) return 'idle';
      let a = Math.min(ANCHOR_ROWS, srcH);
      for (;;) {
        const anchor = fromTop ? sigs.slice(0, a) : sigs.slice(srcH - a, srcH);
        if (!this._isUniform(anchor)) return anchor;
        if (a >= srcH) return 'idle'; // even the whole array is flat — nothing to key on
        a = Math.min(srcH, a * 2);
      }
    }

    _buildAnchor() {
      return this._tailSigs ? this._buildAnchorGeneric(this._tailSigs, this._tailSigs.length, false) : 'idle';
    }

    _searchOffset(anchorSigs, haySigs, hayH) {
      const A = anchorSigs.length;
      const maxS = hayH - A;
      if (maxS < 0) return null;
      const scores = new Float64Array(maxS + 1);
      let bestScore = Infinity, bestS = -1;
      for (let s = 0; s <= maxS; s++) {
        let score = 0;
        for (let i = 0; i < A; i++) {
          score += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
          if (score >= bestScore) break; // can't win this candidate — stop early
        }
        scores[s] = score;
        if (score < bestScore) { bestScore = score; bestS = s; }
      }
      const gap = Math.max(8, A >> 1);
      const marginThreshold = bestScore * this._marginRatio + 1;
      const candidates = [];
      for (let s = 0; s <= maxS; s++) {
        if (Math.abs(s - bestS) < gap) continue;
        let full = scores[s];
        if (full < marginThreshold) {
          full = 0;
          for (let i = 0; i < A; i++) full += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
          if (full < marginThreshold) candidates.push({ s, score: full });
        }
      }
      candidates.sort((a, b) => a.score - b.score);
      return { bestS, bestScore, candidates };
    }

    _denseSampleRow(data, rowBaseBytes, width) {
      const len = this._denseLen;
      const out = new Uint8ClampedArray(len);
      let x = 0;
      for (let i = 0; i < len; i++) {
        const xx = x < width ? x : width - 1;
        const p = rowBaseBytes + xx * 4;
        out[i] = (data[p] + 2 * data[p + 1] + data[p + 2]) >> 2;
        x += DENSE_STRIDE;
      }
      return out;
    }

    _denseVerify(pixelsA, yA, pixelsB, yB, count, width) {
      if (count <= 0) return true;
      const V = Math.min(DENSE_VERIFY_ROWS, count);
      const threshold = this._denseMatchThreshold * this._denseVolScale;
      let passes = 0;
      for (let i = 0; i < V; i++) {
        const j = V === 1 ? 0 : Math.round(i * (count - 1) / (V - 1));
        const rowA = this._denseSampleRow(pixelsA, (yA + j) * width * 4, width);
        const rowB = this._denseSampleRow(pixelsB, (yB + j) * width * 4, width);
        const sad = this._denseSAD(rowA, rowB);
        if (sad < threshold) passes++;
      }
      return passes >= Math.ceil(V * 0.75);
    }

    _confidentMatch(anchorSigs, haySigs, hayH, denseA, denseYA, denseB, denseYB, width) {
      const search = this._searchOffset(anchorSigs, haySigs, hayH);
      if (!search) return null;
      const A = anchorSigs.length;
      const shortlist = [{ s: search.bestS, score: search.bestScore }, ...search.candidates]
        .filter((c) => c.score / A < this._matchAvgThreshold * this._volScale)
        .sort((a, b) => a.score - b.score)
        .slice(0, MAX_DENSE_CANDIDATES);
      for (const cand of shortlist) {
        const denseOK = this._denseVerify(denseA, denseYA(cand.s), denseB, denseYB(cand.s), A, width);
        if (denseOK) return { bestS: cand.s, A };
      }
      return null;
    }

    _tryReverseMatch(frameSigs, data, frameH, width) {
      const tailSigs = this._tailSigs;
      if (!tailSigs) return null;
      const tailLen = tailSigs.length;
      const tailTopAnchor = this._buildAnchorGeneric(tailSigs, tailLen, true);
      if (tailTopAnchor === 'idle') return null;
      const Ad = tailTopAnchor.length;
      if (Ad > frameH) return null;
      const match = this._confidentMatch(
        tailTopAnchor, frameSigs, frameH,
        this._tailPixels, () => 0,
        data, (bestS) => bestS,
        width,
      );
      if (!match) return null;
      const sFrame = match.bestS; // rows scrolled back; frame[sFrame] === tail[0]
      const frameBottomInTail = frameH - sFrame;
      if (frameBottomInTail <= tailLen) return { rollback: true };
      return { overflow: frameBottomInTail - tailLen };
    }

    _appendRows(dataView, height, statusIfOk) {
      if (height <= 0) return 'idle';
      let addHeight = height;
      let hitCap = false;
      if (this._totalHeight + addHeight > MAX_HEIGHT) {
        addHeight = MAX_HEIGHT - this._totalHeight;
        hitCap = true;
      }
      if (addHeight <= 0) { this._atCap = true; return 'at-cap'; }
      const rowBytes = this._width * 4;
      const copy = addHeight === height ? dataView.slice() : dataView.slice(0, addHeight * rowBytes);
      this._chunks.push({ data: copy, height: addHeight });
      this._totalHeight += addHeight;
      if (hitCap) { this._atCap = true; return 'at-cap'; }
      return statusIfOk;
    }

    _makePendingBlock(data, frameH, frameSigs) {
      return {
        chunks: [{ data: data.slice(), height: frameH }],
        totalH: frameH,
        tailSigs: frameSigs,
        tailPixels: data.slice(),
      };
    }

    _flushPending() {
      const pending = this._pending;
      let status = 'seam';
      for (const chunk of pending.chunks) {
        const r = this._appendRows(chunk.data, chunk.height, 'seam');
        if (r === 'at-cap') { status = 'at-cap'; break; }
      }
      this._tailSigs = pending.tailSigs;
      this._tailPixels = pending.tailPixels;
      this._pending = null;
      this._pendingStrike = 0;
      return status;
    }

    _discardPending() {
      this._pending = null;
      this._pendingStrike = 0;
    }

    _pushAgainstPending(frameSigs, data, frameH, width) {
      if (!this._pending) {
        this._pending = this._makePendingBlock(data, frameH, frameSigs);
        this._pendingStrike = 0;
        return 'too-fast';
      }

      const pending = this._pending;
      const anchor = this._buildAnchorGeneric(pending.tailSigs, pending.tailSigs.length, false);
      const match = anchor === 'idle' ? null : this._confidentMatch(
        anchor, frameSigs, frameH,
        pending.tailPixels, () => pending.tailSigs.length - anchor.length,
        data, (bestS) => bestS,
        width,
      );

      if (match) {
        const newStart = match.bestS + match.A;
        if (newStart >= frameH) return 'too-fast';
        const rowBytes = width * 4;
        const newRows = data.subarray(newStart * rowBytes, frameH * rowBytes);
        pending.chunks.push({ data: newRows.slice(), height: frameH - newStart });
        pending.totalH += frameH - newStart;
        pending.tailSigs = frameSigs;
        pending.tailPixels = data.slice();
        return this._flushPending();
      }

      this._pendingStrike++;
      if (this._pendingStrike >= PENDING_STRIKE_AT) {
        this._pending = this._makePendingBlock(data, frameH, frameSigs);
        this._pendingStrike = 0;
      }
      return 'too-fast';
    }

    _pushAgainstTail(frameSigs, data, frameH, width) {
      const anchor = this._buildAnchor();
      let match = null;
      if (anchor !== 'idle') {
        const tailStartY = this._tailSigs.length - anchor.length;
        match = this._confidentMatch(
          anchor, frameSigs, frameH,
          this._tailPixels, () => tailStartY,
          data, (bestS) => bestS,
          width,
        );
      }

      if (match) {
        this._discardPending();
        const newStart = match.bestS + match.A;
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
        if (newStart >= frameH) return 'idle';
        const rowBytes = width * 4;
        const newRows = data.subarray(newStart * rowBytes, frameH * rowBytes);
        return this._appendRows(newRows, frameH - newStart, 'appended');
      }

      const reverse = this._tryReverseMatch(frameSigs, data, frameH, width);
      if (reverse) {
        this._discardPending();
        if (reverse.rollback) {
          return 'idle';
        }
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
        const rowBytes = width * 4;
        const startRow = frameH - reverse.overflow;
        const newRows = data.subarray(startRow * rowBytes, frameH * rowBytes);
        return this._appendRows(newRows, reverse.overflow, 'appended');
      }

      return this._pushAgainstPending(frameSigs, data, frameH, width);
    }

    push(imageData) {
      if (this._atCap) return 'at-cap';
      const { data, width, height: frameH } = imageData;
      if (width !== this._width) throw new Error('ScrollStitcher: frame width does not match session width');

      this._refreshVolatilityMasks();

      const frameSigs = this._computeRowSignatures(data, frameH);
      const prevSigs = this._lastFrameSigs;

      let status;
      if (prevSigs && this._framesLookIdentical(prevSigs, frameSigs)) {
        status = 'idle';
      } else if (this._chunks.length === 0) {
        status = this._appendRows(data, frameH, 'first');
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
      } else {
        status = this._pushAgainstTail(frameSigs, data, frameH, width);
      }

      this._maybeLearnVolatility(prevSigs, frameSigs, status === 'idle');
      this._lastFrameSigs = frameSigs;
      this._lastFrameH = frameH;
      return status;
    }

    assemble() {
      if (this._pending) {
        const minFlushH = (this._lastFrameH || 0) / 4;
        if (this._pending.totalH >= minFlushH) {
          this._flushPending();
        } else {
          this._pending = null;
          this._pendingStrike = 0;
        }
      }
      if (this._chunks.length === 0) return null;
      const canvas = document.createElement('canvas');
      canvas.width = this._width;
      canvas.height = this._totalHeight;
      const ctx = canvas.getContext('2d');
      let y = 0;
      for (const chunk of this._chunks) {
        const imgData = new ImageData(chunk.data, this._width, chunk.height);
        ctx.putImageData(imgData, 0, y);
        y += chunk.height;
      }
      return canvas;
    }

    dispose() {
      this._chunks.length = 0;
      this._lastFrameSigs = null;
      this._tailSigs = null;
      this._tailPixels = null;
      this._pending = null;
      this._pendingStrike = 0;
    }
  }

  window.ScrollStitcher = ScrollStitcher;
})();

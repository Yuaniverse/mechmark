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
// Public API: push(imageData, opts) returns one of
// 'first' | 'appended' | 'idle' | 'too-fast' | 'seam' | 'at-cap', plus
// totalHeight / atCap / assemble() / dispose(). `opts` is optional; the only
// recognized field is `opts.cursorRect = {x, y, w, h}` (frame-pixel
// coordinates, may be partially out of bounds, may be null/undefined when the
// cursor isn't known or isn't over the captured region this frame) — see the
// "known cursor rect" note below. Everything else below this line is
// implementation detail the caller does not need to know about.
//
// FR-STABLE-GATE: ingest(imageData, opts) is the RECOMMENDED entry point for
// a live capture loop (overlay.js uses this, not push() directly) — it gates
// every frame through a stable-frame check (two consecutive grabs must read
// as pixel-identical) before ever calling push(), so a frame captured
// mid-scroll/mid-transition is dropped outright rather than offered to the
// matcher at all. Returns `{ state: 'waiting'|'stitched'|'gap', totalHeight,
// pushStatus, stalled, waitStreak }` — see ingest()'s own doc comment below
// for the full contract. push() itself is unchanged and remains fully
// supported for direct callers (e.g. this file's own test harness, which
// simulates a pre-gating capture stream) — see the "FR-STABLE-GATE:
// stable-frame gating" section above push()'s definition for the rationale.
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
//  - A sparse page (mostly blank, with a handful of thin content rows — a
//    long plain-text email is the motivating case) can fool dense
//    verification if the spot-checked rows happen to land on blank rows: a
//    wrong vertical offset scores a perfect match when every sampled row on
//    both sides is blank. Dense verification therefore spot-checks the rows
//    with the highest per-row "information score" (sample max-min range)
//    within the anchor, not evenly-spaced rows — see _selectInfoRowOffsets().
//    An anchor that can't find enough informative rows (mostly/all blank) is
//    grown (see _buildAnchorGeneric) until it can, or — if even the whole
//    available tail is too blank — treated as unmatchable for this push
//    (idle/too-fast/pending, never a low-confidence guess). Any push where
//    two or more candidate offsets both pass this content-aware verification
//    is treated as genuinely ambiguous (most likely truly periodic content)
//    and also falls through to no-match rather than picking one arbitrarily.
//  - A known, exact cursor location (opts.cursorRect, passed in per push by a
//    caller that overlays or otherwise knows where the OS cursor was drawn
//    into the captured frame — e.g. a getDisplayMedia capture path, unlike
//    desktopCapturer which excludes the cursor) is excluded from every
//    comparison rather than relied upon to be small enough for the trimmed/
//    volatility tolerances to shrug off: rows whose index falls inside the
//    rect are skipped entirely in the anchor scan and dense verification
//    (score renormalized by however many row-pairs actually got compared,
//    with a floor below which an offset isn't trusted at all), and sample
//    columns inside the rect's x-range are folded into the same per-push
//    masking as volatility (but never fed into the learned volatility EWMA
//    itself — this is exact, per-push knowledge, not something that needs
//    learning). See clampCursorRect / the cursorRect-aware branches of
//    _searchOffset, _denseVerify, _selectInfoRowOffsets, _refreshVolatilityMasks.
//    Rows freshly appended (or already stitched) that the cursor rect
//    overlapped are remembered as open "holes"; every push after that whose
//    visible frame range covers a hole's rows without the CURRENT push's own
//    cursor rect covering them again copies the clean pixels in and closes
//    the hole — see _healHoles(). A hole with no later un-occluded look at
//    those rows before assemble() is called is simply left as-is (still
//    showing the cursor) — an accepted degradation, not a bug.
//    _healHoles() is only ever worth trying on a push whose frame bottom is
//    KNOWN to equal the stitched output's bottom — otherwise the frame-row
//    <-> stitched-row mapping it relies on is meaningless. This is tracked
//    across pushes as `_tailAligned` (see push()'s bottom section): true for
//    first/appended/seam/a confident forward-idle/a reverse-overflow-append,
//    false for too-fast/pending/reverse-rollback, and CARRIED OVER UNCHANGED
//    across a fast-idle push (the frame didn't change, so neither does the
//    alignment fact) — this last part matters because otherwise only the
//    single fast-idle push immediately after an append would ever get a
//    healing attempt, and every idle poll after that (while the user reads,
//    say) would silently skip healing even though the mapping is still
//    perfectly valid.
//  - A hover highlight (a list/table row recoloring under the pointer) or a
//    tooltip (a small box that pops up near, not under, the pointer) is real
//    captured content that legitimately appears and disappears between
//    otherwise-identical frames as the user's cursor sits still or drifts by
//    a few px while scrolling — it is NOT cursor pixels, so the exact
//    cursorRect above does not cover it, yet it is exactly as unreliable a
//    positional cue as the cursor itself: only two consecutive grabs need to
//    agree for the FR-STABLE-GATE stability check to accept a frame carrying
//    it (a hover state that's simply been steady for 2 grabs reads as
//    "settled"), so it reaches push()'s matcher despite never existing in
//    whichever OTHER frame it's being matched/compared against, and a row
//    that differs for a reason with nothing to do with scroll position can
//    tip an anchor's score, a dense-verify spot-check, or the fast-idle
//    comparator just as a much-larger cursor artifact would. The fix is a
//    match-time-only "halo": HALO_VERTICAL_PAD-expand a known cursorRect
//    vertically (not horizontally — a hover/tooltip artifact's x-extent is
//    unpredictable, so whole-row exclusion is used instead of guessing a
//    column band) before it's used for any match-time row exclusion —
//    anchor building, the coarse signature search and its near-tie re-score,
//    dense verification, the ghosting-band re-verification guard, and (newly
//    — this comparator previously excluded no rows at all) the fast-idle/
//    gate-stability comparator. The halo never touches an output pixel and
//    is never used for hole registration/occlusion or the per-column
//    volatility mask, which keep using the exact cursorRect on purpose — see
//    haloRowBand / _haloForMatch and the "match-time cursor halo" note above
//    their definitions for the full rationale, including the small-selection
//    degrade guard (HALO_MAX_FRACTION) that retreats to the raw cursorRect
//    rather than starve an already-narrow selection of any usable rows.
//  - A frame that fails to align with the main stitched tail at all — not
//    just too-fast/pending noise, but also a frame that genuinely DOES
//    overlap the tail's ending rows but couldn't clear the (deliberately
//    strict, growable) anchor's evidence bar (e.g. the overlap sits inside a
//    large blank band) — used to get appended in full once a LATER frame
//    confirmed the pending chain, duplicating whatever of the pending
//    block's own top rows actually already exist in the stitched tail. Before
//    flushing, _flushPending() now tries a deliberately RELAXED overlap
//    search (see _buildRelaxedTailAnchor / _computePendingOverlapTrim): no
//    informative-row or uniformity requirement, no ambiguity veto — a
//    signature-level score alone (ties broken toward the LARGEST overlap, the
//    most conservative de-duplication) decides whether to skip that many rows
//    off the front of the pending chain before appending it. Finding no
//    confident-enough overlap leaves the old append-everything behaviour
//    untouched — this is a targeted fix for a confirmed duplicate-content bug,
//    not a general substitute for the strict anchor used everywhere else.
//
// Known remaining limitations (accepted trade-offs, not bugs):
//  - Fixed chrome touching the TOP/BOTTOM edge is detected on the first real
//    scroll and separated from the moving content (kept once in assemble()).
//    A floating sticky element in the MIDDLE of the capture is still just
//    ordinary page pixels and can therefore repeat.
//  - Volatility masking can only tolerate an animated region up to half of
//    the sampled columns (see _refreshVolatilityMasks) — beyond that the
//    guard deliberately backs off rather than blinding the matcher
//    completely, so a full-bleed video/animation still degrades to the old
//    behaviour (matching can stall in 'too-fast'/pending churn until the
//    animation stops or scrolling resumes it past the affected region).
//  - Horizontal scrolling is not supported.
//  - A hole is only ever healed by a LATER push whose visible frame range
//    covers its rows outside that push's own cursor rect — assemble() does
//    not otherwise try to synthesize or infer missing pixels, and open holes
//    are capped at MAX_HOLES (oldest dropped first) so a very long session
//    with cursor movement that never revisits some rows can't grow this
//    bookkeeping unboundedly.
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

  // Re-localization ("revisit") tunables — see _tryRelocalize and the
  // class-level comment on the deep-scroll-back duplicate-content fix.
  // RELOC_COARSE_SLACK: the coarse full-image pre-filter (_relocCoarseScan)
  // deliberately uses far fewer samples per row (_miniIdx, up to 8 instead
  // of the full K/kKept-sample trimmed comparison) so it stays cheap even
  // across a many-thousand-row image; that coarseness needs a looser
  // pass/fail bar than the exact per-row threshold it's derived from, scaled
  // by this multiplier, so a real match's noisier coarse score still clears
  // it. Being too loose here only costs a few more (bounded, see
  // RELOC_COARSE_MAX_HITS) exact re-scores below, never a wrong answer — the
  // exact refine + dense verify steps are what actually decide correctness.
  const RELOC_COARSE_SLACK = 3;
  // Cap on how many coarse-filter survivors get the expensive EXACT
  // per-row score (_scoreOffsetFull, reusing the same scorer the ordinary
  // forward/reverse search already uses) — bounds the refine step's cost to
  // a small constant even across a large blank/repetitive region that would
  // otherwise pass the loose coarse bar at many offsets.
  const RELOC_COARSE_MAX_HITS = 64;
  // Floor (in rows) on the "prefer the last known revisit position first"
  // search window (see _tryRelocalize) — scaled up from this floor by a
  // multiple of the current frame's own height so a deliberately large
  // capture region still gets a proportionally wide first-look window,
  // without ever searching a window so narrow that ordinary continued
  // reading/reviewing (which moves the viewport by less than one frame
  // height per settle) would miss its own immediate neighbourhood.
  const RELOC_NEAR_RADIUS_MIN = 2000;

  // Volatility (animated-region) tolerance tunables — see _refreshVolatilityMasks
  // and _maybeLearnVolatility for how these are used.
  const VOLATILE_THRESHOLD = 8;      // EWMA'd per-column avg abs diff (0-255 grayscale) above which a sample column is treated as animating rather than real, position-dependent page content
  const VOL_EWMA_OLD = 0.6;          // weight kept from the running EWMA on each learning observation
  const VOL_EWMA_NEW = 0.4;          // weight given to the newly observed per-column diff
  const VOL_DECAY = 0.98;            // per-push multiplicative decay applied on every push that ISN'T a learning observation, so a mis-flagged column can recover
  const VOL_MIN_ACTIVE = 8;          // floor of unmasked samples (signature- or dense-side) before masking is abandoned for a push rather than starving the matcher of signal

  // Content-aware dense verification tunables (sparse-page fix) — see
  // _infoScore / _selectInfoRowOffsets / _buildAnchorGeneric.
  //
  // INFO_ROW_THRESHOLD calibration: a signature row's "information score" is
  // its max-min sample range (0-255 grayscale, same units/scale as
  // _uniformRowRange). A flat/blank row — including ordinary anti-aliasing
  // noise on a solid background, which empirically stays within a few
  // grayscale levels — scores near 0. Real content (text, an edge, a rule
  // line) against a contrasting background scores well over 100. This is set
  // comfortably above _uniformRowRange (10, the "flat row" cutoff used for
  // the coarser whole-anchor uniformity check) so a row has to show genuine,
  // clearly-not-noise contrast to count as informative — a blank row must
  // fail this, by design (see FR: sparse-content-page fix).
  const INFO_ROW_THRESHOLD = 24;
  const MIN_INFO_ROWS = 3;           // an anchor must contain at least this many informative rows before it's trusted for dense verification; also the floor _selectInfoRowOffsets/_denseVerify will accept V degrading to
  const CURSOR_MIN_VALID_ROWS = 8;   // floor on non-cursor-excluded row PAIRS an anchor-scan candidate offset needs before it's scored at all, once a cursorRect is active this push — mirrors VOL_MIN_ACTIVE's "don't starve the matcher of signal" guard
  const MAX_HOLES = 16;              // cap on open cursor-hole tracking entries (see _healHoles) — oldest dropped first past this
  const GHOST_VERIFY_MAX_ROWS = 12;  // Defect B: cap on how many rows of a staged append range _verifyAndPatchLastAppend actually samples — an ordinary 300px-step append can stage 200-500+ rows, and comparing every one of them every push would roughly double push()'s cost for no real gain in confidence. Sampling is biased toward the range's own most information-bearing rows (falling back to a plain stride sample only when none exist) — a dozen such samples reliably catches even a 1-2 row ghosting band landing on real content, which a handful of BLIND stride samples across a 200-500 row range could easily straddle right past (see _verifyAndPatchLastAppend's own comment for the sparse-content trap this avoids).

  // FR-STABLE-GATE tunable — see ingest()/_gateCheckStability. Consecutive
  // not-yet-stable grabs before ingest() flags a 'waiting' result as
  // `stalled: true` (a "still watching, please pause a moment" UI hint, NOT
  // a timeout that accepts a blurry frame — see ingest()'s own comment for
  // why that distinction matters). Derived from the overlay's own grab
  // cadence during active motion (its FAST_MS/STREAM_FAST_MS tunables, both
  // 100-120ms — see overlay.js): 25 grabs is ~2.5-3.75s of genuinely
  // continuous, unpaused motion, comfortably longer than any ordinary
  // flick-scroll gesture (which settles in well under a second), so this
  // only fires when a hint is actually useful rather than on every normal
  // scroll.
  const GATE_STALL_AT = 25;

  // Edge-chrome separation (PowerPoint slide-sorter / sticky app chrome).
  // A bottom status bar is especially destructive to a tail-anchor matcher:
  // the last rows never move, so they either look like a zero-height scroll or
  // become the anchor instead of the document rows immediately above them.
  // Detect a same-screen-position band only after a substantial central
  // change proves that a real scroll occurred, then crop that band from every
  // frame used by the stitcher and composite it once at final assembly.
  const EDGE_CHROME_MIN_ROWS = 6;
  const EDGE_CHROME_MAX_FRACTION = 0.35;
  const EDGE_CHROME_MAX_TOTAL_FRACTION = 0.45;
  const EDGE_CHROME_SAME_AVG = 2.5;
  const EDGE_CHROME_CHANGED_AVG = 10;
  const EDGE_CHROME_BREAK_STREAK = 3;
  const EDGE_CHROME_MIN_MOTION_FRACTION = 0.12;

  // ===== Match-time cursor halo (hover/tooltip-artifact immunity) =====
  // See the file-level comment's "known, exact cursor location" section for
  // the cursorRect machinery this builds on. That machinery excludes the
  // cursor's OWN drawn rectangle from a comparison — correct for the cursor
  // glyph itself, but a hover highlight (a list/table row recoloring under
  // the pointer) or a tooltip (a box that pops up near, not under, the
  // pointer) is real captured content that appears/disappears between
  // otherwise-identical frames just OUTSIDE that exact rectangle. Only two
  // consecutive grabs need to agree for the FR-STABLE-GATE stability check
  // to accept such a frame (see _gateCheckStability) — so it reaches
  // push()'s matcher despite never existing in the frame(s) being matched
  // against, and a row that differs for a reason with nothing to do with
  // scroll position pollutes the same anchor/dense-verify/idle machinery a
  // cursor-sized artifact does (see the cursorRect note), just from just
  // outside the tracked rectangle rather than inside it.
  //
  // The fix (`haloRowBand` / `_haloForMatch` below): vertically expand a
  // known cursorRect by HALO_VERTICAL_PAD before it's used for any
  // MATCH-TIME row exclusion — anchor uniformity/info-row selection
  // (_buildAnchorGeneric), the coarse signature search and its near-tie
  // re-score (_searchOffset/_scoreOffsetFull), dense verification
  // (_denseVerify/_relocDenseVerify), the ghosting-band re-verification
  // guard (_verifyAndPatchLastAppend), and — newly, since it never excluded
  // any rows at all before this fix — the fast-idle/gate stability
  // comparator (_framesLookIdentical). The halo is used ONLY for these
  // match-time weighting decisions: it never touches an output pixel, and
  // it is never used for hole registration/occlusion (_appendRows'
  // cursorInfo, _healHolesFrom's `cr`) or the per-column volatility mask
  // (_refreshVolatilityMasks) — those keep using the exact, un-haloed
  // cursorRect on purpose (see their own comments for why widening either
  // would be wrong, not just unnecessary).
  //
  // HALO_VERTICAL_PAD calibration: generously above BOTH a typical
  // hover-highlighted row (~24-40px, an ordinary list/table row height) and
  // a typical tooltip's own vertical footprint/offset from the pointer tip
  // (a tooltip commonly pops up within 40-60px below-right of the cursor),
  // rounded to a clean 60px — expressed as 1.25x ANCHOR_ROWS (48) so the
  // halo stays proportioned to the same anchor window it most directly
  // affects: comfortably short of swallowing a whole 48-row anchor outright
  // even when the cursor sits at one edge of it.
  const HALO_VERTICAL_PAD = Math.round(ANCHOR_ROWS * 1.25); // 60
  // Horizontal: deliberately NOT widened, and not even masked by column —
  // every row-exclusion consumer above already discards a haloed row in its
  // ENTIRETY (every sample column, not just the ones under the cursor's own
  // x-range). Hover highlights are unpredictable in x-extent (a whole table
  // row, a whole nav item, a tooltip box offset to either side of the
  // cursor) and there is no single horizontal band that reliably contains
  // all of them — "ignore the whole row" is both simpler and strictly safer
  // than trying to guess a column mask, and is exactly what the existing
  // row-exclusion machinery already does once a row's Y falls in range.
  //
  // HALO_MAX_FRACTION: if the halo would swallow more than this fraction of
  // the reference frame's own rows (a small selection with the cursor near
  // its middle — see FR task's "small selection" edge case), every anchor/
  // search on it would be starved of real content outright — worse than
  // just relying on CURSOR_MIN_VALID_ROWS's existing per-offset floor.
  // Retreat to the RAW, un-haloed cursor rect for that one comparison
  // instead (the same accepted degrade CURSOR_MIN_VALID_ROWS already makes
  // for an ordinary, non-halo, cursor rect that's simply large relative to
  // a narrow selection) rather than let the halo make things categorically
  // worse than not having it — logged to [scroll-debug] (`lastDebug.haloEvents`)
  // when it happens so a real session can be inspected for it.
  const HALO_MAX_FRACTION = 0.5;

  // Vertically expand a normalized cursor rect `cr` into a halo row band
  // `{ y0, y1, degraded }` for match-time-only row exclusion, clamped so
  // `y0` never goes negative (a negative y0 would make `y >= y0` vacuously
  // true for every row, i.e. silently exclude the whole comparison — see
  // callers). `refHeight`, if > 0, is the row-count of whatever frame/tail
  // `cr`'s y-coordinates are relative to, used only for the
  // HALO_MAX_FRACTION degrade guard above. Returns null iff `cr` is null.
  function haloRowBand(cr, refHeight) {
    if (!cr) return null;
    const y0 = Math.max(0, cr.y0 - HALO_VERTICAL_PAD);
    const y1 = cr.y1 + HALO_VERTICAL_PAD;
    if (refHeight > 0 && (y1 - y0) > refHeight * HALO_MAX_FRACTION) {
      return { y0: cr.y0, y1: cr.y1, degraded: true };
    }
    return { y0, y1, degraded: false };
  }

  // Clamp an {x, y, w, h} cursor rect (frame-pixel coordinates, possibly
  // partially out of bounds) into a normalized {x0, y0, x1, y1} rect fully
  // inside [0, width) x [0, height), or null if it doesn't overlap the frame
  // at all (or wasn't supplied). Every cursorRect the class touches after
  // push() is one of these normalized rects, never the raw opts shape.
  function clampCursorRect(rect, width, height) {
    if (!rect) return null;
    let x0 = rect.x, y0 = rect.y, x1 = rect.x + rect.w, y1 = rect.y + rect.h;
    if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
    x0 = Math.max(0, Math.min(width, Math.round(x0)));
    x1 = Math.max(0, Math.min(width, Math.round(x1)));
    y0 = Math.max(0, Math.min(height, Math.round(y0)));
    y1 = Math.max(0, Math.min(height, Math.round(y1)));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x0, y0, x1, y1 };
  }

  function cropFrameRows(imageData, top, bottom) {
    const { data, width, height } = imageData;
    const y0 = Math.max(0, Math.min(height, Math.trunc(top || 0)));
    const y1 = Math.max(y0, Math.min(height, height - Math.trunc(bottom || 0)));
    const rowBytes = width * 4;
    return {
      data: data.slice(y0 * rowBytes, y1 * rowBytes),
      width,
      height: y1 - y0,
    };
  }

  function cropCursorRect(rect, width, rawHeight, top, bottom) {
    const cr = clampCursorRect(rect, width, rawHeight);
    if (!cr) return null;
    const contentH = rawHeight - top - bottom;
    return clampCursorRect({
      x: cr.x0,
      y: cr.y0 - top,
      w: cr.x1 - cr.x0,
      h: cr.y1 - cr.y0,
    }, width, contentH);
  }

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

      // True exactly when `_lastFrameSigs` (the most recently pushed frame)
      // is known to have its BOTTOM row equal to the stitched output's
      // bottom row — i.e. frame row f maps to stitched row
      // (totalHeight - frameH + f) for every f. This is what makes
      // _healHoles() meaningful to attempt; see the file-level comment and
      // push()'s bottom section for exactly how it's derived each push.
      this._tailAligned = false;

      // A frame that fails to align with the main stitched tail (forward or
      // reverse) is held here instead of being dropped outright — see the
      // file-level comment on pending chain-linking. Shape:
      //   { chunks: [{data, height, cursorRect, appendFrom, appendHeight}, ...],
      //     totalH, tailSigs, tailPixels, tailCursorRect, headSigs, headCursorRect }
      // Each chunk's `data`/`height` is that push's FULL captured frame (see
      // A1 in the file-level comment) — `appendFrom`/`appendHeight` mark the
      // sub-range of it that's genuinely new and actually gets spliced into
      // the stitched image on flush (the very first chunk is the whole
      // starting frame, appendFrom 0; later chunks' leading `appendFrom` rows
      // duplicate the previous chunk's own tail and are never re-appended,
      // but ARE kept around as a cross-frame hole-heal source — see
      // _flushPending). `tailSigs`/`tailPixels`/`tailCursorRect` mirror the
      // main image's own tail bookkeeping, scoped to the pending chain
      // (updated on every chain link). `headSigs`/`headCursorRect`, by
      // contrast, are captured ONCE from the pending block's very first
      // frame and never change afterward — they're the pending chain's own
      // "top", used by _flushPending's overlap-trim step (see
      // _computePendingOverlapTrim) to detect rows at the start of the chain
      // that actually duplicate the main tail's own ending.
      this._pending = null;
      this._pendingStrike = 0; // consecutive pending-tail mismatches; reset on every successful chain link or replacement

      // Full-image row-signature index (re-localization / "revisit" fix —
      // see the class-level comment and _tryRelocalize). Unlike `_tailSigs`
      // (only the last tail-aligned FRAME's own rows, at most one frame
      // tall), `_fullSigs[y]` is the K-sample signature of EVERY stitched
      // row y, for the entire session — this is what lets a settled frame
      // that fails to match the (frame-sized) main-tail anchor still be
      // recognized as "content I've already stitched, just further back
      // than the tail window reaches" rather than being fed into the
      // pending side-chain (which assumes a no-match frame is always NEW
      // content — false during a deep scroll-back review, and the root
      // cause of the duplicate-content defect this fix targets). Maintained
      // in lockstep with `_chunks` by `_appendRows` (same rows added, same
      // cap truncation) — see its own comment. One Uint8ClampedArray(k) per
      // stitched row; ~640KB for a 10,000-row session, ~1MB at the
      // MAX_HEIGHT cap — accepted as a bounded, session-scoped cost.
      this._fullSigs = [];

      // Set while a settled frame has been re-localized (via
      // _tryRelocalize) to a position INSIDE already-stitched content but
      // whose own bottom does not yet reach past the stitched tail's
      // deepest row — i.e. the user is reviewing/re-reading older content.
      // `{ stitchedY, frameH }`: `stitchedY` is the stitched row this
      // frame's own row 0 was matched to; `frameH` is that frame's height
      // (so stitchedY+frameH is the frame's bottom in stitched-row terms).
      // Cleared the moment either (a) an ordinary forward/reverse match
      // against the real tail succeeds again (the caller has scrolled back
      // into the tail's own reach — normal recovery, unrelated to this
      // field), or (b) a later re-localized frame's bottom pokes back past
      // the stitched tail's deepest row (see _pushAgainstTail's handling —
      // that transitions straight to a real, seamless 'appended', not
      // 'revisit'). Used only to bias the NEXT relocalization search toward
      // this frame's own neighbourhood first (cheap, and the common case
      // while a user continues reading in one direction) before falling
      // back to a full-image search — see _tryRelocalize.
      this._revisit = null;

      // Known cursor location (opts.cursorRect), normalized via
      // clampCursorRect — see the file-level comment. `_tailCursorRect`
      // mirrors `_tailSigs`/`_tailPixels`: the cursor rect (if any) that was
      // active on the push which produced the frame currently backing the
      // tail. `_curCursorRect` is this push's rect, valid only for the
      // duration of one push() call. `_lastCursorRect` is the previous
      // push's rect, used only by _maybeLearnVolatility so a known cursor
      // never gets learned into the volatility EWMA.
      this._tailCursorRect = null;
      this._curCursorRect = null;
      this._lastCursorRect = null;

      // FR-STABLE-GATE: gate-layer bookkeeping (see _gateCheckStability /
      // ingest() below), kept entirely separate from push()'s own
      // `_lastFrameSigs`/`_lastCursorRect` history. `_gateSigs`/
      // `_gateCursorRect` are the signatures/cursor-rect of the most
      // recently GRABBED frame (whether or not it was ever pushed) — the
      // gate compares every new grab against these, not against whatever
      // push() last actually accepted, since under the gating architecture
      // most grabs during active motion are never pushed at all.
      // `_gateWaitStreak` counts consecutive not-yet-stable grabs, reset the
      // moment a stable frame is confirmed; see GATE_STALL_AT.
      this._gateSigs = null;
      this._gateCursorRect = null;
      this._gateWaitStreak = 0;
      this._gateAnimationProbe = null;

      // Fixed top/bottom chrome is learned once, on the first substantial
      // frame change. `_edgeProbe` keeps the original first view until that
      // decision can be made. Once locked, every ingest/heal frame is cropped
      // to moving content; the two fixed pixel strips are retained separately
      // and added exactly once by assemble(). Direct push() callers keep the
      // historical behaviour because edge detection belongs to ingest()'s
      // real capture-stream layer.
      this._edgeProbe = null;
      this._edgeChromeLocked = false;
      this._fixedTop = 0;
      this._fixedBottom = 0;
      this._fixedTopPixels = null;
      this._fixedBottomPixels = null;
      this._edgeChromeDebug = null;
      this._edgeFirstMatch = null;

      // Open cursor "holes": rows that were appended (or already stitched)
      // while a cursor rect covered them, not yet healed by a later
      // unoccluded look at the same rows — see _healHoles(). Capped at
      // MAX_HOLES (oldest dropped first).
      this._holes = [];

      // Defect B (ghosting-band fix): the plain forward-append rows most
      // recently spliced into the stitched image, remembered ONLY long
      // enough for the very next push (that also takes the plain
      // forward-match path) to retroactively verify them — see
      // _verifyAndPatchLastAppend / the file-level comment's "Defect B"
      // section above _frameToStitchedOffset. Shape when set:
      //   { stitchedY0, stitchedY1, sigs } — `sigs` is the slice of that
      // push's own frameSigs covering exactly those rows. Set to null by
      // every push that does NOT extend it with a fresh plain-forward
      // append this same push (reverse match, pending, first frame, at-cap)
      // — see the call sites in _pushAgainstTail / _pushAgainstPending.
      this._lastAppendRange = null;

      // [scroll-debug] Optional per-push diagnostics, entirely gated on
      // window.__SCROLL_DEBUG__ (see push()). `lastDebug` always exists so a
      // caller can read `stitcher.lastDebug.status`/`.path` unconditionally,
      // but the heavier detail fields (candidates, dense-verify results,
      // anchor stats, hole events…) are only populated when the flag is set
      // — this keeps the instrumentation a no-op (a couple of cheap string
      // writes) in production. See the `_dbg`-guarded call sites below for
      // exactly what gets filled and where.
      this._dbg = false;
      this.lastDebug = { status: null, path: null };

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

      const k = sampleCount(width);
      this._k = k;
      this._cols = sampleColumns(width, k);
      this._volatility = new Float32Array(k);
      this._volDiff = new Float64Array(k);

      const sigPlan = buildGroupPlan(k);
      this._sigGroupRanges = sigPlan.ranges;
      this._sigDropCount = sigPlan.dropCount;
      this._sigGroupScratch = new Float64Array(sigPlan.ranges.length);
      const kKept = sigPlan.kKept;
      this._kKept = kKept;

      // Re-localization coarse pre-filter sample indices (see
      // _relocCoarseScan) — a tiny (<=8), evenly-spread subset of the K
      // signature sample indices, used ONLY to cheaply shortlist candidate
      // offsets across a whole (possibly many-thousand-row) stitched image
      // before the exact scorer/dense-verify steps run on the shortlist.
      const miniCount = Math.min(8, k);
      this._miniIdx = new Int32Array(miniCount);
      for (let i = 0; i < miniCount; i++) {
        this._miniIdx[i] = Math.round((i * (k - 1)) / Math.max(1, miniCount - 1));
      }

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
      this._uniformRowRange = 10;                        // per-row max-min below this = flat row
      this._uniformInterRowSad = this._sameRowSad / 2;    // rows-are-alike-to-each-other threshold
    }

    get totalHeight() { return this._totalHeight + this._fixedTop + this._fixedBottom; }
    get atCap() { return this._atCap; }
    get fixedInsets() { return { top: this._fixedTop, bottom: this._fixedBottom }; }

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

    _rawRowDiff(a, b) {
      let sum = 0;
      for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
      return sum / Math.max(1, a.length);
    }

    _detectEdgeChrome(reference, current, opts) {
      if (!reference || reference.width !== current.width || reference.height !== current.height) return null;
      const h = current.height;
      if (h < EDGE_CHROME_MIN_ROWS * 4) return null;

      const a = reference.sigs || this._computeRowSignatures(reference.data, h);
      const b = this._computeRowSignatures(current.data, h);
      reference.sigs = a;
      const diffs = new Float32Array(h);
      let changedRows = 0;
      for (let y = 0; y < h; y++) {
        const d = this._rawRowDiff(a[y], b[y]);
        diffs[y] = d;
        if (d >= EDGE_CHROME_CHANGED_AVG) changedRows++;
      }

      const minMotionRows = Math.max(ANCHOR_ROWS, Math.round(h * EDGE_CHROME_MIN_MOTION_FRACTION));
      if (changedRows < minMotionRows) return null;

      const maxEdge = Math.floor(h * EDGE_CHROME_MAX_FRACTION);
      const scanEdge = (fromTop) => {
        const firstY = fromTop ? 0 : h - 1;
        if (diffs[firstY] > EDGE_CHROME_SAME_AVG) return 0;
        let lastSame = -1;
        let breakStreak = 0;
        for (let i = 0; i < maxEdge; i++) {
          const y = fromTop ? i : h - 1 - i;
          if (diffs[y] <= EDGE_CHROME_SAME_AVG) {
            lastSame = i;
            breakStreak = 0;
          } else {
            breakStreak++;
            if (breakStreak >= EDGE_CHROME_BREAK_STREAK) break;
          }
        }
        const n = lastSame + 1;
        return n >= EDGE_CHROME_MIN_ROWS ? n : 0;
      };

      // Blank document margins can coincide at two scroll positions. Only
      // separate bands carrying actual detail; whitespace alone cannot prove
      // that pixels belong to fixed chrome rather than the document.
      const detailed = (start, end) => this._countInfoRows(a.slice(start, end)) >= MIN_INFO_ROWS;
      let top = scanEdge(true);
      let bottom = scanEdge(false);
      if (top && !detailed(0, top)) top = 0;
      if (bottom && !detailed(h - bottom, h)) bottom = 0;
      if (top === 0 && bottom === 0) return null;
      if (top + bottom > h * EDGE_CHROME_MAX_TOTAL_FRACTION) return null;

      let centralChanged = 0;
      for (let y = top; y < h - bottom; y++) if (diffs[y] >= EDGE_CHROME_CHANGED_AVG) centralChanged++;
      const contentH = h - top - bottom;
      if (centralChanged < Math.max(ANCHOR_ROWS / 2, Math.round(contentH * 0.08))) return null;

      // An animation or lazy-loaded panel can change the centre while the
      // edges remain still. Require a real, unambiguous vertical translation
      // of the remaining content before permanently cropping the session.
      const refContent = cropFrameRows(reference, top, bottom);
      const curContent = cropFrameRows(current, top, bottom);
      const refSigs = a.slice(top, h - bottom);
      const curSigs = b.slice(top, h - bottom);
      const refCr = cropCursorRect(reference.cursorRect, this._width, h, top, bottom);
      const curCr = cropCursorRect(opts && opts.cursorRect, this._width, h, top, bottom);
      // Check the entire overlap with tight, untrimmed signatures. The
      // normal matcher intentionally tolerates cursor/animation noise; its
      // looser threshold can make similar slide thumbnails ambiguous here.
      // This one-time crop decision needs stronger evidence, including the
      // distinctive labels outside a short tail anchor.
      const minOverlap = Math.max(ANCHOR_ROWS, Math.ceil(contentH * 0.3));
      const translations = [];
      for (let shift = 1; shift <= contentH - minOverlap; shift++) {
        const infoRows = [];
        let valid = true;
        for (let y = 0; y < contentH - shift; y += 3) {
          if ((refCr && y + shift >= refCr.y0 && y + shift < refCr.y1)
            || (curCr && y >= curCr.y0 && y < curCr.y1)) continue;
          if (this._rawRowDiff(refSigs[y + shift], curSigs[y]) > 0.25) { valid = false; break; }
          if (this._infoScore(curSigs[y]) > INFO_ROW_THRESHOLD) infoRows.push(y);
        }
        if (valid && infoRows.length >= MIN_INFO_ROWS
          && this._denseVerify(refContent.data, shift, curContent.data, 0,
            infoRows, this._width, refCr, curCr)) translations.push(shift);
        if (translations.length > 1) return null;
      }
      if (translations.length !== 1) return null;
      return { top, bottom, changedRows, centralChanged, shift: translations[0], sigs: curSigs };
    }

    _activateEdgeChrome(reference, top, bottom) {
      const rawH = reference.height;
      const content = cropFrameRows(reference, top, bottom);
      if (content.height <= ANCHOR_ROWS) return false;

      const rowBytes = this._width * 4;
      this._fixedTop = top;
      this._fixedBottom = bottom;
      this._fixedTopPixels = top > 0 ? reference.data.slice(0, top * rowBytes) : null;
      this._fixedBottomPixels = bottom > 0
        ? reference.data.slice((rawH - bottom) * rowBytes, rawH * rowBytes)
        : null;

      const sigs = this._computeRowSignatures(content.data, content.height);
      const refCr = reference.cursorRect
        ? cropCursorRect(reference.cursorRect, this._width, rawH, top, bottom)
        : null;

      // Edge detection deliberately happens before the first successful
      // growing append. Rebuild the one-frame seed in cropped coordinates so
      // the fixed footer never becomes an interior chunk or tail anchor.
      this._chunks = [{ data: content.data.slice(), height: content.height }];
      this._totalHeight = content.height;
      this._atCap = false;
      this._fullSigs = sigs.slice();
      this._tailSigs = sigs;
      this._tailPixels = content.data.slice();
      this._tailCursorRect = refCr;
      this._lastFrameSigs = sigs;
      this._lastFrameH = content.height;
      this._lastCursorRect = refCr;
      this._tailAligned = true;
      this._pending = null;
      this._pendingStrike = 0;
      this._revisit = null;
      this._lastAppendRange = null;
      this._holes = [];
      if (refCr) {
        this._holes.push({ stitchedY0: refCr.y0, stitchedY1: refCr.y1, x0: refCr.x0, x1: refCr.x1 });
      }

      this._gateSigs = sigs;
      this._gateCursorRect = refCr;
      this._gateWaitStreak = 0;
      this._edgeChromeLocked = true;
      this._edgeProbe = null;
      this._edgeChromeDebug = { top, bottom, rawHeight: rawH, contentHeight: content.height };
      return true;
    }

    _prepareIngestFrame(imageData, opts) {
      const rawCursor = opts && opts.cursorRect ? opts.cursorRect : null;
      if (!this._edgeChromeLocked) {
        if (!this._edgeProbe) {
          this._edgeProbe = {
            data: imageData.data.slice(), width: imageData.width, height: imageData.height,
            cursorRect: rawCursor ? { ...rawCursor } : null, sigs: null,
          };
        } else if (this._totalHeight > 0 && this._totalHeight <= this._edgeProbe.height) {
          const found = this._detectEdgeChrome(this._edgeProbe, imageData, opts);
          if (found && this._activateEdgeChrome(this._edgeProbe, found.top, found.bottom)) {
            this._edgeFirstMatch = { shift: found.shift, sigs: found.sigs };
          }
        }
      }

      if (!this._edgeChromeLocked || (this._fixedTop === 0 && this._fixedBottom === 0)) {
        return { imageData, opts };
      }

      const { width, height, data } = imageData;
      const rowBytes = width * 4;
      if (this._fixedTop > 0 && !this._fixedTopPixels) {
        this._fixedTopPixels = data.slice(0, this._fixedTop * rowBytes);
      }
      if (this._fixedBottom > 0) {
        this._fixedBottomPixels = data.slice((height - this._fixedBottom) * rowBytes, height * rowBytes);
      }
      const cropped = cropFrameRows(imageData, this._fixedTop, this._fixedBottom);
      const croppedCursorNorm = rawCursor
        ? cropCursorRect(rawCursor, width, height, this._fixedTop, this._fixedBottom)
        : null;
      const croppedCursor = croppedCursorNorm ? {
        x: croppedCursorNorm.x0,
        y: croppedCursorNorm.y0,
        w: croppedCursorNorm.x1 - croppedCursorNorm.x0,
        h: croppedCursorNorm.y1 - croppedCursorNorm.y0,
      } : null;
      return { imageData: cropped, opts: { ...(opts || {}), cursorRect: croppedCursor } };
    }

    // Recompute this push's volatility mask from the EWMA state learned by
    // previous pushes (see _maybeLearnVolatility). Deliberately done ONCE
    // per push and cached on `this` — every comparison this push performs
    // (idle fast-path, coarse signature search, dense verify, uniformity
    // checks) shares the same mask, rather than each one re-deriving it from
    // _volatility (which only changes between pushes, not within one).
    //
    // Guards (see the file-level comment / task spec for the "why"):
    //  - more than half the sample columns reading volatile -> only the
    //    most-volatile half gets masked, so a full-bleed animation can't
    //    blind the matcher completely (see the class-level "Known remaining
    //    limitations" note for what still doesn't work in that case).
    //  - fewer than VOL_MIN_ACTIVE samples would remain active -> masking is
    //    abandoned for this push entirely (better a stray animated column
    //    pollutes a score than starving the matcher of signal on an already
    //    narrow selection).
    //
    // This push's cursorRect (this._curCursorRect, if any) is folded into
    // the same mask: sample columns inside the cursor's x-range are excluded
    // exactly like a volatile column, sharing the VOL_MIN_ACTIVE floor and
    // the dense-grid projection below — but this is per-push, EXACT
    // knowledge (not something that needs to be learned), so it's applied
    // fresh here every push rather than folded into the `_volatility` EWMA
    // itself (see _maybeLearnVolatility for the corresponding guard on the
    // learning side).
    //
    // Deliberately uses the RAW cursorRect, not the match-time halo (see the
    // "match-time cursor halo" note): this is a per-COLUMN mask applied to
    // EVERY row's score this push, not a per-row exclusion scoped to where
    // the cursor/hover artifact actually sits — widening it to the halo
    // would blind every row's comparison to a much wider column band than
    // any artifact actually touches, for no benefit (a hover row itself is
    // already fully excluded by the halo wherever row-exclusion applies).
    _refreshVolatilityMasks() {
      const k = this._k;
      const vol = this._volatility;
      let volCount = 0;
      for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) volCount++;

      let mask = null; // Uint8Array(k) | null, 1 = active/keep — built lazily, stays null if nothing needs excluding
      if (volCount > 0) {
        mask = new Uint8Array(k).fill(1);
        if (volCount > k / 2) {
          const idx = [];
          for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) idx.push(i);
          idx.sort((a, b) => vol[b] - vol[a]);
          const cap = Math.floor(k / 2);
          for (let j = 0; j < cap; j++) mask[idx[j]] = 0;
        } else {
          for (let i = 0; i < k; i++) if (vol[i] > VOLATILE_THRESHOLD) mask[i] = 0;
        }
      }

      const cr = this._curCursorRect;
      if (cr) {
        const cols = this._cols;
        for (let i = 0; i < k; i++) {
          if (cols[i] >= cr.x0 && cols[i] < cr.x1) {
            if (!mask) mask = new Uint8Array(k).fill(1);
            mask[i] = 0;
          }
        }
      }

      if (!mask) {
        this._volMask = null; this._volActiveK = k; this._volScale = 1;
        this._denseVolMask = null; this._denseVolScale = 1;
        return;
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

      // Project the k signature-column flags onto dense (stride-8,
      // full-width) sample indices for _denseVerify: each dense sample
      // simply inherits the flag of whichever signature column sits
      // nearest it in x. Exact sub-pixel boundaries don't matter — this
      // only needs to keep a dense sample that falls inside an animated
      // band from being trusted, not draw a pixel-perfect border.
      const denseLen = this._denseLen;
      const cols = this._cols;
      const denseMask = new Uint8Array(denseLen);
      let ci = 0;
      for (let j = 0; j < denseLen; j++) {
        const x = j * DENSE_STRIDE;
        while (ci < cols.length - 1 && Math.abs(cols[ci + 1] - x) <= Math.abs(cols[ci] - x)) ci++;
        denseMask[j] = mask[ci];
      }
      // The dense grid samples every DENSE_STRIDE px across the FULL width
      // (unlike the K signature columns, which are sparse and skip the
      // margins), so a cursor band can contain dense sample points whose
      // nearest signature column sits outside the cursor and would
      // otherwise wrongly survive the nearest-neighbour projection above —
      // re-apply the cursor's x-range directly on the dense grid too.
      if (cr) {
        for (let j = 0; j < denseLen; j++) {
          const x = j * DENSE_STRIDE;
          if (x >= cr.x0 && x < cr.x1) denseMask[j] = 0;
        }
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

    // Fold this push's frame-to-frame per-column change into the volatility
    // EWMA, but only when the caller (push()) has already established, via a
    // signal that cannot be fooled by a genuine scroll, that this push truly
    // represents "the user didn't scroll" — otherwise a real scroll (which
    // legitimately changes many columns) would itself get mistaken for
    // animation and mask out real page content.
    //
    // `looksStationary`, passed in by push(), is true only for the two
    // reliable cases:
    //  - this push took the (tight, near-zero-tolerance — see _idleRowSad)
    //    fast-idle path, i.e. push()'s own frame is a near-exact pixel match
    //    of the immediately preceding pushed frame; or
    //  - this push went through the full matcher and matched the stitched
    //    tail with a confirmed forward offset that has NO new rows past it
    //    (the frame's bottom coincides with the already-stitched bottom) —
    //    i.e. the scroll displacement this push represents is exactly zero.
    //
    // This file used to also accept a push as "probably stationary" whenever
    // the *median* per-column diff was small, even when neither of the above
    // held — meant to bootstrap volatility learning for an animated region
    // wide enough to fail dense verification before any masking exists yet
    // (a real chicken-and-egg problem: see _refreshVolatilityMasks). That
    // heuristic is exactly as dangerous as the bug this file was fixed for:
    // a genuine scroll over a sparse, mostly-blank/mostly-matching page (a
    // long plain-text email) can *also* leave the median per-column diff
    // near zero (most sampled columns land on identical blank background
    // either side of the scroll; only the few columns crossing real text
    // differ) — misclassifying a real scroll as "stationary" and learning
    // real content columns into the volatility mask, silently blinding the
    // matcher to them. It has been removed; the two signals above are
    // sufficient to bootstrap volatility learning for an animated region
    // whose *own* pixel content is what changes between two same-position
    // captures (see the file-level comment's carousel/video/GIF example and
    // the test suite's animation-tolerance scenario for how a genuinely
    // stationary pair of captures reaches the fast-idle path even with an
    // animated band present, once that band's sampled columns fall cleanly
    // within the trimmed-group search's own drop budget).
    //
    // FR-STABLE-GATE: `curCr`/`prevCr` are now passed in explicitly rather
    // than read off `this._curCursorRect`/`this._lastCursorRect` — those two
    // fields track push()'s OWN cursor-rect history (the previously PUSHED
    // frame's rect), but this method is now also called from the gate layer
    // (see _gateCheckStability/ingest() below), which compares two
    // consecutive GRABBED frames that may never have been pushed at all and
    // has its own, separate cursor-rect history (`_gateCursorRect`). Reading
    // the push-side fields unconditionally here would silently mix the two
    // unrelated cursor histories together. push()'s own call site passes
    // `this._curCursorRect`/`this._lastCursorRect` explicitly, so this is a
    // pure refactor for that call — byte-for-byte the same values, just no
    // longer implicit.
    _maybeLearnVolatility(prevSigs, curSigs, looksStationary, curCr, prevCr) {
      if (!prevSigs) return;
      const k = this._k;
      const vol = this._volatility;
      if (!looksStationary) {
        for (let i = 0; i < k; i++) vol[i] *= VOL_DECAY;
        return;
      }
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return;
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
      if (curCr || prevCr) {
        const cols = this._cols;
        for (let i = 0; i < k; i++) {
          const x = cols[i];
          if ((curCr && x >= curCr.x0 && x < curCr.x1) || (prevCr && x >= prevCr.x0 && x < prevCr.x1)) d[i] = 0;
        }
      }

      for (let i = 0; i < k; i++) vol[i] = VOL_EWMA_OLD * vol[i] + VOL_EWMA_NEW * d[i];
    }

    // Trimmed-group SAD between two K-sample signature rows (used for anchor
    // search / idle-check / uniformity-check — everywhere a signature row is
    // compared to another signature row). Used even for the idle fast path:
    // sorting 8 small groups per row is cheap next to the K=64 sample sum it
    // sits on top of, and it buys the same cursor/animation tolerance while
    // idle-polling as it does during an active scroll (see PERF numbers in
    // the report for confirmation this stays well inside budget). Volatile
    // columns (see _refreshVolatilityMasks) are excluded via `this._volMask`
    // whenever one is active this push.
    _trimmedSigSAD(a, b) {
      return trimmedSAD(a, b, this._sigGroupRanges, this._sigDropCount, this._sigGroupScratch, this._volMask);
    }

    // Plain (untrimmed) full-row SAD between two full-width, stride-8 dense
    // sample rows — used only by _denseVerify's spot-checks. See the
    // constructor comment on _denseMatchThreshold for why this deliberately
    // skips the trimmed-group scoring used everywhere else: dropping the
    // worst-scoring groups would just as happily discard the few samples
    // that distinguish two near-duplicate rows (e.g. two cards' differing
    // body text) as it discards cursor pollution, defeating the spot-check.
    // Volatile dense indices (`this._denseVolMask`) are skipped the same way
    // signature columns are in _trimmedSigSAD.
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

    // Match-time cursor halo — see the file-level "match-time cursor halo"
    // note and the constants above. Wraps `haloRowBand`, additionally
    // logging a [scroll-debug] event whenever the small-selection degrade
    // guard kicks in (self-healing `lastDebug.haloEvents` init: this can be
    // called from _gateCheckStability, which — unlike push() — doesn't
    // reset `lastDebug` to the full debug shape before running, so a stale
    // or default `lastDebug` might not have this array yet). `label` is a
    // short caller tag purely for that debug trail, mirroring
    // `_buildAnchorGeneric`'s own `dbgLabel` convention.
    _haloForMatch(cr, refHeight, label) {
      if (!cr) return null;
      const halo = haloRowBand(cr, refHeight);
      if (halo.degraded && this._dbg) {
        if (!this.lastDebug.haloEvents) this.lastDebug.haloEvents = [];
        this.lastDebug.haloEvents.push({ label, refHeight, rect: { y0: cr.y0, y1: cr.y1 } });
      }
      return halo;
    }

    // Whole-frame "nothing changed since last push" fast path — much cheaper
    // than a full anchor search, and the common case while the user pauses.
    // [scroll-debug] The computed average is always recorded into
    // `lastDebug.idleAvg` when debugging is on (regardless of pass/fail) so
    // an E2E session can read back exactly how close a real push came to the
    // (deliberately tight — see _idleRowSad) fast-idle bar.
    //
    // `prevCr`/`curCr` (both optional — omitting either/both is
    // byte-for-byte the original unmasked-by-row behaviour), if given, are
    // the normalized cursor rects (if any) active on the push that produced
    // `prevSigs`/`curSigs` respectively — haloed (see _haloForMatch) and
    // excluded from the row sum entirely, same rationale as every other
    // match-time comparison in this file (see the "match-time cursor halo"
    // note): a hover highlight/tooltip flickering on/off near a STATIONARY
    // cursor between two otherwise-identical grabs must not itself read as
    // "the page changed" — that's exactly what used to defeat both the
    // fast-idle path here and the FR-STABLE-GATE stability check below
    // (_gateCheckStability), which shares this comparator and previously had
    // NO row-level cursor exclusion of its own at all (only the unrelated
    // per-column volatility mask). The average is rescaled to whatever rows
    // actually survived exclusion (`valid`, not the raw `n`) — same
    // exclude-and-rescale idea _searchOffset already uses for the same
    // reason (an excluded row must not just get averaged away as if it
    // agreed).
    _framesLookIdentical(prevSigs, curSigs, prevCr, curCr) {
      const n = Math.min(prevSigs.length, curSigs.length);
      if (n === 0) return false;
      const haloPrev = prevCr ? this._haloForMatch(prevCr, n, 'idle-prev') : null;
      const haloCur = curCr ? this._haloForMatch(curCr, n, 'idle-cur') : null;
      let total = 0, valid = 0;
      for (let y = 0; y < n; y++) {
        if (haloPrev && y >= haloPrev.y0 && y < haloPrev.y1) continue;
        if (haloCur && y >= haloCur.y0 && y < haloCur.y1) continue;
        total += this._trimmedSigSAD(prevSigs[y], curSigs[y]);
        valid++;
      }
      const avg = valid > 0 ? total / valid : 0;
      if (this._dbg) this.lastDebug.idleAvg = avg;
      if (valid === 0) return false; // both frames entirely haloed out — no evidence either way, not a "looks identical" pass
      return avg < this._idleRowSad * this._volScale;
    }

    // A "flat" anchor (e.g. a big blank area) carries no positional
    // information — matching against it would be meaningless, so callers
    // should treat this as idle rather than search. `excludeRow(i)`, if
    // given, is a predicate over the row's index within `rows` — rows a
    // known cursor rect covers are left out of both the max-range and the
    // inter-row checks entirely (a cursor-covered "row" says nothing about
    // whether the underlying page content is flat).
    _isUniform(rows, excludeRow) {
      const mask = this._volMask;
      const active = excludeRow ? rows.filter((_, i) => !excludeRow(i)) : rows;
      if (active.length === 0) return true; // nothing left to judge -> not informative, caller should keep growing
      let maxRange = 0;
      for (const r of active) {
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
      if (active.length < 2) return true;
      let inter = 0;
      for (let i = 1; i < active.length; i++) inter += this._trimmedSigSAD(active[i - 1], active[i]);
      return inter / (active.length - 1) < this._uniformInterRowSad * this._volScale;
    }

    // Per-row "information score": max-min sample range (see
    // INFO_ROW_THRESHOLD for calibration). Respects the active volatility/
    // cursor column mask — an animated or cursor-covered column contributes
    // nothing to whether a row counts as informative.
    _infoScore(row, mask) {
      let mn = 255, mx = 0, any = false;
      for (let i = 0; i < row.length; i++) {
        if (mask && !mask[i]) continue;
        any = true;
        const v = row[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      return any ? (mx - mn) : 0;
    }

    // How many rows in `rows` score above INFO_ROW_THRESHOLD, excluding any
    // cursor-covered rows (see `excludeRow` on _isUniform). Used by
    // _buildAnchorGeneric to decide whether an anchor has enough real
    // content to trust dense verification's spot-checks on (see the
    // file-level comment on the sparse-page fix).
    _countInfoRows(rows, excludeRow) {
      const mask = this._volMask;
      let count = 0;
      for (let i = 0; i < rows.length; i++) {
        if (excludeRow && excludeRow(i)) continue;
        if (this._infoScore(rows[i], mask) > INFO_ROW_THRESHOLD) count++;
      }
      return count;
    }

    // Pick up to DENSE_VERIFY_ROWS row offsets (indices into `anchorSigs`,
    // ascending) to spot-check at dense/pixel resolution, ranked by
    // information score rather than evenly spaced — see the file-level
    // comment on the sparse-page fix for why evenly-spaced sampling can be
    // fooled by a mostly-blank page. `aBaseY`/`aCursorRect` exclude any row
    // a known cursor rect covered on the anchor's own source frame — dense
    // verification would otherwise be comparing cursor pixels that have
    // nothing to do with whether the underlying content lines up.
    _selectInfoRowOffsets(anchorSigs, aBaseY, aCursorRect) {
      const mask = this._volMask;
      const scored = [];
      for (let i = 0; i < anchorSigs.length; i++) {
        if (aCursorRect) {
          const y = aBaseY + i;
          if (y >= aCursorRect.y0 && y < aCursorRect.y1) continue;
        }
        const score = this._infoScore(anchorSigs[i], mask);
        if (score > INFO_ROW_THRESHOLD) scored.push({ i, score });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, DENSE_VERIFY_ROWS).map((s) => s.i).sort((a, b) => a - b);
    }

    // Build an anchor window from `sigs` (a signature array `srcH` rows
    // tall), either its tail (fromTop=false — used against the stitched
    // output's last aligned frame) or its head (fromTop=true — used against
    // a freshly pushed frame, for reverse/back-scroll search). Grows the
    // anchor when it starts out too flat to be useful OR doesn't yet contain
    // enough informative rows to trust dense verification on (see the
    // file-level comment on the sparse-page fix), up to the whole array.
    // `cursorRect`, if given, is the normalized (RAW, un-haloed) cursor rect
    // (if any) that was active on the push which produced `sigs` — haloed
    // (see _haloForMatch/the "match-time cursor halo" note) before rows it
    // covers are excluded from both checks (see _isUniform / _countInfoRows):
    // a hover highlight/tooltip just outside the cursor's own exact
    // rectangle is exactly as unreliable a positional cue for THIS anchor as
    // the cursor pixels themselves, so it must not get to decide whether the
    // anchor "looks informative enough" any more than the cursor itself can.
    // [scroll-debug] `dbgLabel`, if given, tags this anchor's stats (row
    // count + info-row count, already computed as part of the ordinary
    // uniform/info-count checks above — no extra work) into
    // `this.lastDebug.anchor` when `this._dbg` is set. Purely additive; the
    // return value/logic is unchanged for all callers.
    _buildAnchorGeneric(sigs, srcH, fromTop, cursorRect, dbgLabel) {
      if (!sigs || srcH < 1) return 'idle';
      const halo = cursorRect ? this._haloForMatch(cursorRect, srcH, dbgLabel || 'anchor') : null;
      let a = Math.min(ANCHOR_ROWS, srcH);
      for (;;) {
        const baseY = fromTop ? 0 : srcH - a;
        const anchor = fromTop ? sigs.slice(0, a) : sigs.slice(srcH - a, srcH);
        const excludeRow = halo
          ? (i) => { const y = baseY + i; return y >= halo.y0 && y < halo.y1; }
          : null;
        const uniform = this._isUniform(anchor, excludeRow);
        const infoCount = this._countInfoRows(anchor, excludeRow);
        if (!uniform && infoCount >= MIN_INFO_ROWS) {
          if (this._dbg && dbgLabel) {
            this.lastDebug.anchor = { source: dbgLabel, rows: a, infoRows: infoCount };
          }
          return anchor;
        }
        if (a >= srcH) return 'idle'; // even the whole array can't clear both bars — nothing solid to key on
        a = Math.min(srcH, a * 2);
      }
    }

    _buildAnchor() {
      return this._tailSigs
        ? this._buildAnchorGeneric(this._tailSigs, this._tailSigs.length, false, this._tailCursorRect, 'tail')
        : 'idle';
    }

    // Slide the anchor across `haySigs` (haystack length `hayH`) looking for
    // the best (lowest total row SAD) vertical offset. Early-exits a
    // candidate offset as soon as its running score can no longer beat the
    // current best. Used both for the forward search (anchor = stitched
    // tail, haystack = new frame) and the reverse search (anchor = new
    // frame's top edge, haystack = stitched tail) — the two are otherwise
    // identical, so this stays haystack-agnostic.
    //
    // Returns { bestS, bestScore, candidates }, where `candidates` is every
    // OTHER offset (outside the winner's own overlap neighbourhood) whose
    // true score is within _marginRatio of bestScore, sorted ascending by
    // score. This is deliberately NOT collapsed down to a single "is this
    // confident enough" verdict here: for periodic content (a card grid, a
    // table) several offsets a page-section-height apart can score
    // identically at this coarse, trimmed-group signature resolution — the
    // trimming that makes the signature search tolerate a cursor-sized
    // artifact (see buildGroupPlan/trimmedSAD) is exactly what erases the
    // few discriminating samples that would otherwise separate "this card"
    // from "that card". Rather than pick one winner here and hope it's
    // right, the caller (_confidentMatch) dense-verifies the whole
    // short-list at real-pixel resolution and lets THAT — not this coarse
    // score — make the final call.
    //
    // `aBaseY`/`aCursorRect` and `bCursorRect` (all optional) exclude rows a
    // known cursor rect covers from the row-pair sum entirely — aCursorRect
    // against the anchor's OWN absolute row (aBaseY + i, fixed regardless of
    // s), bCursorRect against the haystack's absolute row (s + i, which
    // shifts with the candidate offset, so a different set of i's gets
    // excluded per s). When neither is given this is byte-for-byte the
    // original unmasked-by-row sum/early-exit behaviour. When either is
    // given, each candidate's score is instead an AVERAGE over however many
    // row pairs actually survived exclusion, rescaled back up by A — this
    // keeps every offset's score on the same "per-A-row sum" scale (so the
    // rest of this method's margin/threshold math keeps working unchanged)
    // while not penalizing an offset just because a cursor rect happened to
    // exclude more of ITS row pairs than another candidate's (an unscaled
    // sum would otherwise systematically favour whichever offset lost the
    // most terms). An offset that can't muster CURSOR_MIN_VALID_ROWS
    // surviving pairs is scored Infinity — not enough evidence either way.
    _searchOffset(anchorSigs, haySigs, hayH, aBaseY, aCursorRect, bCursorRect) {
      const A = anchorSigs.length;
      const maxS = hayH - A;
      if (maxS < 0) return null;
      const useExclusion = !!(aCursorRect || bCursorRect);
      const minValid = Math.min(A, CURSOR_MIN_VALID_ROWS);
      const scores = new Float64Array(maxS + 1);
      let bestScore = Infinity, bestS = -1;
      for (let s = 0; s <= maxS; s++) {
        let score;
        if (!useExclusion) {
          score = 0;
          for (let i = 0; i < A; i++) {
            score += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
            if (score >= bestScore) break; // can't win this candidate — stop early
          }
        } else {
          // Early-exit is still safe here even though the final score is a
          // RESCALED average (sum / valid * A, not a plain sum — see the
          // method comment): since valid <= A always, sum / valid >= sum / A,
          // so (sum / valid) * A >= sum for any prefix of the accumulation.
          // The raw running `sum` is therefore always a safe LOWER BOUND on
          // this candidate's eventual rescaled score, so "sum has already
          // reached bestScore" is exactly as safe a stopping condition as
          // it is in the unmasked branch above (and the resulting
          // understated scores[s] gets the same "only trust as a first
          // pass, re-score exactly if near-tied" treatment below that an
          // early-exited unmasked score already gets).
          let sum = 0, valid = 0, exited = false;
          for (let i = 0; i < A; i++) {
            const ay = aBaseY + i, by = s + i;
            if (aCursorRect && ay >= aCursorRect.y0 && ay < aCursorRect.y1) continue;
            if (bCursorRect && by >= bCursorRect.y0 && by < bCursorRect.y1) continue;
            sum += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
            valid++;
            if (sum >= bestScore) { exited = true; break; }
          }
          score = exited ? sum : (valid < minValid ? Infinity : (sum / valid) * A);
        }
        scores[s] = score;
        if (score < bestScore) { bestScore = score; bestS = s; }
      }
      if (bestS < 0) return null; // every offset failed the valid-row floor (a cursorRect ate the whole anchor)
      // Collect near-tied alternative offsets, away from the winner's own
      // overlap neighbourhood (neighbouring offsets naturally score
      // similarly since their row windows overlap, and are not independent
      // alternative alignments). scores[] may hold an early-exit *partial*
      // sum for candidates that lost the early-exit race (they stopped
      // accumulating the moment they could no longer beat the *then-current*
      // bestScore) — that partial sum under-states the candidate's true
      // score, so: only trust scores[] as a first pass, then fully re-score
      // the few candidates whose partial sum still looks close enough to
      // possibly be a near-tie before deciding whether to keep it.
      const gap = Math.max(8, A >> 1);
      // +1: scores are sums of integer per-sample differences, so exact ties
      // at bestScore === 0 are common for periodic content (identical
      // chrome, trimmed-away content difference — see the comment above).
      // A *multiplicative* margin alone (`full < bestScore * marginRatio`)
      // degenerates to `full < 0` when bestScore is 0, which is never true
      // — silently dropping every exact tie from the candidate list and
      // reintroducing the very self-defeating-trim bug this method exists
      // to avoid. The flat +1 keeps the margin meaningful at zero without
      // materially loosening it anywhere scores are already large.
      const marginThreshold = bestScore * this._marginRatio + 1;
      const candidates = [];
      for (let s = 0; s <= maxS; s++) {
        if (Math.abs(s - bestS) < gap) continue;
        let full = scores[s];
        if (full < marginThreshold) {
          full = this._scoreOffsetFull(anchorSigs, haySigs, s, A, aBaseY, aCursorRect, bCursorRect, minValid);
          if (full < marginThreshold) candidates.push({ s, score: full });
        }
      }
      candidates.sort((a, b) => a.score - b.score);
      // [scroll-debug] top-5 (offset, score) candidates from THIS search —
      // overwrites any candidates recorded by an earlier search this same
      // push (forward/reverse/pending only ever run one after another, never
      // concurrently, so the last one to run is always the decisive search
      // for whichever path lastDebug.path ends up reporting).
      if (this._dbg) {
        this.lastDebug.candidates = [{ s: bestS, score: bestScore }, ...candidates]
          .sort((a, b) => a.score - b.score)
          .slice(0, 5)
          .map((c) => ({ offset: c.s, score: c.score }));
      }
      return { bestS, bestScore, candidates };
    }

    // Full (non-early-exit) re-score of one offset — shared by the
    // near-tied-candidate re-check above and by anyone else that needs an
    // exact score for a specific offset. Identical to the plain summed loop
    // when no cursor rect is active; otherwise the same exclude-and-rescale
    // as the coarse scan in _searchOffset (see its comment for why).
    _scoreOffsetFull(anchorSigs, haySigs, s, A, aBaseY, aCursorRect, bCursorRect, minValid) {
      if (!aCursorRect && !bCursorRect) {
        let full = 0;
        for (let i = 0; i < A; i++) full += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
        return full;
      }
      let sum = 0, valid = 0;
      for (let i = 0; i < A; i++) {
        const ay = aBaseY + i, by = s + i;
        if (aCursorRect && ay >= aCursorRect.y0 && ay < aCursorRect.y1) continue;
        if (bCursorRect && by >= bCursorRect.y0 && by < bCursorRect.y1) continue;
        sum += this._trimmedSigSAD(anchorSigs[i], haySigs[s + i]);
        valid++;
      }
      return valid < minValid ? Infinity : (sum / valid) * A;
    }

    // Full-width, stride-8 grayscale sample of one real pixel row — coarser
    // spacing than the K-sample signature, but covering the *entire* row
    // (signatures deliberately skip the margins) starting from raw RGBA
    // data rather than a precomputed signature. Used only by _denseVerify,
    // which runs a handful of times per push, so the extra cost of sampling
    // straight from pixels here is negligible.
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

    // Spot-check a claimed alignment at real-pixel resolution before
    // trusting it. Compares the rows named by `rowOffsets` (indices into the
    // anchor, chosen by _selectInfoRowOffsets for their information content
    // rather than being evenly spaced — see the file-level comment on the
    // sparse-page fix) from pixelsA[yA+j] against pixelsB[yB+j] using a plain
    // full-width SAD (see _denseSAD — deliberately NOT trimmed-group scored).
    // This is what catches a repeating-pattern (card grid) offset that
    // fooled the cheap 64-sample signature search — the 64-sample signature
    // only looks at a handful of columns, but a dense scan across the whole
    // row is far less likely to alias onto the wrong nearby card. The
    // per-row threshold is deliberately lenient enough that a cursor-sized
    // artifact landing on a spot-checked row still (usually) passes
    // outright; the 3-of-4-ish tolerance is the backstop for the rare row a
    // cursor artifact does tip over threshold — it is not what's relied on
    // to reject a wrong-card alignment (that's the threshold itself: a real
    // content mismatch fails every row). `_denseVolScale` narrows the
    // threshold to however many dense samples survive volatile-column
    // masking, same idea as `_volScale` for the signature-side comparisons.
    //
    // `aCursorRect`/`bCursorRect`, if given, exclude any spot-checked row
    // whose absolute position (yA+j or yB+j respectively) a known cursor
    // rect covers — that row's content on that side is cursor, not page
    // content, and comparing it would either falsely fail a real match or
    // falsely pass a wrong one. Requires at least MIN_INFO_ROWS surviving
    // row pairs (of however many rowOffsets were offered); fewer than that
    // is treated as "not enough evidence", not a pass.
    _denseVerify(pixelsA, yA, pixelsB, yB, rowOffsets, width, aCursorRect, bCursorRect) {
      if (rowOffsets.length === 0) return false;
      const threshold = this._denseMatchThreshold * this._denseVolScale;
      let passes = 0, valid = 0;
      for (const j of rowOffsets) {
        const ay = yA + j, by = yB + j;
        if (aCursorRect && ay >= aCursorRect.y0 && ay < aCursorRect.y1) continue;
        if (bCursorRect && by >= bCursorRect.y0 && by < bCursorRect.y1) continue;
        valid++;
        const rowA = this._denseSampleRow(pixelsA, ay * width * 4, width);
        const rowB = this._denseSampleRow(pixelsB, by * width * 4, width);
        const sad = this._denseSAD(rowA, rowB);
        if (sad < threshold) passes++;
      }
      if (valid < Math.min(rowOffsets.length, MIN_INFO_ROWS)) return false;
      return passes >= Math.ceil(valid * 0.75);
    }

    // Run an anchor search + dense verification, trying every plausible
    // signature-level offset (the winner, plus any near-tied alternative —
    // see _searchOffset) and dense-verifying every one of them (not just the
    // first to pass — see the ambiguity note below). Returns { bestS, A } on
    // success, or null.
    //
    // This is deliberately NOT "pick the single best signature offset, then
    // dense-verify only that one": periodic content (card grids, table rows)
    // can leave several offsets scoring identically at the coarse signature
    // resolution (the same trimmed-group scoring that tolerates a
    // cursor-sized artifact also erases the few samples that would
    // otherwise separate one repeat from the next), so there may be no
    // well-separated single "confident" winner to commit to up front. The
    // real disambiguation happens here, at real-pixel dense resolution,
    // where a wrong-card offset reliably fails (see _denseVerify) and the
    // true offset reliably passes. Shared by the forward path (anchor =
    // stitched tail, haystack = new frame, dense-checked against
    // _tailPixels/data), the reverse path, and the pending-chain path — kept
    // as a small helper so push() reads linearly.
    //
    // Ambiguity guard (sparse-page fix): every shortlisted offset is
    // dense-verified, not just the first that passes. If TWO OR MORE
    // distinct offsets both pass, that's treated as genuine ambiguity (most
    // likely truly periodic content at exactly the spot-checked resolution)
    // rather than picking whichever happened to be checked first — this
    // falls through to no-match/pending, the same safe path a genuinely
    // periodic page would also hit via pending chain-linking never
    // confirming a single clean offset either.
    //
    // `aBaseY`/`aCursorRect`/`bCursorRect` (all optional) thread the known
    // cursor rect(s), if any, through to both _searchOffset and
    // _selectInfoRowOffsets/_denseVerify — see their own comments.
    _confidentMatch(anchorSigs, haySigs, hayH, denseA, denseYA, denseB, denseYB, width, aBaseY, aCursorRect, bCursorRect) {
      const search = this._searchOffset(anchorSigs, haySigs, hayH, aBaseY, aCursorRect, bCursorRect);
      if (!search) return null;
      const A = anchorSigs.length;
      const rowOffsets = this._selectInfoRowOffsets(anchorSigs, aBaseY, aCursorRect);
      if (rowOffsets.length < MIN_INFO_ROWS) return null; // anchor-build should already guarantee this; defensive fallback
      // Only offers plausibly-matching content to the (relatively expensive,
      // and possibly wrong for truly unrelated content) dense verify step —
      // an offset whose own coarse signature score doesn't even look like
      // "roughly the same content" isn't worth spot-checking, and skipping
      // it here is what keeps wildly-unrelated frames (mid-scroll noise,
      // 'too-fast' territory) cheap and correctly rejected without ever
      // reaching pixel-level comparison.
      const shortlist = [{ s: search.bestS, score: search.bestScore }, ...search.candidates]
        .filter((c) => c.score / A < this._matchAvgThreshold * this._volScale)
        .sort((a, b) => a.score - b.score)
        .slice(0, MAX_DENSE_CANDIDATES);
      const passing = [];
      // [scroll-debug] per-candidate pass/fail, only collected when debugging.
      const dbgResults = this._dbg ? [] : null;
      for (const cand of shortlist) {
        const denseOK = this._denseVerify(
          denseA, denseYA(cand.s), denseB, denseYB(cand.s), rowOffsets, width, aCursorRect, bCursorRect,
        );
        if (denseOK) passing.push({ bestS: cand.s, A });
        if (dbgResults) dbgResults.push({ offset: cand.s, pass: denseOK });
      }
      if (this._dbg) {
        this.lastDebug.denseVerify = dbgResults;
        this.lastDebug.ambiguous = passing.length >= 2;
      }
      return passing.length === 1 ? passing[0] : null; // 0 = no match, >=2 = ambiguous — both fall through the same way
    }

    // Reverse (back-scroll) search: does the *tail's own beginning* reappear
    // somewhere inside the new frame? That's the back-scroll mirror image of
    // the forward search (which looks for the tail's *end* inside the new
    // frame) — and it has to be built this way round, not anchored on the
    // frame's top searched inside the tail: after an upward scroll the new
    // frame's top edge is, by definition, content *older* than anything the
    // tail (the single most-recently-aligned frame) has ever seen, so a
    // frame-top anchor could only ever line up with the tail at a negative
    // offset, which a plain forward-style non-negative search can never
    // report. The tail's top, by contrast, is guaranteed to reappear at a
    // non-negative offset inside the frame whenever the scroll-back distance
    // is less than the tail's own height — anchoring there is what makes
    // this solvable with the same non-negative sliding-window search used
    // everywhere else.
    //
    // sFrame (the found offset) is literally "how many rows we scrolled
    // back": frame row `sFrame` is where the tail's row 0 (page position T0)
    // reappears. From there the new frame's bottom edge, expressed in the
    // tail's own row-coordinate space, is (frameH - sFrame):
    //  - if that's <= tailLen, the whole frame is already covered by the
    //    tail (and, since the tail's own earlier rows were themselves laid
    //    down by the prior steady-scroll history, by the stitched output as
    //    a whole) -> nothing to add, tail must NOT move.
    //  - otherwise the frame pokes out past the tail's bottom by that many
    //    rows -> those (and only those) trailing rows are genuinely new.
    //
    // Only searched against the MAIN stitched tail, never against a pending
    // chain: pending exists specifically for frames that didn't line up
    // with the main tail at all, and a back-scroll within an as-yet
    // unconfirmed pending chain isn't distinguishable from more no-match
    // noise — it's simpler and safer to let the ordinary pending-strike
    // handling (see _pushAgainstPending) deal with it.
    _tryReverseMatch(frameSigs, data, frameH, width) {
      const tailSigs = this._tailSigs;
      if (!tailSigs) return null;
      const tailLen = tailSigs.length;
      const tailTopAnchor = this._buildAnchorGeneric(tailSigs, tailLen, true, this._tailCursorRect, 'reverse');
      if (tailTopAnchor === 'idle') return null;
      const Ad = tailTopAnchor.length;
      if (Ad > frameH) return null;
      const match = this._confidentMatch(
        tailTopAnchor, frameSigs, frameH,
        this._tailPixels, () => 0,
        data, (bestS) => bestS,
        width,
        0, this._haloForMatch(this._tailCursorRect, tailLen, 'reverse-a'), this._haloForMatch(this._curCursorRect, frameH, 'reverse-b'),
      );
      if (!match) return null;
      const sFrame = match.bestS; // rows scrolled back; frame[sFrame] === tail[0]
      const frameBottomInTail = frameH - sFrame;
      if (frameBottomInTail <= tailLen) return { rollback: true };
      return { overflow: frameBottomInTail - tailLen };
    }

    // ===== Re-localization ("revisit" fix) =====
    // Both the forward and reverse matches above are scoped to the TAIL
    // window — at most one frame's worth of rows (`_tailSigs`/`_tailPixels`,
    // the last tail-aligned frame). A settled frame that fails BOTH is
    // usually genuinely new content (the ordinary too-fast/pending case),
    // but it can also simply be further back than that one-frame window
    // reaches — e.g. the user scrolled back several frame-heights to
    // re-read something, then paused. The old behaviour fed that frame
    // straight into the pending side-chain, which assumes every no-match
    // frame is NEW content: subsequent consecutive re-read frames
    // legitimately overlap EACH OTHER (any short backward/forward
    // wheel-scroll does), so the pending chain confirms itself and flushes
    // — duplicating already-stitched content onto the main image a second
    // time. This is the E2E-observed defect this section fixes.
    //
    // _tryRelocalize searches the FULL per-row signature index (`_fullSigs`,
    // one row per already-stitched row, see its own field comment) for this
    // frame's own position, using a cheap coarse pre-filter
    // (_relocCoarseScan) to shortlist candidate offsets across a
    // many-thousand-row image, then the SAME exact scorer
    // (_scoreOffsetFull) and a dense, real-pixel spot-check (_relocDenseVerify,
    // mirroring _denseVerify) — reusing the existing SAD/dense-verify
    // machinery rather than reinventing it, per the anchor design already
    // used by the ordinary forward/reverse matchers. Ambiguity (two or more
    // offsets both pass dense verification — most likely genuinely repeated
    // page content, e.g. a quoted forum post appearing twice) is treated the
    // same conservative way _confidentMatch already treats it elsewhere:
    // fall through to no-match (here: the ordinary pending/gap path) rather
    // than guessing.
    //
    // Returns `{ stitchedY }` (the stitched row this frame's own row 0 maps
    // to) on a confident, unambiguous match, or null (this frame isn't
    // anywhere in the stitched image, OR it has no anchor-worthy content at
    // all, OR the match was ambiguous — all three are treated identically
    // by the caller: fall through to the existing pending/gap handling).
    _tryRelocalize(frameSigs, data, frameH, width) {
      const total = this._fullSigs.length;
      if (total === 0) return null;
      const cursorRect = this._curCursorRect;
      // Anchor from THIS frame's own top, growing until it clears the same
      // non-uniform/informative-row bar every other anchor in this file
      // does (see _buildAnchorGeneric) — mirrors how _tryReverseMatch
      // anchors on the tail's own top; here the frame plays that role
      // instead, since we're locating the FRAME within the full image
      // rather than the image within the frame.
      const anchor = this._buildAnchorGeneric(frameSigs, frameH, true, cursorRect, 'relocalize');
      if (anchor === 'idle') return null; // no informative content anywhere in this frame — nothing to key on
      const A = anchor.length;
      if (A > total) return null;
      // Haloed once here (see the "match-time cursor halo" note) and reused
      // for every row-exclusion use below — _selectInfoRowOffsets directly,
      // and threaded through _relocSearchRange into _relocRefine's
      // _scoreOffsetFull and _relocDenseVerify (both take an opaque
      // already-normalized rect and don't compute their own halo).
      const cursorRectHalo = this._haloForMatch(cursorRect, frameH, 'relocalize');
      const rowOffsets = this._selectInfoRowOffsets(anchor, 0, cursorRectHalo);
      if (rowOffsets.length < MIN_INFO_ROWS) return null; // anchor-build should already guarantee this; defensive fallback

      // Prefer a narrow neighbourhood around the last known revisit position
      // first — cheap, and the common case while the user keeps reading/
      // reviewing in roughly one place before scrolling further. Only fall
      // back to a full-image search if that fails (position moved further
      // than expected, or this is the first no-match frame of a fresh
      // revisit).
      if (this._revisit) {
        const nearRadius = Math.max(frameH * 4, RELOC_NEAR_RADIUS_MIN);
        const lo = Math.max(0, this._revisit.stitchedY - nearRadius);
        const hi = Math.min(total, this._revisit.stitchedY + this._revisit.frameH + nearRadius);
        if (hi - lo >= A) {
          const near = this._relocSearchRange(anchor, rowOffsets, cursorRectHalo, data, width, lo, hi);
          if (near) return near;
        }
      }
      return this._relocSearchRange(anchor, rowOffsets, cursorRectHalo, data, width, 0, total);
    }

    // Coarse-then-exact search for `anchor` (built from the current frame's
    // own top) within `_fullSigs` rows [lo, hi). See _tryRelocalize for the
    // overall rationale.
    _relocSearchRange(anchor, rowOffsets, cursorRect, data, width, lo, hi) {
      const A = anchor.length;
      if (hi - A < lo) return null;
      const coarseHits = this._relocCoarseScan(anchor, rowOffsets, lo, hi);
      if (coarseHits.length === 0) return null;
      const refined = this._relocRefine(anchor, cursorRect, coarseHits);
      if (!refined) return null;
      const shortlist = [{ s: refined.bestS, score: refined.bestScore }, ...refined.candidates]
        .filter((c) => c.score / A < this._matchAvgThreshold * this._volScale)
        .sort((a, b) => a.score - b.score)
        .slice(0, MAX_DENSE_CANDIDATES);
      if (shortlist.length === 0) return null;
      const passing = [];
      for (const cand of shortlist) {
        if (this._relocDenseVerify(anchor, rowOffsets, data, width, cand.s, cursorRect)) passing.push(cand.s);
      }
      // Same ambiguity guard as _confidentMatch: 0 = no match, >=2 = treat
      // as genuinely ambiguous (likely repeated content) rather than
      // guessing which one is real.
      if (passing.length !== 1) return null;
      return { stitchedY: passing[0] };
    }

    // Cheap full-image pre-filter: for every candidate start offset s in
    // [lo, hi-A], compare only a tiny subset of samples (`_miniIdx`, <=8 of
    // the K signature samples) on only the anchor's own informative probe
    // rows (`rowOffsets`, <=DENSE_VERIFY_ROWS) against `_fullSigs[s + j]` —
    // O((hi-lo) * rowOffsets.length * miniIdx.length) work, cheap even
    // across a many-thousand-row image (e.g. ~16000*4*8 = ~512K scalar
    // abs-diffs, well under a millisecond in practice). Deliberately loose
    // (RELOC_COARSE_SLACK) — a false positive here only costs one more exact
    // re-score in _relocRefine (bounded by RELOC_COARSE_MAX_HITS), while a
    // false negative would silently make a genuine revisit unrecoverable, so
    // this errs toward over-including. Returns up to RELOC_COARSE_MAX_HITS
    // candidates, best (lowest coarse score) first.
    _relocCoarseScan(anchor, rowOffsets, lo, hi) {
      const A = anchor.length;
      const maxS = hi - A;
      if (maxS < lo) return [];
      const miniIdx = this._miniIdx;
      const mask = this._volMask;
      const kKept = this._kKept;
      const coarseThreshold = (miniIdx.length / Math.max(1, kKept)) * this._sameRowSad * RELOC_COARSE_SLACK;
      const probes = rowOffsets.map((r) => anchor[r]);
      const full = this._fullSigs;
      const hits = [];
      for (let s = lo; s <= maxS; s++) {
        let total = 0;
        for (let j = 0; j < probes.length; j++) {
          const hayRow = full[s + rowOffsets[j]];
          const probeRow = probes[j];
          let rowScore = 0;
          for (let m = 0; m < miniIdx.length; m++) {
            const idx = miniIdx[m];
            if (mask && !mask[idx]) continue;
            rowScore += Math.abs(probeRow[idx] - hayRow[idx]);
          }
          total += rowScore;
        }
        const avg = total / probes.length;
        if (avg < coarseThreshold) hits.push({ s, score: avg });
      }
      hits.sort((a, b) => a.score - b.score);
      return hits.length > RELOC_COARSE_MAX_HITS ? hits.slice(0, RELOC_COARSE_MAX_HITS) : hits;
    }

    // Exact (non-early-exit) re-score of every coarse-filter survivor, via
    // the SAME `_scoreOffsetFull` used by the ordinary forward/reverse/
    // pending-overlap searches — no new scoring logic, just applied to a
    // different (pre-filtered) candidate list. Returns `{ bestS, bestScore,
    // candidates }` (candidates = other near-tied, non-overlapping offsets —
    // mirrors _searchOffset's own return shape so downstream shortlisting
    // logic reads the same way) or null if nothing scored finitely.
    _relocRefine(anchor, cursorRect, coarseHits) {
      const A = anchor.length;
      const minValid = Math.min(A, CURSOR_MIN_VALID_ROWS);
      const scored = coarseHits
        .map((h) => ({ s: h.s, score: this._scoreOffsetFull(anchor, this._fullSigs, h.s, A, 0, cursorRect, null, minValid) }))
        .filter((c) => Number.isFinite(c.score));
      if (scored.length === 0) return null;
      scored.sort((a, b) => a.score - b.score);
      const best = scored[0];
      const gap = Math.max(8, A >> 1);
      const marginThreshold = best.score * this._marginRatio + 1;
      const candidates = [];
      for (const c of scored) {
        if (c.s === best.s) continue;
        if (Math.abs(c.s - best.s) < gap) continue; // overlapping neighbour of the winner, not an independent alternative
        if (c.score < marginThreshold) candidates.push(c);
      }
      return { bestS: best.s, bestScore: best.score, candidates };
    }

    // Real-pixel spot-check of a shortlisted full-image offset — mirrors
    // _denseVerify, adapted for the haystack side being the (possibly
    // multi-chunk) stitched image rather than one contiguous frame buffer
    // (see _stitchedRowBytes). `rowOffsets` are indices into the anchor
    // (built from the CURRENT frame's own top, so also valid as row offsets
    // into `data`); `absS` is the candidate stitched row the anchor's row 0
    // would map to.
    _relocDenseVerify(anchor, rowOffsets, data, width, absS, cursorRect) {
      const threshold = this._denseMatchThreshold * this._denseVolScale;
      let passes = 0, valid = 0;
      for (const j of rowOffsets) {
        if (cursorRect && j >= cursorRect.y0 && j < cursorRect.y1) continue; // frame-side (anchor) row is cursor-covered
        const stitchedY = absS + j;
        if (stitchedY < 0 || stitchedY >= this._totalHeight) continue;
        const hayRowBytes = this._stitchedRowBytes(stitchedY);
        if (!hayRowBytes) continue;
        valid++;
        const rowA = this._denseSampleRow(data, j * width * 4, width);
        const rowB = this._denseSampleRow(hayRowBytes, 0, width);
        const sad = this._denseSAD(rowA, rowB);
        if (sad < threshold) passes++;
      }
      if (valid < Math.min(rowOffsets.length, MIN_INFO_ROWS)) return false;
      return passes >= Math.ceil(valid * 0.75);
    }

    // Locate stitched row `absY`'s raw RGBA bytes by walking `_chunks` (the
    // same technique the test harness's own stitchedRow() helper uses) —
    // only ever called a handful of times per relocalization event (bounded
    // by MAX_DENSE_CANDIDATES * DENSE_VERIFY_ROWS), so a linear per-call
    // chunk walk is not worth the bookkeeping a cached chunk-offset index
    // would add. Returns a subarray view (no copy) or null if out of range.
    _stitchedRowBytes(absY) {
      let y = absY;
      const rowBytes = this._width * 4;
      for (const chunk of this._chunks) {
        if (y < chunk.height) return chunk.data.subarray(y * rowBytes, y * rowBytes + rowBytes);
        y -= chunk.height;
      }
      return null;
    }

    // Copy `height` rows of RGBA data in as a new chunk, truncating and
    // flipping the at-cap flag if this would exceed MAX_HEIGHT. `cursorInfo`,
    // if given ({ rect, frameRowOffset }), is the known cursor rect (already
    // normalized) that was active on the push `dataView` came from, and the
    // row offset within THAT push's own frame that `dataView`'s row 0
    // corresponds to (dataView is often already a sub-range of a full
    // frame — e.g. only the genuinely-new tail rows). Any newly-added rows
    // the rect covers are recorded as an open "hole" (see _healHoles) rather
    // than silently baking the cursor into the stitched output forever.
    // `sigsView`, if given, is the ALREADY-COMPUTED row signatures for
    // exactly `dataView`'s rows (row-for-row, e.g. `frameSigs.slice(...)`)
    // — reused as-is to grow `_fullSigs` (see its own field comment and
    // _tryRelocalize) without recomputing them. If omitted (a caller that
    // doesn't already have them handy, or a hand-built internal/test state)
    // they're computed here instead — this keeps `_fullSigs.length` in
    // lockstep with `_totalHeight`/`_chunks` unconditionally, which
    // _tryRelocalize's row-index math depends on.
    _appendRows(dataView, height, statusIfOk, cursorInfo, sigsView) {
      if (height <= 0) return 'idle';
      let addHeight = height;
      let hitCap = false;
      const startTotal = this._totalHeight;
      const contentCap = MAX_HEIGHT - this._fixedTop - this._fixedBottom;
      if (this._totalHeight + addHeight >= contentCap) {
        addHeight = contentCap - this._totalHeight;
        hitCap = true;
      }
      if (addHeight <= 0) { this._atCap = true; return 'at-cap'; }
      const rowBytes = this._width * 4;
      const copy = addHeight === height ? dataView.slice() : dataView.slice(0, addHeight * rowBytes);
      this._chunks.push({ data: copy, height: addHeight });
      this._totalHeight += addHeight;

      const sigsForFull = sigsView ? sigsView : this._computeRowSignatures(dataView, addHeight);
      for (let i = 0; i < addHeight; i++) this._fullSigs.push(sigsForFull[i]);

      if (cursorInfo && cursorInfo.rect) {
        const rect = cursorInfo.rect;
        const loK = Math.max(0, rect.y0 - cursorInfo.frameRowOffset);
        const hiK = Math.min(addHeight, rect.y1 - cursorInfo.frameRowOffset);
        if (hiK > loK) {
          this._holes.push({
            stitchedY0: startTotal + loK,
            stitchedY1: startTotal + hiK,
            x0: rect.x0,
            x1: rect.x1,
          });
          // [scroll-debug] record the open event before the MAX_HOLES shift
          // below might drop the oldest entry — this event log is a diagnostic
          // trail, not the live hole list, so it's fine for it to outlive a
          // dropped hole.
          if (this._dbg) this.lastDebug.holeEvents.push({ type: 'open', y0: startTotal + loK, y1: startTotal + hiK });
          if (this._holes.length > MAX_HOLES) this._holes.shift();
        }
      }

      if (hitCap) { this._atCap = true; return 'at-cap'; }
      return statusIfOk;
    }

    // Build a fresh single-frame pending block out of a frame that matched
    // neither the main tail nor (if one existed) the previous pending tail.
    // `cursorRect` is this push's known cursor rect (already normalized),
    // recorded per-chunk so a later flush can still hole-track correctly.
    // `headSigs`/`headCursorRect` snapshot this very first frame's own
    // signatures/cursor rect and are never touched again for this block's
    // lifetime — see the `_pending` field comment in the constructor and
    // _computePendingOverlapTrim for why the flush step needs them.
    //
    // Each chunk keeps its FULL captured frame in `data` (not just whatever
    // sub-range ends up appended to the stitched image) plus `appendFrom`/
    // `appendHeight` marking which rows of it are genuinely new (the rest
    // duplicate the previous chunk's own tail and must never be re-appended,
    // see _flushPending) — this is what makes the A1 cross-frame hole-heal
    // possible (see _flushPending's healSources loop): a hole opened by an
    // earlier chunk's own cursor rect is frequently visible, cursor-free, in
    // a LATER chunk's full frame even though that later chunk's own
    // *appended* rows never overlap the hole's stitched position — without
    // keeping the whole frame around there would be nothing to heal it with.
    // No extra long-lived memory results: the pending chain is always
    // flushed (or dropped) shortly after, and this is exactly the pixel data
    // each push already held in scope anyway (previously truncated down to
    // `appendHeight` rows before being retained; now retained in full for the
    // pending chain's bounded lifetime only).
    // `chunks[*].sigs` stashes each chunk's own full-frame row signatures
    // (already computed by the push that produced it) so a later
    // _flushPending doesn't need to recompute them to grow `_fullSigs` — see
    // its own comment.
    _makePendingBlock(data, frameH, frameSigs, cursorRect) {
      return {
        chunks: [{ data: data.slice(), height: frameH, cursorRect, appendFrom: 0, appendHeight: frameH, sigs: frameSigs }],
        totalH: frameH,
        tailSigs: frameSigs,
        tailPixels: data.slice(),
        tailCursorRect: cursorRect,
        headSigs: frameSigs,
        headCursorRect: cursorRect,
      };
    }

    // Locate stitched rows [y0, y1) x [x0, x1) inside `this._chunks` (a hole
    // never spans more than one chunk in practice — see _appendRows, which
    // is the only place a hole gets created and always within a single
    // freshly-pushed chunk — but this walks generically off current stitched
    // coordinates rather than caching a chunk index, the same technique the
    // test harness's stitchedRow() helper uses) and overwrite them with the
    // corresponding pixels from `srcData`, whose row `srcRowOffset` aligns
    // with stitched row `y0`.
    _copyIntoStitched(y0, y1, x0, x1, srcData, srcRowOffset, width) {
      const rowBytes = width * 4;
      let chunkStartY = 0;
      for (const chunk of this._chunks) {
        const chunkEndY = chunkStartY + chunk.height;
        const oy0 = Math.max(y0, chunkStartY);
        const oy1 = Math.min(y1, chunkEndY);
        if (oy1 > oy0) {
          for (let y = oy0; y < oy1; y++) {
            const dstBase = (y - chunkStartY) * rowBytes;
            const srcBase = ((y - y0) + srcRowOffset) * rowBytes;
            for (let x = x0; x < x1; x++) {
              const dp = dstBase + x * 4, sp = srcBase + x * 4;
              chunk.data[dp] = srcData[sp];
              chunk.data[dp + 1] = srcData[sp + 1];
              chunk.data[dp + 2] = srcData[sp + 2];
              chunk.data[dp + 3] = srcData[sp + 3];
            }
          }
        }
        chunkStartY = chunkEndY;
        if (chunkStartY >= y1) break;
      }
    }

    // Try to heal any open cursor holes using the CURRENT frame — called
    // once per push, from push()'s bottom section, whenever `_tailAligned`
    // is true (the frame's bottom is known to equal the stitched output's
    // bottom: a first/appended/seam push, a confident forward-idle match,
    // or a fast-idle push carrying forward an alignment established
    // earlier — see push() for the exact derivation). For each open hole:
    // if its stitched rows are (fully) visible in this frame AND this
    // frame's own cursor rect (if any) doesn't cover them again, the hole's
    // x-range gets copied in from this frame's clean pixels and the hole is
    // closed; otherwise it's left open for a later push to try again (or,
    // if none ever does, left as-is — see the file-level "Known remaining
    // limitations" note).
    //
    // The "still covered by this push's own cursor" check must test BOTH
    // axes of the current cursor rect against the hole, not just Y (defect
    // fix — see the file-level comment's cursor-hole section): a hole only
    // remains genuinely dirty if the current cursor rect overlaps its rows
    // *and* its columns. A real cursor very often drifts sideways (a small
    // hand-tremor while scrolling with a wheel, or the user simply reading
    // across a line) while staying at roughly the same on-screen height —
    // an earlier version of this check only compared the Y ranges, so any
    // later push whose cursor merely shared a Y band with an open hole (even
    // parked at a completely different X, nowhere near the hole's columns)
    // was wrongly treated as "still occluded" and the hole could never heal,
    // even though this frame's pixels at the hole's own x0..x1 columns were
    // already perfectly clean. Requiring an actual 2D rectangle overlap
    // (both axes) before treating the hole as blocked is what a real cursor
    // rect vs. a stored hole rect should be tested against in the first
    // place — a Y-only test was simply an incomplete port of that check.
    // Generalized core: `frameBase` is the stitched row that `data`'s row 0
    // maps to (the ordinary per-push case is `this._totalHeight - frameH`,
    // see `_healHoles` below, but A1's cross-frame pending-flush heal needs
    // to pass an arbitrary base — a pending chunk's full frame maps onto
    // stitched rows that are generally NOT anchored at the current
    // `_totalHeight`, since the chunk may be one of several appended earlier
    // in the very same flush). `cr`, if given, is the normalized cursor rect
    // (if any) that was active on the push which produced `data` — same
    // both-axes-must-overlap gating as before.
    _healHolesFrom(data, frameBase, frameH, width, cr) {
      if (this._holes.length === 0) return;
      const remaining = [];
      for (const hole of this._holes) {
        const fy0 = hole.stitchedY0 - frameBase;
        const fy1 = hole.stitchedY1 - frameBase;
        if (fy0 < 0 || fy1 > frameH) { remaining.push(hole); continue; } // not (fully) in view this source
        // Still covered by this push's own cursor only if the cursor rect
        // overlaps BOTH the hole's rows (fy0/fy1) AND its columns
        // (hole.x0/x1) — an overlap in just one axis means the cursor and
        // the hole don't actually share any pixels.
        if (cr && fy0 < cr.y1 && fy1 > cr.y0 && hole.x0 < cr.x1 && hole.x1 > cr.x0) {
          remaining.push(hole);
          continue;
        }
        this._copyIntoStitched(hole.stitchedY0, hole.stitchedY1, hole.x0, hole.x1, data, fy0, width);
        // [scroll-debug]
        if (this._dbg) this.lastDebug.holeEvents.push({ type: 'close', y0: hole.stitchedY0, y1: hole.stitchedY1 });
      }
      this._holes = remaining;
    }

    // Ordinary per-push heal: `data`/`frameH` is THIS push's own full frame,
    // known (via `_tailAligned`) to have its bottom row equal to the
    // stitched output's current bottom row — see the file-level comment and
    // push()'s bottom section.
    _healHoles(data, frameH, width) {
      this._healHolesFrom(data, this._totalHeight - frameH, frameH, width, this._curCursorRect);
    }

    // Relaxed tail anchor for the pending-flush overlap search (see
    // _computePendingOverlapTrim / the file-level comment on defect 1's
    // duplicate-content fix). Unlike _buildAnchor()/_buildAnchorGeneric, this
    // does NOT require the anchor to be non-uniform or to contain
    // MIN_INFO_ROWS informative rows: the bug this exists to catch reproduces
    // specifically inside a blank/uninformative region — exactly where that
    // stricter bar refuses to match anything at all. It's simply the last
    // (up to) ANCHOR_ROWS rows of the main tail, however flat they are;
    // trusting a match found against it is instead gated on the match's own
    // signature score being good (see _computePendingOverlapTrim), not on
    // the anchor's content being informative. Returns null only when there's
    // no tail yet.
    _buildRelaxedTailAnchor() {
      if (!this._tailSigs) return null;
      const tailLen = this._tailSigs.length;
      const a = Math.min(ANCHOR_ROWS, tailLen);
      if (a <= 0) return null;
      return this._tailSigs.slice(tailLen - a, tailLen);
    }

    // Before flushing a pending chain onto the main image, check whether the
    // chain's own first frame (`pending.headSigs`/`headCursorRect` — fixed
    // for the block's lifetime, see the constructor's `_pending` comment)
    // actually starts with rows that already exist at the end of the main
    // tail. This is the fix for the duplicate-content bug (defect 1): a
    // frame can fail the strict forward-match anchor bar (not enough
    // informative rows — e.g. the overlap sits inside a large blank band)
    // and still land in pending, even though most of its top genuinely
    // duplicates the tail's own ending; appending it in full then bakes in a
    // visible repeated band once a later frame confirms the chain.
    //
    // Deliberately relaxed relative to the ordinary forward matcher: no
    // informative-row/uniformity requirement on the anchor (see
    // _buildRelaxedTailAnchor) and no dense-verify / ambiguity veto — this
    // is a best-effort heuristic, not a confidence-graded match, so it only
    // trusts a signature-level score that is ALREADY good on its own
    // (`_matchAvgThreshold`, the same "worth trusting" bar used elsewhere).
    // Finding nothing that clears that bar leaves the old append-everything
    // behaviour untouched (the safe default — see the method's callers).
    //
    // Ties (multiple offsets scoring equally well, e.g. blank-vs-blank) are
    // broken toward the LARGEST overlap: skipping more rows is only ever
    // safe here when both sides are indistinguishable content in the first
    // place (this is exactly the "score near 0" case), so preferring the
    // bigger skip is the most conservative de-duplication available, while
    // an unrecoverable duplicate band is the definitely-visible failure mode
    // this exists to prevent.
    //
    // Returns the number of rows (>= 0, already clamped to the pending
    // block's total height) to drop off the very front of the pending chain
    // before appending it.
    _computePendingOverlapTrim(pending) {
      if (!pending.headSigs || pending.headSigs.length === 0) return 0;
      const anchor = this._buildRelaxedTailAnchor();
      if (!anchor) return 0;
      const A = anchor.length;
      const tailLen = this._tailSigs.length;
      const aBaseY = tailLen - A;
      const search = this._searchOffset(
        anchor, pending.headSigs, pending.headSigs.length,
        aBaseY,
        this._haloForMatch(this._tailCursorRect, tailLen, 'overlap-trim-a'),
        this._haloForMatch(pending.headCursorRect, pending.headSigs.length, 'overlap-trim-b'),
      );
      if (!search) return 0;
      const threshold = this._matchAvgThreshold * this._volScale;
      const scoreOk = (sc) => Number.isFinite(sc) && (sc / A) < threshold;
      let bestOverlapS = -1;
      if (scoreOk(search.bestScore)) bestOverlapS = search.bestS;
      for (const c of search.candidates) {
        if (scoreOk(c.score) && c.s > bestOverlapS) bestOverlapS = c.s;
      }
      if (bestOverlapS < 0) return 0;
      return Math.min(bestOverlapS + A, pending.totalH);
    }

    // Flush the entire pending chain onto the main stitched image as one
    // seam (the chain's own internal frame-to-frame boundaries are already
    // contiguous — each chunk past the first is exactly the new rows a
    // forward match confirmed against the previous chunk's tail — so only
    // the join between the OLD main tail and the pending chain's first
    // chunk is a genuine discontinuity). Before appending, trims off any
    // rows at the very start of the chain that a relaxed overlap search
    // finds already exist at the end of the main tail (see
    // _computePendingOverlapTrim — this is the fix for the duplicate-content
    // bug, defect 1). Leaves the main tail pointed at the pending chain's
    // own tail and clears pending state.
    //
    // A1 fix (cross-frame hole heal within one flush): each chunk's `data`
    // is now its FULL captured frame (see _makePendingBlock /
    // _pushAgainstPending), not just the rows this loop actually splices
    // into the stitched image — that's what lets the second pass below
    // attempt to heal any hole opened by chunk k's own cursor rect using
    // chunk k+1, k+2, ...'s full pixels, which very often show the exact
    // same stitched rows cursor-free once the (fixed, on-screen) cursor's
    // position relative to the SCROLLING content has moved on. Without this,
    // a hole opened mid-flush would immediately fall outside `_healHoles`'
    // single-frame "last frame IS the stitched tail" window the moment the
    // pending chain's totalHeight jumps onto the main image in one shot,
    // and could never be healed by anything later (see the file-level
    // comment's A1 section).
    _flushPending() {
      const pending = this._pending;
      let status = 'seam';
      let remainingSkip = this._computePendingOverlapTrim(pending);
      let anyAppended = false;
      const rowBytes = this._width * 4;
      // { data (full chunk frame), frameBase (stitched row chunk.data's row
      // 0 maps to), frameH, cursorRect } per chunk that actually contributed
      // (or was skipped as a pure duplicate) — used by the healing pass
      // below, after every chunk has been spliced in and totalHeight is
      // final for this flush.
      const healSources = [];
      for (const chunk of pending.chunks) {
        let appendFrom = chunk.appendFrom, appendHeight = chunk.appendHeight;
        if (remainingSkip > 0) {
          if (remainingSkip >= appendHeight) {
            remainingSkip -= appendHeight;
            continue; // whole chunk's new content is a duplicate — skip appending it entirely
          }
          appendFrom += remainingSkip;
          appendHeight -= remainingSkip;
          remainingSkip = 0;
        }
        const startTotal = this._totalHeight;
        const dataForAppend = appendFrom > 0 ? chunk.data.subarray(appendFrom * rowBytes) : chunk.data;
        const cursorInfo = chunk.cursorRect ? { rect: chunk.cursorRect, frameRowOffset: appendFrom } : null;
        // `chunk.sigs`, if present, is that chunk's own full-frame row
        // signatures (stashed at pending-build time — see _makePendingBlock /
        // _pushAgainstPending) — reused here instead of recomputing. Falls
        // back to _appendRows' own on-the-fly computation when absent (e.g.
        // a pending block fabricated directly by a test), never skipping
        // `_fullSigs` maintenance.
        const sigsView = chunk.sigs ? (appendFrom > 0 ? chunk.sigs.slice(appendFrom) : chunk.sigs) : null;
        const r = this._appendRows(dataForAppend, appendHeight, 'seam', cursorInfo, sigsView);
        anyAppended = true;
        // chunk.data's row 0 maps to stitched row (startTotal - appendFrom) —
        // see _appendRows: chunk.data row `appendFrom` becomes stitched row
        // `startTotal`, and the mapping is linear in row index.
        healSources.push({ data: chunk.data, frameBase: startTotal - appendFrom, frameH: chunk.height, cursorRect: chunk.cursorRect || null });
        if (r === 'at-cap') { status = 'at-cap'; break; }
      }
      // Defensive only — a chain confirmed by a genuine forward match onto
      // its own tail (see _pushAgainstPending) always has new content past
      // whatever the overlap trim removed, so this shouldn't normally
      // trigger; if it somehow does, treat it like nothing happened rather
      // than mis-reporting a seam for zero appended rows.
      if (!anyAppended) status = 'idle';
      // Cross-frame heal pass (A1): walk the chain's own full frames, in
      // order, against whatever holes are STILL open (including ones opened
      // by an earlier chunk in this very same loop above) — a later chunk's
      // cursor rect has typically moved (relative to the now-different
      // visible content) away from an earlier chunk's hole. The final chunk
      // is the same frame push()'s own bottom-section `_healHoles(data,
      // frameH, width)` call will ALSO try (using the full, untruncated
      // current-push frame and `_curCursorRect`) once this method returns
      // and `_tailAligned` is set — harmless redundancy, not a correctness
      // issue (a hole either heals here first or there next, never both).
      for (const src of healSources) {
        this._healHolesFrom(src.data, src.frameBase, src.frameH, this._width, src.cursorRect);
      }
      this._tailSigs = pending.tailSigs;
      this._tailPixels = pending.tailPixels;
      this._tailCursorRect = pending.tailCursorRect;
      this._pending = null;
      this._pendingStrike = 0;
      return status;
    }

    _discardPending() {
      this._pending = null;
      this._pendingStrike = 0;
    }

    // Called once the current frame has failed to align with the main
    // stitched tail (forward or reverse). Chains it against the pending
    // side-buffer instead of dropping it outright — see the file-level
    // comment on pending chain-linking for the rationale.
    _pushAgainstPending(frameSigs, data, frameH, width) {
      // This frame didn't re-localize anywhere in the already-stitched image
      // either (see _pushAgainstTail's caller) — it's genuinely new/unseen
      // content, so any prior re-localization tracking is no longer relevant.
      this._revisit = null;
      // Defect B: neither the pending side-chain's own internal linking nor
      // its eventual flush preserves the plain-forward frame<->stitched-row
      // relationship _verifyAndPatchLastAppend depends on — invalidate
      // whatever the main tail's last plain-forward push may have staged.
      this._lastAppendRange = null;
      if (!this._pending) {
        this._pending = this._makePendingBlock(data, frameH, frameSigs, this._curCursorRect);
        this._pendingStrike = 0;
        this.lastDebug.path = 'pending-new'; // [scroll-debug]
        return 'too-fast';
      }

      const pending = this._pending;
      const anchor = this._buildAnchorGeneric(pending.tailSigs, pending.tailSigs.length, false, pending.tailCursorRect, 'pending');
      const aBaseY = anchor === 'idle' ? 0 : pending.tailSigs.length - anchor.length;
      const match = anchor === 'idle' ? null : this._confidentMatch(
        anchor, frameSigs, frameH,
        pending.tailPixels, () => aBaseY,
        data, (bestS) => bestS,
        width,
        aBaseY,
        this._haloForMatch(pending.tailCursorRect, pending.tailSigs.length, 'pending-a'),
        this._haloForMatch(this._curCursorRect, frameH, 'pending-b'),
      );

      if (match) {
        this.lastDebug.path = 'pending-chain'; // [scroll-debug]
        const newStart = match.bestS + match.A;
        if (newStart >= frameH) return 'too-fast'; // confirmed same content as pending's tail, but nothing new yet — keep waiting
        // Keep the FULL frame (not just the newly-confirmed rows) — see the
        // A1 comment on _makePendingBlock for why: `appendFrom`/`appendHeight`
        // mark which rows are genuinely new (what _flushPending actually
        // splices into the stitched image), while the untouched leading rows
        // [0, newStart) — which duplicate this chain's own previous tail —
        // stick around only long enough to serve as a cross-frame hole-heal
        // source for whatever the PREVIOUS chunk's cursor rect may have
        // covered.
        pending.chunks.push({
          data: data.slice(), height: frameH,
          cursorRect: this._curCursorRect, appendFrom: newStart, appendHeight: frameH - newStart,
          sigs: frameSigs,
        });
        pending.totalH += frameH - newStart;
        pending.tailSigs = frameSigs;
        pending.tailPixels = data.slice();
        pending.tailCursorRect = this._curCursorRect;
        // A real forward match against pending's own tail is what proves
        // this wasn't just noise — flush the whole chain now. (Hole-healing
        // is centralized in push(), gated on `_tailAligned` — see its
        // bottom section — rather than called from here directly.)
        return this._flushPending();
      }

      this.lastDebug.path = 'no-match'; // [scroll-debug]
      this._pendingStrike++;
      if (this._pendingStrike >= PENDING_STRIKE_AT) {
        // Pending was never confirmed by a second, chaining frame — rather
        // than force it onto the main image (which would bake in a wrong
        // guess), drop it and start a fresh chain from the current frame.
        this._pending = this._makePendingBlock(data, frameH, frameSigs, this._curCursorRect);
        this._pendingStrike = 0;
      }
      return 'too-fast';
    }

    // ===== Defect B: transition-frame ghosting-band fix =====
    // A smooth-scroll animation (as opposed to instant-jump scrolling) means
    // a captured frame can occasionally land mid-transition: some rows are a
    // partial blend of two different scroll positions rather than a single
    // clean frame. Nothing above this point can catch that from a SINGLE
    // frame alone — a blended row is still internally consistent (neighbours
    // within the SAME frame just look like a normal, if slightly soft,
    // page), so there is no "this row is bad" signal available in isolation.
    //
    // The fix instead verifies RETROACTIVELY, one push later: the rows most
    // recently spliced in by an ordinary forward match are remembered
    // (`_lastAppendRange`, set ONLY by the plain forward-append path — see
    // _pushAgainstTail below), and the very next push that ALSO takes the
    // plain forward path re-derives where those exact rows should reappear
    // in ITS OWN frame (via the frame<->stitched-row relationship every
    // forward match already implies — see _frameToStitchedOffset) and
    // compares them at signature resolution (_verifyAndPatchLastAppend). A
    // confirmed match is a no-op — the overwhelming common case, since real
    // content really was stable — so normal (non-animated) scrolling is
    // completely unaffected: no extra search, no change to any push's
    // reported status or totalHeight, byte-identical output. A mismatch
    // means the previous push's frame most likely captured a transitional
    // blend; the suspect stitched rows are patched in place with the
    // (later, presumably settled) current frame's own version of the same
    // content, via _copyIntoStitched — the same primitive already used for
    // cursor-hole healing.
    //
    // Deliberately scoped to ONLY the plain forward-match path (not reverse,
    // pending, or a cap-truncated append): those are comparatively rare and
    // each has its own frame/stitched-row relationship that would need
    // separate bookkeeping to track safely, whereas the ordinary steady-
    // scroll forward path is both the overwhelmingly common case AND
    // precisely the one a smooth-scroll animation exercises on every single
    // push — scoping the fix here keeps the change small while still
    // addressing the reported defect. See _pushAgainstTail for exactly where
    // `_lastAppendRange` gets set/cleared/verified.
    _frameToStitchedOffset(totalHeightBefore, bestS, A) {
      // A forward match's newly-appended rows are frame rows
      // [bestS+A, frameH) mapping onto stitched rows
      // [totalHeightBefore, totalHeightBefore + (frameH - bestS - A)) — i.e.
      // frame row f maps onto stitched row (f + totalHeightBefore - bestS - A)
      // for ANY f in that frame (not just the newly-appended range), so this
      // additive offset is exactly what both _verifyAndPatchLastAppend calls
      // need to translate a stitched row range into either push's own frame
      // coordinates.
      return totalHeightBefore - bestS - A;
    }

    // `bestS2`/`A2`/`totalHeightBefore2` are THIS push's own forward-match
    // results (before anything else about this push mutates state);
    // `frameSigs2`/`data2`/`frameH2`/`width` are this push's own frame. Does
    // nothing if there's no staged range, if this frame doesn't reach far
    // enough down to cover it, or if this push's own cursor rect might
    // contaminate the comparison/patch (see the cursor guard below) — all
    // conservative "leave it alone" outcomes, never a false patch.
    _verifyAndPatchLastAppend(bestS2, A2, totalHeightBefore2, frameSigs2, data2, frameH2, width) {
      const prev = this._lastAppendRange;
      if (!prev) return;
      const offset2 = this._frameToStitchedOffset(totalHeightBefore2, bestS2, A2);
      const f2y0 = prev.stitchedY0 - offset2;
      const f2y1 = prev.stitchedY1 - offset2;
      if (f2y0 < 0 || f2y1 > frameH2) return; // this push's frame doesn't reach that far — no evidence either way
      // A cursor rect over any of these rows on THIS push could contaminate
      // either side of the check (falsely fail a good match, since the
      // sig-level comparison isn't cursor-masked here — see below — or,
      // worse, falsely "patch" clean content with cursor pixels) — skip
      // entirely rather than risk it; the range is superseded by this push's
      // own new staged range regardless (see _pushAgainstTail), so nothing
      // is lost long-term, just this one verification opportunity. Haloed
      // (see the "match-time cursor halo" note) since a hover highlight/
      // tooltip just outside the cursor's own exact rectangle is just as
      // capable of producing a false ghost-patch mismatch here as the
      // cursor pixels themselves.
      const cr = this._haloForMatch(this._curCursorRect, frameH2, 'ghost-verify');
      if (cr && f2y0 < cr.y1 && f2y1 > cr.y0) return;
      const n = f2y1 - f2y0;
      // Sample rather than compare every row of a potentially large staged
      // range (see GHOST_VERIFY_MAX_ROWS) — but bias the sample toward the
      // range's own most INFORMATION-bearing rows (same principle as
      // _selectInfoRowOffsets' sparse-page fix), not blind striding: the
      // reported defect is a ghosting band as narrow as 1-2 rows — a handful
      // of evenly-strided samples across a 100-500 row staged range could
      // easily straddle right past it, especially on a mostly-blank page
      // where most rows carry no content for a blend to visibly smudge in
      // the first place.
      const scored = [];
      for (let i = 0; i < n; i++) {
        const score = this._infoScore(prev.sigs[i], this._volMask);
        if (score > INFO_ROW_THRESHOLD) scored.push({ i, score });
      }
      scored.sort((a, b) => b.score - a.score);
      let rows = scored.slice(0, GHOST_VERIFY_MAX_ROWS).map((s) => s.i);
      if (rows.length === 0) {
        // No informative rows at all (e.g. a big blank band) — nothing a
        // blend could visibly smudge either, but keep SOME coverage via a
        // plain stride sample rather than skipping verification outright.
        const samples = Math.min(n, GHOST_VERIFY_MAX_ROWS);
        const stride = Math.max(1, Math.floor(n / samples));
        for (let i = 0; i < n; i += stride) rows.push(i);
      }
      // Per-ROW pass/fail against the same "is this the same row" bar used
      // elsewhere (_sameRowSad), NOT an average across the sampled rows —
      // an averaged score is exactly the sparse-content trap this file's
      // OWN dense-verify step was already fixed for once (see the
      // file-level comment on the sparse-page fix): a ghosting band as
      // narrow as 1-2 rows out of a 100-500 row staged range would get
      // diluted into an unremarkable average by the dozens of other,
      // perfectly-matching rows sharing the same average. A single sampled
      // row failing this bar is treated as reason enough to patch the WHOLE
      // staged range (see _copyIntoStitched below) — deliberately blunt
      // (rather than trying to patch just the offending sub-range) since a
      // real transitional frame corrupts an unpredictable, arbitrary sliver
      // of the batch and re-copying the rest with this frame's own (already
      // confirmed-matching, since it passed the anchor/dense-verify above)
      // content is harmless: identical value in, identical value out.
      const rowThreshold = this._sameRowSad * this._volScale;
      let mismatch = false;
      for (const i of rows) {
        if (this._trimmedSigSAD(prev.sigs[i], frameSigs2[f2y0 + i]) >= rowThreshold) { mismatch = true; break; }
      }
      if (!mismatch) return; // every sampled row confirmed stable — no patch needed (the common, unaffected case)
      // Mismatch — the previously-appended rows likely came from a
      // transitional blend frame. Patch them in place with this (later,
      // presumably settled) frame's own version of the same content.
      this._copyIntoStitched(prev.stitchedY0, prev.stitchedY1, 0, width, data2, f2y0, width);
      if (this._dbg) this.lastDebug.ghostPatch = { y0: prev.stitchedY0, y1: prev.stitchedY1 }; // [scroll-debug]
    }

    // Splice in the middle of the verified overlap, not at the old bottom.
    // The fresh frame reveals content behind a bottom-floating widget in
    // the previous frame. Replacing this overlap retires that older widget
    // instead of baking one copy into every appended strip. No inpainting:
    // all replacement pixels come from this aligned, stable capture; the
    // final still-covered widget remains as captured.
    _refreshForwardOverlap(frameSigs, data, frameH, width, overlap) {
      if (!this._tailSigs || this._tailSigs.length !== frameH || overlap <= 0 || overlap >= frameH) return;
      // A stationary header must not be copied into an interior seam even
      // if whole-frame chrome separation was blocked by a fixed sidebar.
      let headerEnd = 0;
      while (headerEnd < overlap
        && this._rawRowDiff(this._tailSigs[headerEnd], frameSigs[headerEnd]) <= 0.25) headerEnd++;
      const start = Math.max(Math.ceil(overlap / 2), headerEnd);
      if (start >= overlap) return;
      const base = this._totalHeight - overlap;
      const cr = this._haloForMatch(this._curCursorRect, frameH, 'overlap-refresh');
      const copy = (y0, y1, x0, x1) => {
        if (y1 > y0 && x1 > x0) this._copyIntoStitched(base + y0, base + y1, x0, x1, data, y0, width);
      };
      if (!cr || cr.y1 <= start || cr.y0 >= overlap) {
        copy(start, overlap, 0, width);
      } else {
        const y0 = Math.max(start, cr.y0), y1 = Math.min(overlap, cr.y1);
        copy(start, y0, 0, width);
        copy(y0, y1, 0, cr.x0);
        copy(y0, y1, cr.x1, width);
        copy(y1, overlap, 0, width);
      }
      // Relocalization must index the composited output, including any old
      // clean pixels retained beneath the current cursor, not a raw frame.
      for (let y = start; y < overlap; y++) {
        const row = frameSigs[y].slice();
        if (cr && y >= cr.y0 && y < cr.y1) {
          const previous = this._fullSigs[base + y];
          for (let i = 0; i < this._k; i++) {
            if (this._cols[i] >= cr.x0 && this._cols[i] < cr.x1) row[i] = previous[i];
          }
        }
        this._fullSigs[base + y] = row;
      }
      if (this._dbg) this.lastDebug.overlapRefresh = { start: base + start, end: base + overlap };
    }

    // A fixed floating widget can contaminate the bottom anchor while a
    // fixed header deceptively passes the reverse search at offset zero.
    // Recover only when TWO separated interior anchors independently pass
    // the existing unique-candidate + dense-pixel checks and agree exactly
    // on the displacement. Conflicting moving anchors veto the recovery;
    // blank bands and stationary chrome never vote for forward progress.
    _tryInteriorForwardMatch(frameSigs, data, frameH, width) {
      const tail = this._tailSigs;
      if (!tail || tail.length !== frameH || frameH < ANCHOR_ROWS * 4) return null;
      const A = ANCHOR_ROWS;
      const aCursor = this._haloForMatch(this._tailCursorRect, frameH, 'interior-a');
      const bCursor = this._haloForMatch(this._curCursorRect, frameH, 'interior-b');
      const votes = [];
      let shift = null;
      for (const fraction of [0.2, 0.4, 0.6, 0.8]) {
        const start = Math.round((frameH - A) * fraction);
        const anchor = tail.slice(start, start + A);
        const candidate = this._confidentMatch(
          anchor, frameSigs, frameH, this._tailPixels, () => start,
          data, s => s, width, start, aCursor, bCursor,
        );
        if (!candidate) continue;
        const delta = start - candidate.bestS;
        if (delta === 0) continue;
        if (delta < 0 || delta > frameH * 0.65) return null;
        if (shift !== null && delta !== shift) return null;
        shift = delta;
        votes.push(start);
      }
      if (votes.length < 2 || votes.at(-1) - votes[0] < Math.max(A, frameH * 0.15)) return null;
      if (this._dbg) this.lastDebug.interiorMatch = { shift, anchors: votes };
      // The append path needs the position of the OLD viewport's bottom,
      // not the end of an interior anchor. No interior rows are appended.
      return { bestS: frameH - shift - A, A };
    }

    // Try the main stitched tail (forward, then reverse); on failure, fall
    // through to the pending chain. Called only once we already know this
    // isn't the very first frame of the session and isn't frame-identical
    // to the immediately previous push.
    _pushAgainstTail(frameSigs, data, frameH, width) {
      const anchor = this._buildAnchor();
      let match = null;
      let tailStartY = 0;
      const edgeMatch = this._edgeFirstMatch;
      this._edgeFirstMatch = null;
      if (edgeMatch && this._framesLookIdentical(edgeMatch.sigs, frameSigs)) {
        // The fixed-edge probe already proved this exact displacement over
        // the full overlap. Reuse it only after the frame passes the stable
        // gate, so similar thumbnails cannot turn that forward move into a
        // spurious reverse/idle match under the normal looser tolerances.
        const A = Math.min(ANCHOR_ROWS, frameH - edgeMatch.shift);
        match = { bestS: frameH - edgeMatch.shift - A, A };
      } else if (anchor !== 'idle') {
        tailStartY = this._tailSigs.length - anchor.length;
        match = this._confidentMatch(
          anchor, frameSigs, frameH,
          this._tailPixels, () => tailStartY,
          data, (bestS) => bestS,
          width,
          tailStartY,
          this._haloForMatch(this._tailCursorRect, this._tailSigs.length, 'tail-forward-a'),
          this._haloForMatch(this._curCursorRect, frameH, 'tail-forward-b'),
        );
      }

      if (!match) match = this._tryInteriorForwardMatch(frameSigs, data, frameH, width);

      if (match) {
        this.lastDebug.path = 'forward'; // [scroll-debug]
        this._discardPending(); // a direct main-tail match means any held pending chain was noise (or the user scrolled back past it) — either way it must not get baked in later
        // A genuine forward match against the REAL tail means we're no
        // longer reviewing/reading back through already-stitched content —
        // clear any re-localization tracking (see _tryRelocalize / the
        // `_revisit` field comment).
        this._revisit = null;
        // Defect B: retroactively verify (and, if needed, patch) whatever
        // range the PREVIOUS plain-forward push staged — must happen before
        // `_tailSigs`/`_tailPixels`/`_totalHeight` below change, using THIS
        // push's own fresh match results. See _verifyAndPatchLastAppend.
        const totalHeightBefore = this._totalHeight;
        this._verifyAndPatchLastAppend(match.bestS, match.A, totalHeightBefore, frameSigs, data, frameH, width);
        const newStart = match.bestS + match.A;
        this._refreshForwardOverlap(frameSigs, data, frameH, width, newStart);
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
        this._tailCursorRect = this._curCursorRect;
        if (newStart >= frameH) {
          // Matched, but frame has no content past the anchor — the frame's
          // bottom coincides with the stitched tail's bottom, so any open
          // holes now within this frame's view can potentially be healed
          // (see push()'s bottom section — centralized there via
          // `_tailAligned`, not called from here directly).
          this._lastAppendRange = null; // nothing new this push — nothing to stage for a future verification
          return 'idle';
        }
        const rowBytes = width * 4;
        const newRows = data.subarray(newStart * rowBytes, frameH * rowBytes);
        const cursorInfo = this._curCursorRect ? { rect: this._curCursorRect, frameRowOffset: newStart } : null;
        const beforeAppendTotal = this._totalHeight;
        const status = this._appendRows(newRows, frameH - newStart, 'appended', cursorInfo, frameSigs.slice(newStart, frameH));
        // Only stage a genuinely successful, non-truncated append — an
        // 'at-cap' truncation means the session is ending anyway (no future
        // push will ever verify it), and staging a partial range would
        // complicate the offset math for no benefit.
        this._lastAppendRange = (status === 'appended')
          ? { stitchedY0: beforeAppendTotal, stitchedY1: this._totalHeight, sigs: frameSigs.slice(newStart, frameH) }
          : null;
        return status;
      }

      // Forward search (or its dense verification) failed. Before counting
      // this as a no-match, check whether the *opposite* is true: the user
      // scrolled backward (or the wheel rebounded) and this frame's content
      // is already-stitched — its top edge should then be found somewhere
      // inside the existing tail.
      const reverse = this._tryReverseMatch(frameSigs, data, frameH, width);
      if (reverse) {
        this.lastDebug.path = 'reverse'; // [scroll-debug]
        this._discardPending();
        // See the forward-match branch above — a real match against the
        // main tail (in either direction) means we're no longer in a
        // re-localization-tracked review of older content.
        this._revisit = null;
        // Defect B: a reverse match doesn't preserve the plain-forward
        // frame<->stitched-row relationship _verifyAndPatchLastAppend
        // depends on — invalidate rather than risk mis-mapping a stale range.
        this._lastAppendRange = null;
        if (reverse.rollback) {
          // Frame is fully contained in what's already stitched — nothing to
          // add, and _tailSigs/_tailPixels must NOT move: the true stitched
          // tail is still further down than this frame reaches. (Its bottom
          // does not necessarily coincide with the stitched bottom, so this
          // is deliberately NOT treated as a hole-healing opportunity.)
          return 'idle';
        }
        // Frame overflows past the old tail by `overflow` rows — those rows
        // (and only those) are genuinely new content.
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
        this._tailCursorRect = this._curCursorRect;
        const rowBytes = width * 4;
        const startRow = frameH - reverse.overflow;
        const newRows = data.subarray(startRow * rowBytes, frameH * rowBytes);
        const cursorInfo = this._curCursorRect ? { rect: this._curCursorRect, frameRowOffset: startRow } : null;
        return this._appendRows(newRows, reverse.overflow, 'appended', cursorInfo, frameSigs.slice(startRow, frameH));
      }

      // No confident alignment with the main tail in either direction — but
      // that does NOT necessarily mean this is genuinely new, uncaptured
      // content: it may just be further back than the tail window (one
      // frame's worth of rows) reaches, e.g. the user scrolled back deep
      // into already-stitched content to re-read it. Before handing this
      // frame to the pending side-chain (which assumes every no-match frame
      // is new content — the root cause of the duplicate-content defect
      // this re-localization step fixes), check whether it can be placed
      // somewhere in the FULL stitched image instead. See _tryRelocalize.
      const reloc = this._tryRelocalize(frameSigs, data, frameH, width);
      if (reloc) {
        // A confident placement anywhere in the already-stitched image means
        // this frame is not new/pending content either way — any held
        // pending chain from unrelated prior noise must not survive this.
        this._discardPending();
        this._lastAppendRange = null; // does not preserve the plain-forward mapping Defect B's fix depends on
        const bottom = reloc.stitchedY + frameH;
        if (bottom > this._totalHeight) {
          // The view has scrolled back down past the stitched tail's own
          // deepest row — resume real, seamless appending directly off the
          // re-localization result (deliberately not waiting for the
          // ordinary tail-anchor forward/reverse match to independently
          // re-confirm it a few frames later): re-localization has ALREADY
          // confidence-checked this exact alignment via the same
          // exact-score + dense-verify bar the tail matcher uses, so there
          // is ample confirmed overlap and no reason to route this through
          // pending.
          const overflow = bottom - this._totalHeight;
          const startRow = frameH - overflow;
          this._tailSigs = frameSigs;
          this._tailPixels = data.slice();
          this._tailCursorRect = this._curCursorRect;
          this._revisit = null;
          this.lastDebug.path = 'revisit-append'; // [scroll-debug]
          const rowBytes = width * 4;
          const newRows = data.subarray(startRow * rowBytes, frameH * rowBytes);
          const cursorInfo = this._curCursorRect ? { rect: this._curCursorRect, frameRowOffset: startRow } : null;
          return this._appendRows(newRows, overflow, 'appended', cursorInfo, frameSigs.slice(startRow, frameH));
        }
        // Still entirely within already-stitched territory — just track
        // where the viewport currently is (biases the NEXT relocalization
        // search, see _tryRelocalize) without touching totalHeight/tail.
        this._revisit = { stitchedY: reloc.stitchedY, frameH };
        this.lastDebug.path = 'revisit'; // [scroll-debug]
        if (this._dbg) this.lastDebug.revisitY = reloc.stitchedY;
        return 'revisit';
      }

      // Genuinely no match anywhere in the stitched image either — hand off
      // to the pending chain instead of dropping the frame outright.
      // _tailSigs is deliberately NOT updated here: that frame is not (yet)
      // part of the output, so it must never become the main anchor.
      return this._pushAgainstPending(frameSigs, data, frameH, width);
    }

    // ===== FR-STABLE-GATE: stable-frame gating =====
    // Architecture decision (see the task-level design comment for the full
    // rationale): three rounds of ghosting-band/misalignment patches
    // (Defect B's transitional-blend verify-and-patch, the cursor-hole
    // machinery, the sparse-page dense-verify fix) all trace back to the
    // same root cause — every grabbed frame, including ones captured
    // mid-scroll (partially blended, mid-transition, or simply "the wrong
    // half-scrolled moment"), was fed straight into push()'s matcher. Rather
    // than continue reactively patching each new symptom, the capture loop
    // now gates ALL motion out before it ever reaches push(): only a frame
    // that reads as pixel-identical to the immediately preceding GRAB (not
    // necessarily the preceding PUSH — most grabs during active motion are
    // never pushed at all) counts as "the scroll has settled," and only
    // settled frames are ever offered to push(). This is exactly the
    // existing, already-battle-tested `_framesLookIdentical` fast-idle
    // comparator (same trimmed-group SAD, same near-zero tolerance) — reused
    // here as a pre-push gate rather than reinvented.
    //
    // Animated-region tolerance (carousels/video/GIF thumbnails that never
    // truly go still): the gate reuses/extends the SAME volatility-mask
    // machinery push() already relies on (_refreshVolatilityMasks /
    // _maybeLearnVolatility) — an animated region's sampled columns get
    // masked out of the gate's own stability comparison once learned, so a
    // page that is otherwise stationary still gates through even though its
    // raw pixels never stop changing. Critically, learning happens at the
    // GATE layer, off grab-to-grab diffs, not only at the push layer: under
    // this architecture push() is only ever called with already-settled
    // frames, so consecutive PUSHES are often far apart in time (or don't
    // happen for seconds at a stretch during a long scroll) — relying solely
    // on push()'s own internal learning (still present, unchanged, for
    // direct push() callers) would starve the mask of the frequent
    // observations it needs while every surrounding motion frame is being
    // silently dropped. See _gateCheckStability.

    // Gate-layer comparison + learning for ONE grabbed frame. Does not touch
    // push()'s own `_lastFrameSigs`/tail/pending bookkeeping at all — this
    // is a parallel, independent frame-to-frame history
    // (`_gateSigs`/`_gateCursorRect`) scoped only to deciding stability.
    // Leaves `this._gateSigs` set to this frame's freshly computed
    // signatures on return (regardless of the result) so ingest() can hand
    // them to push() as `_precomputedSigs` without recomputing.
    // Bootstrap localized animation that straddles several trimmed groups.
    // This requires repeated changes in one small rectangle, textured static
    // content around it, and no vertical translation inside it. Blank margins
    // alone are never stationary evidence (a sparse scrolling page has those).
    _bootstrapLocalAnimation(prev, cur, prevCr, curCr) {
      const reject = () => { this._gateAnimationProbe = null; return false; };
      if (!prev || prev.length !== cur.length || prevCr || curCr) return reject();
      const h = cur.length, k = this._k;
      let x0 = k, x1 = -1, y0 = h, y1 = -1;
      for (let y = 0; y < h; y++) for (let x = 0; x < k; x++) {
        if (Math.abs(prev[y][x] - cur[y][x]) <= 4) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        if (x1 - x0 + 1 > k * 0.30 || y1 - y0 + 1 > h * 0.60) return reject();
      }
      if (x1 < x0 || x1 - x0 + 1 > k * 0.30 || y1 - y0 + 1 > h * 0.60) return reject();
      let support = 0;
      for (let x = 0; x < k; x++) {
        if (x >= x0 && x <= x1) continue;
        let mn = 255, mx = 0, unchanged = true;
        for (let y = 0; y < h; y++) {
          if (Math.abs(prev[y][x] - cur[y][x]) > 1) { unchanged = false; break; }
          mn = Math.min(mn, cur[y][x]); mx = Math.max(mx, cur[y][x]);
        }
        if (unchanged && mx - mn > 32) support++;
      }
      if (support < Math.max(8, Math.ceil(k * 0.25))) return reject();

      // A small scrollable panel surrounded by static UI is not an advert.
      // Reject the candidate if its own content has any plausible scroll
      // alignment. Low-detail/periodic regions therefore stay conservative.
      const rectH = y1 - y0 + 1;
      const overlap = Math.max(24, Math.ceil(rectH * 0.5));
      for (let dy = -rectH + overlap; dy <= rectH - overlap; dy++) {
        if (dy === 0) continue;
        let sum = 0, count = 0;
        const lo = Math.max(y0, y0 - dy), hi = Math.min(y1, y1 - dy);
        for (let y = lo; y <= hi; y += 3) for (let x = x0; x <= x1; x++) {
          sum += Math.abs(prev[y + dy][x] - cur[y][x]); count++;
        }
        if (count && sum / count < 2) return reject();
      }
      const key = `${x0}:${x1}:${y0}:${y1}`;
      const probe = this._gateAnimationProbe;
      const streak = probe && probe.key === key ? probe.streak + 1 : 1;
      this._gateAnimationProbe = { key, streak };
      if (streak < 3) return false;
      // One sample of padding prevents nearest-column projection from
      // leaving a dense verification sample on an animated boundary.
      for (let x = Math.max(0, x0 - 1); x <= Math.min(k - 1, x1 + 1); x++) {
        this._volatility[x] = Math.max(this._volatility[x], VOLATILE_THRESHOLD * 2);
      }
      this._refreshVolatilityMasks();
      return true;
    }

    _gateCheckStability(imageData, opts) {
      this._dbg = typeof window !== 'undefined' && !!window.__SCROLL_DEBUG__;
      const { data, width, height: frameH } = imageData;
      if (width !== this._width) throw new Error('ScrollStitcher: frame width does not match session width');

      const cursorRect = opts && opts.cursorRect ? clampCursorRect(opts.cursorRect, width, frameH) : null;
      // Drives _refreshVolatilityMasks/_maybeLearnVolatility for THIS gate
      // check only — push() (if called right after, for a stable frame)
      // re-derives its own `_curCursorRect` fresh from the same `opts`, so
      // there is no cross-contamination between the gate's and push()'s use
      // of this field (see _maybeLearnVolatility's own comment).
      this._curCursorRect = cursorRect;
      this._refreshVolatilityMasks();

      const frameSigs = this._computeRowSignatures(data, frameH);
      const prevSigs = this._gateSigs;
      const prevCr = this._gateCursorRect;
      let stable = !!prevSigs && this._framesLookIdentical(prevSigs, frameSigs, prevCr, cursorRect);
      if (!stable && this._bootstrapLocalAnimation(prevSigs, frameSigs, prevCr, cursorRect)) {
        stable = this._framesLookIdentical(prevSigs, frameSigs, prevCr, cursorRect);
      } else if (stable) {
        this._gateAnimationProbe = null;
      }

      // Same reliability bar _maybeLearnVolatility's own doc comment
      // requires: "two consecutive grabs read as identical" is a narrow,
      // scroll-proof signal (a genuine scroll — even over a sparse,
      // mostly-blank page — reliably fails this tight comparator; see
      // _framesLookIdentical's own calibration note), so it is exactly as
      // safe to learn from here as it is from push()'s own fast-idle path.
      this._maybeLearnVolatility(prevSigs, frameSigs, stable, cursorRect, prevCr);

      this._gateSigs = frameSigs;
      this._gateCursorRect = cursorRect;
      return stable;
    }

    // Public gate entry point — this is what the overlay's capture loop
    // calls for EVERY grabbed frame under the stable-frame-gating
    // architecture, instead of calling push() directly (push() itself is
    // unchanged and remains fully usable standalone — see its own doc
    // comment — for direct callers such as this file's test harness, which
    // intentionally simulates a pre-gating capture stream).
    //
    // Returns `{ state, totalHeight, pushStatus, stalled, waitStreak }`:
    //   - `state: 'waiting'` — this grab differs from the previous grab
    //     (motion). The frame is dropped; push() is never called; nothing
    //     about the stitched image changes. Normal and expected for every
    //     grab during active scrolling. `stalled` is true once
    //     `waitStreak` (consecutive 'waiting' results) reaches
    //     GATE_STALL_AT — a "still watching, please pause a moment" UI
    //     hint, NOT a timeout that falls back to accepting a blurry frame
    //     (there is no such fallback: a stalled gate keeps gating forever).
    //   - `state: 'stitched'` — this grab matched the previous one (the
    //     scroll has settled) and was handed to push(); `pushStatus` carries
    //     push()'s own status string (first/appended/idle/seam/at-cap — see
    //     push()'s doc comment) and `totalHeight` reflects the result
    //     (unchanged for an 'idle' repeat-while-paused push).
    //   - `state: 'gap'` — this grab was confirmed stable but push()
    //     couldn't reconcile it with the stitched tail (`pushStatus ===
    //     'too-fast'`): the user paused after scrolling further than the
    //     searchable overlap window in one go. No content is lost yet — the
    //     frame is held in push()'s existing pending side-chain exactly as
    //     it always has been — but the caller should hint that a small
    //     scroll-back may be needed. Recovery is entirely handled by the
    //     EXISTING forward/reverse/pending-chain machinery already in
    //     push(): once a later stable frame overlaps either the old main
    //     tail (a plain forward/reverse match — see _pushAgainstTail, which
    //     already discards stale pending state on a direct tail match) or
    //     this pending chain's own tail (_pushAgainstPending's chain-link),
    //     stitching resumes automatically with no separate "gap recovery"
    //     code path needed here.
    //   - `state: 'revisit'` — this grab was confirmed stable, and push()
    //     recognized it as content already present somewhere in the
    //     stitched image (`pushStatus === 'revisit'`, see _tryRelocalize) —
    //     the user has scrolled back further than one frame height to
    //     re-read older content. `totalHeight` is unchanged (nothing new to
    //     show); no warning/gap hint is needed (this is normal, expected
    //     behaviour, not a problem to recover from) — deliberately a
    //     DIFFERENT string from both 'gap' and 'stitched' so a caller that
    //     wants to react to it (e.g. suppress the auto-scroll-driver's
    //     "reached bottom" heuristic — see overlay.js's autoStep, which
    //     currently treats any non-'gap' state with no height growth as a
    //     possible end-of-page signal) can do so distinctly, while an
    //     UNCHANGED caller (this file's own current overlay.js) simply
    //     falls through its existing state-handling (neither 'waiting' nor
    //     'gap' matches) to the same no-op path a `pushStatus` of 'seam'/
    //     'at-cap'-less 'stitched' result already takes today — i.e. stays
    //     silent by construction, not because it was specifically taught
    //     about 'revisit'. Scrolling forward past the stitched tail's
    //     deepest row resumes as a normal 'appended' automatically (see
    //     _pushAgainstTail's relocalization branch) — no separate recovery
    //     path needed here either.
    ingest(imageData, opts) {
      const prepared = this._prepareIngestFrame(imageData, opts);
      imageData = prepared.imageData;
      opts = prepared.opts;
      const stable = this._gateCheckStability(imageData, opts);
      if (!stable) {
        this._gateWaitStreak++;
        return {
          state: 'waiting',
          totalHeight: this.totalHeight,
          pushStatus: null,
          stalled: this._gateWaitStreak >= GATE_STALL_AT,
          waitStreak: this._gateWaitStreak,
        };
      }
      this._gateWaitStreak = 0;
      const pushStatus = this.push(imageData, opts, this._gateSigs);
      if (pushStatus === 'first' && !this._edgeChromeLocked) {
        // The first grab may have been mid-scroll and rejected by the gate.
        // Any later fixed-edge rebuild must start from the frame actually
        // accepted into the document, never from that discarded warm-up.
        this._edgeProbe = { data: imageData.data.slice(), width: imageData.width, height: imageData.height,
          cursorRect: opts && opts.cursorRect ? { ...opts.cursorRect } : null, sigs: this._gateSigs };
      }
      // A normal growing append proves this capture has no destructive fixed
      // edge band (otherwise detection above would have activated before the
      // frame settled). Stop probing so later coincidental equal edge rows
      // can never reset an already-growing capture.
      if (!this._edgeChromeLocked && this._edgeProbe && this._totalHeight > this._edgeProbe.height) {
        this._edgeChromeLocked = true;
        this._edgeProbe = null;
      }
      // An unchanged repeat after a gap/revisit still has that positional
      // uncertainty. push()'s fast-idle shortcut must not turn it into a
      // successful tail match for the auto-scroll driver's bottom detector.
      const unresolved = !this._tailAligned && pushStatus === 'idle';
      const state = pushStatus === 'too-fast' || (unresolved && this._pending) ? 'gap'
        : (pushStatus === 'revisit' || unresolved ? 'revisit' : 'stitched');
      const contentChanged = this.lastDebug.path !== 'fast-idle' && pushStatus !== 'first';
      return { state, totalHeight: this.totalHeight, pushStatus, stalled: false, waitStreak: 0,
        atTail: this._tailAligned, contentChanged };
    }

    // Feed one captured frame (ImageData, width === constructor width).
    // Returns a status string — see the class-level contract comment in
    // CLAUDE.md / the caller for the full enum. `opts` is optional;
    // `opts.cursorRect = {x, y, w, h}` (frame-pixel coordinates, may be
    // partially out of bounds, may be null/undefined) is the only field
    // recognized — see the file-level "known cursor rect" note. Omitting
    // `opts` entirely (or passing a cursorRect-less opts) behaves exactly as
    // before.
    //
    // FR-STABLE-GATE: `_precomputedSigs`, if given, is used instead of
    // recomputing `_computeRowSignatures(data, frameH)` — purely a perf
    // optimization for ingest() (see below), which has ALREADY computed this
    // exact frame's signatures as part of its own gate comparison, one call
    // earlier, and would otherwise redo that work for every frame that
    // clears the gate. Not part of push()'s public contract: every existing
    // direct caller (this file's own test harness included) omits this
    // argument and is completely unaffected — the value plugged in here is
    // byte-for-byte identical to what push() would have computed on its own
    // from the same `imageData`.
    push(imageData, opts, _precomputedSigs) {
      // [scroll-debug] Cheap reset every push (two field writes when the flag
      // is off — no allocation beyond the small object literal itself). The
      // heavier per-push detail (candidates/denseVerify/anchor/holeEvents) is
      // only allocated/filled when window.__SCROLL_DEBUG__ is truthy — see the
      // `this._dbg`-guarded call sites throughout this class.
      this._dbg = typeof window !== 'undefined' && !!window.__SCROLL_DEBUG__;
      this.lastDebug = this._dbg
        ? { status: null, path: null, cursorRect: null, anchor: null, candidates: null, denseVerify: null, ambiguous: null, volMaskedCols: 0, holeEvents: [], idleAvg: null, haloEvents: [], edgeChrome: this._edgeChromeDebug }
        : { status: null, path: null };

      if (this._atCap) {
        this.lastDebug.status = 'at-cap';
        this.lastDebug.path = 'at-cap';
        return 'at-cap';
      }
      const { data, width, height: frameH } = imageData;
      if (width !== this._width) throw new Error('ScrollStitcher: frame width does not match session width');

      const cursorRect = opts && opts.cursorRect ? clampCursorRect(opts.cursorRect, width, frameH) : null;
      this._curCursorRect = cursorRect;
      if (this._dbg) this.lastDebug.cursorRect = cursorRect; // [scroll-debug]

      // The volatility mask used for every comparison THIS push performs is
      // derived from state learned by PREVIOUS pushes only — see
      // _refreshVolatilityMasks / _maybeLearnVolatility. It also folds in
      // this push's OWN cursorRect (exact, not learned) — see that method.
      this._refreshVolatilityMasks();
      // [scroll-debug] how many sample columns got masked out this push
      // (volatility + cursorRect combined) — _volActiveK defaults to the full
      // k when no mask is active, so this is 0 in the common case.
      if (this._dbg) this.lastDebug.volMaskedCols = this._k - this._volActiveK;

      const frameSigs = _precomputedSigs || this._computeRowSignatures(data, frameH);
      const prevSigs = this._lastFrameSigs;

      let status;
      // Fast path: screen hasn't changed since the last frame at all. This
      // compares against the last PUSHED frame, not necessarily the
      // stitched tail (e.g. right after a too-fast push it's neither) — see
      // the `_tailAligned` block below for whether this is a hole-healing
      // opportunity. This case is also why healing can't be skipped here: a
      // cursor-sized difference (e.g. the same view re-captured after the
      // cursor moved away) is exactly what the trimmed-group scoring is
      // designed to shrug off, so "the cursor moved off a hole's rows since
      // the last push" frequently reads as this fast idle path rather than
      // going through _pushAgainstTail at all.
      if (prevSigs && this._framesLookIdentical(prevSigs, frameSigs, this._lastCursorRect, cursorRect)) {
        status = 'idle';
        this.lastDebug.path = 'fast-idle'; // [scroll-debug]
      } else if (this._chunks.length === 0) {
        // First frame of the session: nothing to align against yet (and
        // nothing to heal — there can be no open holes yet).
        status = this._appendRows(data, frameH, 'first', cursorRect ? { rect: cursorRect, frameRowOffset: 0 } : null, frameSigs);
        this.lastDebug.path = 'first'; // [scroll-debug]
        this._tailSigs = frameSigs;
        this._tailPixels = data.slice();
        this._tailCursorRect = cursorRect;
      } else {
        status = this._pushAgainstTail(frameSigs, data, frameH, width);
      }

      // Volatility learning is gated on a much narrower, reliable signal than
      // "status happens to be idle" — see _maybeLearnVolatility for why a
      // reverse (scroll-back) rollback, which also reports 'idle' but
      // represents a genuine change of scroll position, must NOT be treated
      // as "the user didn't scroll" for learning purposes. `lastDebug.path`
      // is always populated (a couple of cheap string writes, independent of
      // the `_dbg` debug-detail flag), so this reads it unconditionally.
      const path = this.lastDebug.path;
      const learnedStationary = path === 'fast-idle'
        || (path === 'forward' && status === 'idle');
      this._maybeLearnVolatility(prevSigs, frameSigs, learnedStationary, cursorRect, this._lastCursorRect);

      // Is `frameSigs` (this push's own frame, about to become
      // `_lastFrameSigs`) now known to have its bottom row equal to the
      // stitched output's bottom row? This is `_tailAligned` (see the
      // constructor's field comment) — the single gate for whether
      // _healHoles() is worth attempting, replacing the narrower
      // "prevSigs === this._tailSigs" reference check the fast-idle path
      // used to require (defect 2 fix): that old check only ever passed on
      // the ONE fast-idle push immediately after an append/seam/confident
      // idle, because every push unconditionally reassigns `_lastFrameSigs`
      // below — so every fast-idle push after the first one in a run
      // silently skipped healing even though nothing about the frame (or
      // its alignment with the stitched output) had changed. Carrying the
      // flag forward unchanged across a fast-idle push (the frame didn't
      // change, so neither does the alignment fact) is what fixes that.
      if (path === 'fast-idle') {
        // this._tailAligned already holds the right value — nothing to do.
      } else if (status === 'at-cap') {
        this._tailAligned = false; // truncated at the cap — frame/stitched-row mapping is no longer meaningful
      } else if (path === 'first') {
        this._tailAligned = true;
      } else if (status === 'appended' || status === 'seam') {
        // Forward append, reverse-overflow append, or a successful pending
        // flush (see _flushPending's overlap-trim, defect 1) — the frame's
        // bottom is now, by construction, the stitched output's bottom.
        this._tailAligned = true;
      } else if (status === 'idle') {
        // Only a confident FORWARD match with nothing new past it means the
        // frame's bottom coincides with the stitched bottom; a reverse
        // rollback also reports 'idle' but the frame may end anywhere
        // within the (deeper) existing tail — see _tryReverseMatch.
        this._tailAligned = (path === 'forward');
      } else {
        // 'too-fast': a brand-new/continuing pending no-match, or a
        // pending-chain match that merely confirmed pending's own tail
        // with nothing new past it yet (no flush happened); or 'revisit'
        // (see _tryRelocalize/_pushAgainstTail): a re-localized frame whose
        // bottom does not yet reach past the stitched tail's deepest row —
        // none of these move the MAIN stitched tail at all, or leave this
        // frame's own bottom aligned with it.
        this._tailAligned = false;
      }
      if (this._tailAligned) this._healHoles(data, frameH, width);

      this._lastFrameSigs = frameSigs;
      this._lastFrameH = frameH;
      this._lastCursorRect = cursorRect;
      this.lastDebug.status = status; // [scroll-debug]
      return status;
    }

    // A2 fix (E2E-observed residual cursor at the very end of a capture): by
    // the time the user reaches for the "Done" button the cursor has almost
    // always already left the captured content and moved onto the toolbar —
    // but the capture loop has usually already stopped polling (or its last
    // couple of pushes were 'idle', so no fresh heal attempt happened with
    // THIS cursor-free view). The caller (overlay.js's finishCapture) grabs
    // one extra frame right before calling assemble() and hands it here —
    // this method NEVER appends anything to the stitched image, it only
    // tries to close open holes with it, and only when doing so is safe:
    //  - `_tailAligned` must already be true (the frame/stitched-row mapping
    //    `frameBase = totalHeight - frameH` is only meaningful then — see
    //    the file-level comment and push()'s bottom section);
    //  - this frame must look pixel-IDENTICAL (via the same tight fast-idle
    //    comparator push() itself trusts, see _framesLookIdentical) to the
    //    immediately preceding pushed frame — i.e. nothing actually changed
    //    since the last confirmed-good view. This is what rules out a
    //    blurry mid-transition frame or a frame that now shows the toolbar/
    //    button overlapping content: either would fail this identity check
    //    (a toolbar drawn over content changes those pixels) and simply be
    //    ignored — the safest possible default, matching the task's "most
    //    conservative approach" guidance, rather than risk baking a bad
    //    frame into the final image.
    // Returns true if a heal attempt was made (regardless of how many, if
    // any, holes it actually closed), false if the frame was rejected
    // outright (skipped safely, no side effects).
    healFinalFrame(imageData, opts) {
      if (!imageData || this._atCap) return false;
      if (this._edgeChromeLocked && (this._fixedTop > 0 || this._fixedBottom > 0)) {
        const prepared = this._prepareIngestFrame(imageData, opts);
        imageData = prepared.imageData;
        opts = prepared.opts;
      }
      const { data, width, height: frameH } = imageData;
      if (width !== this._width || !this._tailAligned || !this._lastFrameSigs) return false;
      const frameSigs = this._computeRowSignatures(data, frameH);
      if (!this._framesLookIdentical(this._lastFrameSigs, frameSigs)) return false;
      const cursorRect = opts && opts.cursorRect ? clampCursorRect(opts.cursorRect, width, frameH) : null;
      this._healHolesFrom(data, this._totalHeight - frameH, frameH, width, cursorRect);
      return true;
    }

    // Flatten all stitched chunks into a single canvas. Returns null if
    // nothing has been pushed yet.
    assemble() {
      if (this._pending) {
        // Only worth flushing a pending chain that plausibly represents real
        // captured content, not a single stray no-match frame — 1/4 of a
        // typical frame's height is a deliberately loose bar (a chain that
        // was actually confirmed by a chaining match, per _pushAgainstPending,
        // is already at least a full frame's worth; this mainly guards the
        // "user stopped scrolling mid pending, never confirmed" case where
        // assemble() gets called before a second frame ever arrived).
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
      canvas.height = this.totalHeight;
      const ctx = canvas.getContext('2d');
      let y = 0;
      if (this._fixedTop > 0 && this._fixedTopPixels) {
        ctx.putImageData(new ImageData(this._fixedTopPixels, this._width, this._fixedTop), 0, y);
        y += this._fixedTop;
      }
      for (const chunk of this._chunks) {
        const imgData = new ImageData(chunk.data, this._width, chunk.height);
        ctx.putImageData(imgData, 0, y);
        y += chunk.height;
      }
      if (this._fixedBottom > 0 && this._fixedBottomPixels) {
        ctx.putImageData(new ImageData(this._fixedBottomPixels, this._width, this._fixedBottom), 0, y);
      }
      return canvas;
    }

    // Release the large per-row buffers. The instance is not meant to be
    // reused for another session after this — callers should drop it.
    dispose() {
      this._chunks.length = 0;
      this._lastFrameSigs = null;
      this._tailSigs = null;
      this._tailPixels = null;
      this._tailAligned = false;
      this._pending = null;
      this._pendingStrike = 0;
      this._holes.length = 0;
      this._tailCursorRect = null;
      this._curCursorRect = null;
      this._lastCursorRect = null;
      this._lastAppendRange = null;
      this._gateSigs = null;
      this._gateCursorRect = null;
      this._gateWaitStreak = 0;
      this._gateAnimationProbe = null;
      this._edgeProbe = null;
      this._fixedTopPixels = null;
      this._fixedBottomPixels = null;
      this._fixedTop = 0;
      this._fixedBottom = 0;
      this._edgeChromeLocked = true;
      this._edgeChromeDebug = null;
      this._edgeFirstMatch = null;
      this._fullSigs.length = 0;
      this._revisit = null;
    }
  }

  window.ScrollStitcher = ScrollStitcher;
})();

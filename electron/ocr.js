// ===== MechMark local OCR (Windows.Media.Ocr via a persistent PowerShell helper) =====
// ESM, node-builtins only (no `electron` import) so this module can be loaded
// and exercised directly by a plain `node` script/test harness, independent of
// the Electron main process.
//
// WHAT THIS IS: a thin wrapper around a single, long-lived `powershell.exe`
// child process that hosts the WinRT `Windows.Media.Ocr` API (available on
// stock Windows 10/11 with a language pack installed — no network, no
// external OCR engine). This mirrors electron/wheel-inject.js's persistent-
// helper architecture almost exactly (see that module's doc banner for the
// full rationale on `-EncodedCommand` + an explicit stdin ReadLine loop vs.
// `-Command -`, which was found to hang on non-trivial scripts): cold-starting
// powershell.exe costs 200ms+ (profile/JIT warmup) before the WinRT
// projections and OCR engine are even loaded, so ONE child is spawned lazily
// on first use and kept alive across calls; each subsequent recognizePng()
// call is a ~70ms round trip (image decode + OCR) once warm.
//
// PROTOCOL: unlike wheel-inject.js's single-expression-per-line protocol,
// this helper's stdin/stdout carry a small TAB-delimited command protocol
// (TAB, not `:` or whitespace, specifically so a Windows path's drive-letter
// colon or a space in the path can never be misparsed as a field separator):
//   Node -> helper (stdin, one line):
//     OCR\t<id>\t<absolute PNG path>   -- run OCR against a PNG already
//                                         written to disk by recognizePng()
//     LANGS\t<id>                      -- list installed OCR language packs
//   helper -> Node (stdout, one line per request, plus one boot marker):
//     MECHMARK_OCR_READY                -- emitted once, after Add-Type +
//                                          engine selection finish at boot
//     RES\t<id>\t<single-line JSON>     -- success (JSON's own `ok` field
//                                          still distinguishes an OCR-level
//                                          failure, e.g. no OCR language,
//                                          from a genuine result — see below)
//     ERR\t<id>\t<message>              -- the helper's PowerShell threw
//                                          (image decode failure, etc.)
// JSON payloads are produced with `ConvertTo-Json -Compress -Depth 6` so each
// is guaranteed to be a single line (no embedded newlines) and safely
// splittable by indexOf('\t') rather than String.split('\t') (which would
// mis-split if OCR'd text ever contained a literal tab — unlikely, but the
// JSON itself never does, so this only guards the two protocol separators).
//
// LANGUAGE SELECTION (mirrors the verified spike script exactly — see
// scratchpad ocr-test.ps1 from the technical probe this module is built on):
// the helper picks ONE OcrEngine, once, at boot, and reuses it for every
// request for the life of the process:
//   1. an installed language whose LanguageTag starts with "zh-Hant"
//      (TryCreateFromLanguage)
//   2. else TryCreateFromUserProfileLanguages()
//   3. else an installed language starting with "en" (TryCreateFromLanguage)
//   4. else no engine at all -> every OCR request replies
//      { ok:false, error:'no-ocr-language' } (not a thrown protocol error —
//      the helper itself keeps running so a language pack installed later in
//      the same session could theoretically be retried, though in practice
//      the caller would need to restart the process; shutdown()+relaunch
//      achieves that).
// `zhHantAvailable` in a successful result reports whether ANY zh-Hant*
// language pack is installed, independent of which engine ended up chosen
// (e.g. still true even if the profile-language fallback picked English).
//
// IDLE SHUTDOWN: the helper is not meant to sit around consuming memory for
// the life of the app — recognizePng()/getLanguages() reset a 120s idle
// timer on every call; when it fires, shutdown() runs automatically and the
// NEXT call lazily respawns a fresh helper (paying the cold-start cost again,
// but that is rare relative to how infrequently OCR is invoked).
//
// CRASH HANDLING: if the helper process exits unexpectedly (crash, external
// kill) the module auto-restarts ONCE on the next call; a second unexpected
// exit in a row sets permanentlyFailed and every call rejects immediately
// until an explicit shutdown() resets that state — same pattern as
// wheel-inject.js, for the same reason (avoid a silent respawn crash loop).
//
// READING-ORDER REORDERING (Node side, not PowerShell): Windows.Media.Ocr's
// `OcrResult.Lines` order reflects the engine's own block/column detection,
// NOT reading order — verified against a real dark-UI screenshot where a
// "dry time" line from partway down the page was returned before lines above
// it, and a left-hand column of bullet glyphs ("o") was coalesced away from
// the text lines it sits next to. recognizePng() re-sorts `result.lines` into
// reading order (top-to-bottom, with same-visual-row fragments ordered
// left-to-right) before returning. This is done in Node rather than inside
// the PowerShell helper script for three reasons: (1) it is pure array/math
// logic with no WinRT dependency, so plain JS is simpler and far easier to
// unit-test in isolation (no powershell.exe round trip needed to exercise the
// sort itself, and no risk of PS1/PS5.1 array-unwrapping surprises like the
// ones documented above for ConvertTo-Json); (2) keeping the helper script a
// thin, mechanical Lines/Words->JSON transcription keeps the (already large)
// -EncodedCommand bootstrap script from growing further; (3) the contract
// (`ok`, `engineLanguage`, `zhHantAvailable`, `lines`, `scale`) is unchanged —
// this only reorders the `lines` array, so every existing consumer keeps
// working unmodified, it just now receives lines in the right order. Word
// order *within* a line is left untouched (the engine's intra-line order is
// reliable — this is a between-lines problem only), and no column detection
// is attempted (interleaved multi-column layouts are a known v1 limitation).
// See sortLinesReadingOrder() below for the algorithm.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 10000;
const IDLE_SHUTDOWN_MS = 120000;
const TEMP_DIR = join(tmpdir(), 'mechmark-ocr');

// ---- Module state (current helper-process instance) ----
let proc = null; // current child_process.ChildProcess, or null if not running
let bootPromise = null; // resolves once MECHMARK_OCR_READY is seen for `proc`
let nextId = 1;
const pending = new Map(); // id(string) -> { resolve(json), reject(err) }
let autoRestartUsed = false; // whether we've already auto-restarted once since the last clean boot
let permanentlyFailed = false; // set after a SECOND unexpected exit in a row
let idleTimer = null; // fires shutdown() after IDLE_SHUTDOWN_MS of no calls
let cachedLanguages = null; // { available: [...] } — fetched once, reused forever (language packs don't change mid-session)

// ---- The bootstrap script handed to powershell.exe via -EncodedCommand ----
// Ports the verified spike script (scratchpad ocr-test.ps1) almost verbatim:
// same explicit WinRT type loads, same AsTask-reflection Await-Operation
// helper, same 3-tier language-selection order. The differences are purely
// structural: the engine is created ONCE here (not per-invocation) and the
// per-image work is wrapped in a function called from a stdin command loop
// instead of running once against -ImagePath and exiting.
function bootstrapScript() {
  return [
    // Console/stdout encoding: UTF-8, no BOM, so CJK OCR text round-trips
    // correctly through the pipe Node reads as 'utf8' (probe-verified pitfall
    // #5 — an emitted BOM or wrong console encoding corrupts the first bytes
    // of stdout, which would otherwise silently break the boot marker or the
    // very first response line).
    'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}',
    '$OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    "$ProgressPreference = 'SilentlyContinue'",
    '',
    // Each WinRT type used below is loaded individually via the bracket
    // syntax (probe-verified pitfall #2) rather than relied upon to resolve
    // implicitly from a single assembly load.
    '[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Storage.FileAccessMode, Windows.Storage, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null',
    '',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    // System.Drawing (GDI+) is used purely as a pre-OCR upscaling step (see
    // Invoke-Ocr below) — a quantified probe (scratchpad ocr-quality-spike)
    // found 2x HighQualityBicubic upscaling is the only preprocessing step
    // that reliably improves recognition on small/dark-UI text (CER 19.0->10.6
    // at 15px, 34.1->20.1 at 13px; ":" in timestamps like "04:30" goes from
    // dropped to reliably preserved), while inversion/3x/contrast-stretch were
    // no-ops or regressions and were deliberately NOT adopted.
    'Add-Type -AssemblyName System.Drawing',
    '',
    // IAsyncOperation<T> -> Task<T> bridge via reflection (probe-verified
    // pitfall #4: WinRT async results cannot be awaited directly from
    // PowerShell 5.1 without this AsTask/MakeGenericMethod dance).
    "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {",
    "    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'",
    '})[0]',
    '',
    'function Await-Operation {',
    '    param($WinRtTask, [Type]$ResultType)',
    '    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)',
    '    $netTask = $asTask.Invoke($null, @($WinRtTask))',
    '    $netTask.Wait(-1) | Out-Null',
    '    return $netTask.Result',
    '}',
    '',
    // Enumerate installed language packs by explicit foreach (probe-verified
    // pitfall #3: never rely on a WinRT collection's .Count).
    '$script:availableLangTags = New-Object System.Collections.ArrayList',
    'foreach ($l in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {',
    '    [void]$script:availableLangTags.Add($l.LanguageTag)',
    '}',
    '',
    '$script:zhHantAvailable = $false',
    'foreach ($t in $script:availableLangTags) {',
    "    if ($t.StartsWith('zh-Hant')) { $script:zhHantAvailable = $true }",
    '}',
    '',
    // Engine selection: zh-Hant* -> user-profile languages -> en* -> none.
    // Built once here and reused for every OCR request this process serves.
    '$script:engine = $null',
    '$script:engineLanguage = $null',
    '$script:engineError = $null',
    '',
    'foreach ($t in $script:availableLangTags) {',
    "    if ((-not $script:engine) -and $t.StartsWith('zh-Hant')) {",
    '        $lang = New-Object Windows.Globalization.Language($t)',
    '        $cand = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
    '        if ($cand) { $script:engine = $cand; $script:engineLanguage = $t }',
    '    }',
    '}',
    'if (-not $script:engine) {',
    '    $cand = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    '    if ($cand) { $script:engine = $cand; $script:engineLanguage = $cand.RecognizerLanguage.LanguageTag }',
    '}',
    'if (-not $script:engine) {',
    '    foreach ($t in $script:availableLangTags) {',
    "        if ((-not $script:engine) -and $t.StartsWith('en')) {",
    '            $lang = New-Object Windows.Globalization.Language($t)',
    '            $cand = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
    '            if ($cand) { $script:engine = $cand; $script:engineLanguage = $t }',
    '        }',
    '    }',
    '}',
    'if (-not $script:engine) {',
    "    $script:engineError = 'no-ocr-language'",
    '}',
    '',
    // Per-image OCR. Returns a plain Hashtable (never throws for the
    // "no engine available" case — that is reported as {ok:false} data, same
    // shape as any other caller-facing failure); actual PowerShell exceptions
    // (bad path, corrupt PNG, etc.) propagate up to the command loop's own
    // try/catch below, which reports them as an ERR line instead.
    'function Invoke-Ocr {',
    '    param([string]$ImagePath)',
    '    if (-not $script:engine) {',
    '        return @{ ok = $false; error = $script:engineError }',
    '    }',
    '    $resolvedPath = (Resolve-Path -LiteralPath $ImagePath).Path',
    '',
    // Pre-OCR upscale (probe-verified: 2x HighQualityBicubic is the only
    // preprocessing step that measurably helps — see the Add-Type banner
    // above). $scale stays 1.0 (no-op) unless a genuine upscale happens, so
    // every path below (the coordinate divide, the JSON `scale` field) is
    // correct in both cases.
    //
    // The resize itself still goes through System.Drawing (GDI+
    // HighQualityBicubic — same algorithm the probe validated), but instead
    // of saving the resized bitmap to a scratch PNG and handing that PATH to
    // the existing StorageFile->BitmapDecoder pipeline below (which is what
    // an initial implementation did), the resized pixels are copied directly
    // into a WinRT SoftwareBitmap via LockBits + SoftwareBitmap.
    // CreateCopyFromBuffer. Measured impact: the save-to-PNG +
    // decode-from-PNG round trip added ~150-250ms per call (encode ~35-90ms,
    // WinRT StorageFile/decoder open ~10-100ms) which pushed warm end-to-end
    // latency to ~500ms, over the 400ms budget; the direct-buffer handoff
    // measured ~200-340ms end-to-end instead, comfortably under budget, with
    // byte-identical OCR output (same text, same coordinates) since the
    // pixels themselves are unchanged — only the hand-off mechanism differs.
    // Scaling is wrapped in its own try/catch: it is a best-effort quality
    // improvement, never a hard requirement, so any GDI+ failure (unreadable
    // bitmap, out of memory, etc.) falls back to the original unscaled
    // StorageFile->BitmapDecoder path rather than failing the whole request.
    '    $scale = 1.0',
    '    $softwareBitmap = $null',
    '    $srcBmp = $null',
    '    try {',
    '        $srcBmp = New-Object System.Drawing.Bitmap($resolvedPath)',
    '        $srcW = $srcBmp.Width',
    '        $srcH = $srcBmp.Height',
    '        $largestDim = [Math]::Max($srcW, $srcH)',
    '        $maxDim = [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension',
    '        $rawScale = [Math]::Min(2.0, $maxDim / [double]$largestDim)',
    '        if ($rawScale -gt 1.05) {',
    '            $dstW = [int][math]::Round($srcW * $rawScale)',
    '            $dstH = [int][math]::Round($srcH * $rawScale)',
    '            $pxFormat = [System.Drawing.Imaging.PixelFormat]::Format32bppArgb',
    '            $dstBmp = New-Object System.Drawing.Bitmap $dstW, $dstH, $pxFormat',
    '            try {',
    '                $g = [System.Drawing.Graphics]::FromImage($dstBmp)',
    '                try {',
    '                    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '                    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
    '                    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
    '                    $g.DrawImage($srcBmp, 0, 0, $dstW, $dstH)',
    '                } finally {',
    '                    $g.Dispose()',
    '                }',
    '                $rect = New-Object System.Drawing.Rectangle(0, 0, $dstW, $dstH)',
    '                $bmpData = $dstBmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, $pxFormat)',
    '                try {',
    '                    $byteCount = $bmpData.Stride * $dstH',
    '                    $bytes = New-Object byte[] $byteCount',
    '                    [System.Runtime.InteropServices.Marshal]::Copy($bmpData.Scan0, $bytes, 0, $byteCount)',
    '                } finally {',
    '                    $dstBmp.UnlockBits($bmpData)',
    '                }',
    // Format32bppArgb is a non-premultiplied (straight-alpha) BGRA byte
    // layout in memory, matching WinRT's BitmapPixelFormat.Bgra8 +
    // BitmapAlphaMode.Straight exactly (screenshots are opaque anyway, so
    // premultiplied vs. straight is moot here, but Straight is the correct
    // match for the GDI+ format actually produced above).
    '                $buffer = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes)',
    '                $softwareBitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buffer, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $dstW, $dstH, [Windows.Graphics.Imaging.BitmapAlphaMode]::Straight)',
    '                $scale = $rawScale',
    '            } finally {',
    '                $dstBmp.Dispose()',
    '            }',
    '        }',
    '    } catch {',
    '        $softwareBitmap = $null',
    '        $scale = 1.0',
    '    } finally {',
    '        if ($srcBmp) { $srcBmp.Dispose() }',
    '    }',
    '',
    '    if (-not $softwareBitmap) {',
    '        $file = Await-Operation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($resolvedPath)) ([Windows.Storage.StorageFile])',
    '        $stream = Await-Operation ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    '        $decoder = Await-Operation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '        $softwareBitmap = Await-Operation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '    }',
    '    $ocrResult = Await-Operation ($script:engine.RecognizeAsync($softwareBitmap)) ([Windows.Media.Ocr.OcrResult])',
    '',
    // Built via ArrayList + .ToArray() rather than the `@()` array-literal
    // idiom throughout: PowerShell 5.1's ConvertTo-Json is documented to
    // occasionally unwrap a single-element array into a bare scalar,
    // producing invalid/unexpected JSON shape for a line with exactly one
    // word or a result with exactly one line — verified empirically (see
    // scratchpad test-json-shape.ps1) that ArrayList.ToArray() round-trips
    // correctly through ConvertTo-Json even at n=1, so it is used
    // consistently rather than only where n=1 is expected.
    '    $lines = New-Object System.Collections.ArrayList',
    '    foreach ($line in $ocrResult.Lines) {',
    '        $words = New-Object System.Collections.ArrayList',
    '        foreach ($word in $line.Words) {',
    '            $r = $word.BoundingRect',
    // Word rects come back in SCALED-image pixel space (since RecognizeAsync
    // ran against the upscaled SoftwareBitmap); divide by $scale (1.0 when no
    // scaling happened, a no-op) to report coordinates in the ORIGINAL image's
    // pixel space, preserving this module's existing contract.
    '            [void]$words.Add(@{',
    '                text = $word.Text',
    '                x = [int][math]::Round($r.X / $scale)',
    '                y = [int][math]::Round($r.Y / $scale)',
    '                w = [int][math]::Round($r.Width / $scale)',
    '                h = [int][math]::Round($r.Height / $scale)',
    '            })',
    '        }',
    '        [void]$lines.Add(@{ text = $line.Text; words = $words.ToArray() })',
    '    }',
    '',
    '    return @{',
    '        ok = $true',
    '        engineLanguage = $script:engineLanguage',
    '        zhHantAvailable = $script:zhHantAvailable',
    '        lines = $lines.ToArray()',
    '        scale = $scale',
    '    }',
    '}',
    '',
    "Write-Output 'MECHMARK_OCR_READY'",
    '',
    // Command loop: reads one TAB-delimited command per stdin line, same
    // "own ReadLine loop, not -Command -" architecture as wheel-inject.js
    // (see that module's ARCHITECTURE doc-banner section for why). Closing
    // stdin (shutdown()) makes ReadLine() return $null, breaking the loop and
    // letting the process exit on its own.
    'while ($true) {',
    '    $line = [Console]::In.ReadLine()',
    '    if ($line -eq $null) { break }',
    '    $parts = $line.Split([char]9)',
    '    $cmd = $parts[0]',
    "    $id = if ($parts.Length -gt 1) { $parts[1] } else { '0' }",
    '    try {',
    "        if ($cmd -eq 'OCR') {",
    '            $path = $parts[2]',
    '            $res = Invoke-Ocr -ImagePath $path',
    '            $json = ($res | ConvertTo-Json -Compress -Depth 6)',
    '            Write-Output ("RES`t$id`t$json")',
    "        } elseif ($cmd -eq 'LANGS') {",
    '            $res = @{ available = $script:availableLangTags.ToArray() }',
    '            $json = ($res | ConvertTo-Json -Compress -Depth 6)',
    '            Write-Output ("RES`t$id`t$json")',
    '        } else {',
    '            Write-Output ("ERR`t$id`tunknown command: $cmd")',
    '        }',
    '    } catch {',
    '        $msg = ($_.Exception.Message) -replace "[\\r\\n\\t]", \' \'',
    '        Write-Output ("ERR`t$id`t$msg")',
    '    }',
    '}',
  ].join('\n');
}

/** Base64/UTF-16LE-encode a script for powershell.exe's -EncodedCommand
 * (probe-verified pitfall #1: avoids a .ps1 file on disk entirely, so there
 * is no BOM/encoding-detection ambiguity for PowerShell to get wrong, and
 * sidesteps embedding any literal CJK text in the script source itself). */
function encodeCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Compute a line's bounding box by aggregating its words' x/y/w/h (per spec:
 * minX = left edge, minY = top edge, maxY = bottom edge). Returns null for a
 * line with no words — there is nothing positional to sort it by, so callers
 * hold such lines back rather than guessing a location for them.
 */
function lineBBox(line) {
  const words = Array.isArray(line && line.words) ? line.words : [];
  if (words.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const w of words) {
    const x = typeof w.x === 'number' ? w.x : 0;
    const y = typeof w.y === 'number' ? w.y : 0;
    const h = typeof w.h === 'number' ? w.h : 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    const bottom = y + h;
    if (bottom > maxY) maxY = bottom;
  }
  return { minX, minY, maxY, height: Math.max(0, maxY - minY) };
}

/**
 * Fraction of the SHORTER of two line bboxes' heights that their vertical
 * ranges [minY, maxY] overlap. 0 when they don't overlap at all, up to 1.0
 * when one fully contains the other's vertical span.
 */
function verticalOverlapRatio(a, b) {
  const overlap = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  if (overlap <= 0) return 0;
  const shorterHeight = Math.max(1, Math.min(a.height, b.height));
  return overlap / shorterHeight;
}

/**
 * Re-order OCR `lines` into reading order. Windows.Media.Ocr returns lines in
 * an engine-internal block/column order, not top-to-bottom reading order (see
 * the READING-ORDER REORDERING doc-banner near the top of this file for the
 * real-world failure this fixes). v1 supports horizontal text only, and does
 * NOT attempt column detection (an interleaved multi-column layout is a known,
 * accepted limitation for now).
 *
 * Algorithm (two passes, per spec):
 *   1. Coarse sort by each line's top edge (minY).
 *   2. Walk the minY-sorted list and chain adjacent lines whose vertical
 *      ranges overlap >= 50% of the shorter line's height into a "visual row"
 *      group (this is what reunites left/right fragments of one printed line
 *      that the engine reported as separate `Lines` entries — e.g. a bullet
 *      glyph column next to its text). Within each such group, stable-sort by
 *      left edge (minX) so fragments read left-to-right; groups themselves
 *      stay in the minY-sorted order they were discovered in.
 * Word order *within* a line is left untouched — only the between-lines order
 * changes. Lines with no words (nothing to compute a bbox from) are held back
 * and appended at the end, in their original relative order, rather than
 * guessing a position for them.
 *
 * Pure function: does not mutate the input array or its line objects; returns
 * a new array of the same line references, reordered.
 */
export function sortLinesReadingOrder(lines) {
  if (!Array.isArray(lines) || lines.length <= 1) return lines;

  const entries = lines.map((line, index) => ({ line, index, bbox: lineBBox(line) }));
  const withBBox = entries.filter((e) => e.bbox);
  const withoutBBox = entries.filter((e) => !e.bbox);

  // Pass 1: coarse sort by top edge. Array#sort is a stable sort (guaranteed
  // by the ES2019 spec; true in every Node version this codebase targets), so
  // the explicit `a.index - b.index` tiebreaker below is a belt-and-suspenders
  // safeguard, not load-bearing.
  withBBox.sort((a, b) => a.bbox.minY - b.bbox.minY || a.index - b.index);

  // Pass 2: chain adjacent (in minY order) lines into visual-row groups by
  // comparing each line only against the immediately preceding one already
  // placed in the current group — i.e. transitive chaining, so A-B and B-C
  // both overlapping >=50% groups {A,B,C} together even if A and C alone
  // wouldn't clear the threshold. Then sort each group by left edge.
  const groups = [];
  let current = [];
  for (const entry of withBBox) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const ratio = verticalOverlapRatio(prev.bbox, entry.bbox);
      if (ratio < 0.5) {
        groups.push(current);
        current = [];
      }
    }
    current.push(entry);
  }
  if (current.length > 0) groups.push(current);

  const ordered = [];
  for (const group of groups) {
    group.sort((a, b) => a.bbox.minX - b.bbox.minX || a.index - b.index);
    ordered.push(...group);
  }
  ordered.push(...withoutBBox);

  return ordered.map((e) => e.line);
}

/** Route one parsed stdout line from the helper to its pending Promise. */
function handleLine(line) {
  if (!line) return;
  if (line === 'MECHMARK_OCR_READY') {
    const entry = pending.get('__boot__');
    pending.delete('__boot__');
    if (entry) entry.resolve();
    return;
  }
  // Split on the first two TABs only (not String.split('\t'), which would
  // mis-split if the JSON payload itself ever contained a literal tab).
  const firstTab = line.indexOf('\t');
  if (firstTab < 0) return; // not part of our protocol — ignore
  const kind = line.slice(0, firstTab);
  const secondTab = line.indexOf('\t', firstTab + 1);
  if (kind === 'RES' && secondTab >= 0) {
    const id = line.slice(firstTab + 1, secondTab);
    const payload = line.slice(secondTab + 1);
    const entry = pending.get(id);
    pending.delete(id);
    if (!entry) return;
    try {
      entry.resolve(JSON.parse(payload));
    } catch (parseErr) {
      entry.reject(new Error(`ocr: could not parse helper response JSON: ${parseErr.message}`));
    }
    return;
  }
  if (kind === 'ERR' && secondTab >= 0) {
    const id = line.slice(firstTab + 1, secondTab);
    const message = line.slice(secondTab + 1);
    const entry = pending.get(id);
    pending.delete(id);
    if (entry) entry.reject(new Error(message));
    return;
  }
  // Anything else (stray PowerShell warnings/progress writes to stdout) is
  // not part of our protocol — ignore rather than mis-route it.
}

/** Spawn a fresh helper process and kick off its bootstrap handshake. */
function start() {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', encodeCommand(bootstrapScript())],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  proc = child;

  // Writes racing an already-dead/dying pipe surface as an async 'error'
  // event on the stream, not a synchronous throw — an unhandled 'error'
  // event on a Node stream would crash the whole host process. The
  // corresponding sendCommand() call is already covered: its pending entry
  // gets rejected by the 'exit' handler below (or times out) regardless of
  // whether this write silently no-ops.
  child.stdin.on('error', () => { /* surfaced via 'exit' below or a timeout */ });

  let outBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx).replace(/\r$/, '');
      outBuf = outBuf.slice(idx + 1);
      handleLine(line);
    }
  });

  let errBuf = '';
  child.stderr.on('data', (chunk) => {
    errBuf += chunk.toString('utf8');
    if (errBuf.length > 4000) errBuf = errBuf.slice(-4000); // bounded, diagnostics-only
  });

  child.on('error', (spawnErr) => {
    const entry = pending.get('__boot__');
    if (entry) { pending.delete('__boot__'); entry.reject(spawnErr); }
  });

  child.on('exit', (code, signal) => {
    const intentional = !!child.__mechmarkIntentionalExit;
    if (proc === child) { proc = null; bootPromise = null; }
    const failure = new Error(
      `ocr: helper process exited (code=${code} signal=${signal})` +
        (errBuf ? ` stderr: ${errBuf.slice(-500)}` : ''),
    );
    for (const [, entry] of pending) entry.reject(failure);
    pending.clear();
    if (!intentional) {
      if (autoRestartUsed) {
        // Second unexpected exit in a row: stop auto-restarting to avoid a
        // crash loop. shutdown() clears this so a caller can force a clean
        // retry.
        permanentlyFailed = true;
      } else {
        autoRestartUsed = true; // the NEXT ensureStarted() call gets one fresh restart
      }
    }
  });

  const boot = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete('__boot__');
      reject(new Error('ocr: helper process did not become ready within 15s'));
    }, 15000);
    pending.set('__boot__', {
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
  boot.then(
    () => { autoRestartUsed = false; },
    () => { /* left for ensureStarted()'s caller to observe via rejection */ },
  );

  bootPromise = boot;
  return boot;
}

/** Ensure a booted helper process exists; returns its boot Promise. */
function ensureStarted() {
  if (permanentlyFailed) {
    return Promise.reject(
      new Error('ocr: helper process failed twice in a row; call shutdown() to reset before retrying'),
    );
  }
  if (proc && bootPromise) return bootPromise;
  return start();
}

/** Reset the 120s idle-shutdown timer. Called on every public API entry. */
function touchIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    shutdown();
  }, IDLE_SHUTDOWN_MS);
  // Don't hold the Node process open just for this timer (relevant for a
  // plain-node test harness that isn't otherwise kept alive by Electron).
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

/**
 * Send one command line to the helper and await its RES/ERR reply, parsed
 * into a plain JS value (RES) or a rejected Error (ERR/timeout/process exit).
 */
async function sendCommand(commandLine, timeoutMs = REQUEST_TIMEOUT_MS) {
  await ensureStarted();
  const child = proc;
  if (!child) throw new Error('ocr: helper process unavailable after boot');
  const id = String(nextId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`ocr: request timed out after ${timeoutMs}ms (id=${id})`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    const line = commandLine.replace('{id}', id);
    try {
      child.stdin.write(line + '\n');
    } catch (writeErr) {
      clearTimeout(timer);
      pending.delete(id);
      reject(writeErr);
    }
  });
}

/**
 * Run OCR on a PNG buffer. Always RESOLVES (never rejects/throws) with the
 * documented contract shape:
 *   success: { ok:true, engineLanguage, zhHantAvailable, lines:[{text, words:[{text,x,y,w,h}]}] }
 *   failure: { ok:false, error: string }
 * so callers (electron/main.js's IPC handler) never need their own try/catch
 * around this call. The PNG is written to a per-request temp file (the
 * helper's WinRT decode path requires a file path, not a raw buffer) and
 * always removed afterward regardless of outcome.
 */
export async function recognizePng(buffer) {
  touchIdleTimer();
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, error: 'ocr: recognizePng requires a Buffer' };
  }
  let tempPath = null;
  try {
    mkdirSync(TEMP_DIR, { recursive: true });
    tempPath = join(TEMP_DIR, `${randomUUID()}.png`);
    writeFileSync(tempPath, buffer);
    const result = await sendCommand(`OCR\t{id}\t${tempPath}`);
    if (result && typeof result === 'object') {
      // Reorder into reading order before handing back to the caller — see
      // the READING-ORDER REORDERING doc-banner near the top of this file.
      // Contract is otherwise unchanged (same fields, same line/word shape).
      if (result.ok && Array.isArray(result.lines)) {
        result.lines = sortLinesReadingOrder(result.lines);
      }
      return result;
    }
    return { ok: false, error: 'ocr: helper returned an unexpected response shape' };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  } finally {
    if (tempPath) {
      try { unlinkSync(tempPath); } catch { /* best-effort — request already completed/failed */ }
    }
    touchIdleTimer();
  }
}

/**
 * List installed OCR language packs: { available: ['en-US', 'zh-Hant-TW', ...] }.
 * Fetched once and cached forever (language packs do not change mid-session);
 * subsequent calls return the cached value without touching the helper.
 * Resolves (never rejects) — on failure returns { available: [] }.
 */
export async function getLanguages() {
  touchIdleTimer();
  if (cachedLanguages) return cachedLanguages;
  try {
    const result = await sendCommand('LANGS\t{id}');
    if (result && Array.isArray(result.available)) {
      cachedLanguages = result;
      return cachedLanguages;
    }
    return { available: [] };
  } catch {
    return { available: [] };
  } finally {
    touchIdleTimer();
  }
}

/**
 * Tear down the current helper process, if any. Safe to call when nothing is
 * running (no-op). Rejects any in-flight commands. Resets the crash-tracking
 * state (autoRestartUsed/permanentlyFailed) so the NEXT recognizePng()/
 * getLanguages() call starts a fully fresh process regardless of prior crash
 * history. Called automatically by the idle timer, and should also be called
 * once from electron/main.js's app-quit path so no orphaned powershell.exe
 * survives the app closing.
 */
export function shutdown() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const child = proc;
  proc = null;
  bootPromise = null;
  permanentlyFailed = false;
  autoRestartUsed = false;

  for (const [, entry] of pending) entry.reject(new Error('ocr: shutdown() called'));
  pending.clear();

  if (child && !child.killed) {
    child.__mechmarkIntentionalExit = true;
    try { child.stdin.end(); } catch { /* best-effort */ }
    try { child.kill(); } catch { /* best-effort */ }
  }
}

/** Diagnostics only: true if a helper process is currently alive. */
export function isRunning() {
  return !!(proc && !proc.killed);
}

/** Diagnostics only: the current helper's PID, or null if not running. */
export function currentPid() {
  return proc ? proc.pid : null;
}

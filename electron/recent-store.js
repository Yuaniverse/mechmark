// ===== Recent screenshot history (Electron storage layer) =====
// Pure(ish) filesystem logic extracted out of electron/main.js so it can be
// exercised by a plain Node test harness (dev/recent-store-harness/) without
// spinning up Electron. Every exported function takes the recent-history
// directory as an explicit `dir` argument instead of calling
// app.getPath('userData') itself — main.js's recentDir() computes that and
// passes it in, and the test harness points `dir` at a tmp folder.
//
// Every capture/edit produces up to three files under `dir`:
//   <id>.png       — re-editable PNG (embeds scene metadata); overwritten on every save
//   <id>.thumb.png — small preview for the history strip; overwritten alongside .png
//   <id>.orig.png  — the pristine capture as first taken; written once, at creation,
//                    and never rewritten afterwards, so "back to original" always has
//                    a real original to go back to no matter how much has been edited
// index.json holds metadata only (no pixel bytes) so listing history is cheap.
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { plainPngByteSize } from '../src/png-meta.js';

// Older indexes have no size field. Read their PNG once per file revision,
// then cache the result; never report the editable archive's inflated size.
const copySizeCache = new Map();
export function listRecentWithCopySizes(dir) {
  const idx = loadRecentIndex(dir);
  return idx.entries.map((entry) => {
    if (!RECENT_ID_RE.test(entry.id)) return { ...entry, copyBytes: null };
    if (Number.isFinite(entry.copyBytes) && entry.copyBytes > 0) return entry;
    const path = join(dir, `${entry.id}.png`);
    try {
      const stat = statSync(path);
      const key = `${stat.mtimeMs}:${stat.size}`;
      let cached = copySizeCache.get(path);
      if (!cached || cached.key !== key) {
        cached = { key, size: plainPngByteSize(readFileSync(path)) };
        if (copySizeCache.size >= 200) copySizeCache.clear();
        copySizeCache.set(path, cached);
      }
      return { ...entry, copyBytes: cached.size };
    } catch { return { ...entry, copyBytes: null }; }
  });
}

function recentIndexPath(dir) { return join(dir, 'index.json'); }

// The id format doubles as a path-traversal guard: every function below that
// takes an id validates it against this BEFORE joining it into a path, so a
// forged/corrupted id can never resolve outside `dir`.
export const RECENT_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

export function genRecentId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${stamp}-${hex}`;
}

function fileExists(p) {
  try { statSync(p); return true; } catch { return false; }
}

// Recovery path for a missing/corrupt index.json: scan `dir` for files that
// look like "<id>.png" and rebuild metadata from the filesystem alone (mtime
// stands in for created/updated time; w/h/objectCount are unknown so they
// default to 0). A bad index must never make the actual screenshots
// unreachable — this is the fallback loadRecentIndex() reaches for.
export function rebuildRecentIndex(dir) {
  let files = [];
  try { files = readdirSync(dir); } catch { files = []; }
  const entries = [];
  for (const f of files) {
    if (!f.endsWith('.png') || f.endsWith('.thumb.png') || f.endsWith('.orig.png')) continue;
    const id = f.slice(0, -'.png'.length);
    if (!RECENT_ID_RE.test(id)) continue;
    let mtimeMs = Date.now();
    try { mtimeMs = statSync(join(dir, f)).mtimeMs; } catch { /* keep the Date.now() fallback */ }
    entries.push({ id, name: f, createdAt: mtimeMs, updatedAt: mtimeMs, w: 0, h: 0, objectCount: 0, pinned: false });
  }
  entries.sort((a, b) => b.createdAt - a.createdAt);
  return { version: 1, entries };
}

export function loadRecentIndex(dir) {
  try {
    const raw = JSON.parse(readFileSync(recentIndexPath(dir), 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return rebuildRecentIndex(dir);
    return raw;
  } catch {
    // File missing, JSON broken, or wrong shape — never throw out of here;
    // fall back to reconstructing from disk instead.
    return rebuildRecentIndex(dir);
  }
}

// Atomic write (write-to-.tmp then rename-over) so a crash mid-write can never
// leave a half-written index.json for loadRecentIndex() to trip over — rename
// is a single filesystem operation on the same volume.
export function saveRecentIndex(dir, idx) {
  mkdirSync(dir, { recursive: true });
  const file = recentIndexPath(dir);
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(idx, null, 2));
  renameSync(tmp, file);
}

export function removeRecentFiles(dir, id) {
  for (const suffix of ['.png', '.thumb.png', '.orig.png']) {
    try { unlinkSync(join(dir, `${id}${suffix}`)); } catch { /* already gone / never existed */ }
  }
}

// Two-stage prune. Both stages skip pinned:true entries — pinning is the
// user's explicit "never auto-delete this" signal, so it overrides both the
// per-count cap and the disk-space safety net below.
//
// `checkSize` gates the (b) total-size stage, which costs up to 3 statSync
// calls per entry (60 syscalls at the default 20-entry limit). Auto-save fires
// on a ~2s timer, so saveRecentEntry() only asks for the size check when a
// brand-new entry is being created (i.e. the count could have just grown);
// plain in-place updates of an existing entry skip it — the count-cap stage
// above (cheap: no stat calls) still runs every time.
export function pruneRecent(dir, idx, limit, { checkSize = true } = {}) {
  const cappedLimit = Math.min(100, Math.max(1, Number(limit) || 20));

  // (a) count cap: keep only the newest `cappedLimit` non-pinned entries.
  const pinned = idx.entries.filter((e) => e.pinned);
  const unpinned = idx.entries.filter((e) => !e.pinned).sort((a, b) => b.createdAt - a.createdAt);
  const dropByCount = unpinned.slice(cappedLimit);
  for (const e of dropByCount) removeRecentFiles(dir, e.id);
  let entries = pinned.concat(unpinned.slice(0, cappedLimit));

  // (b) total-size safety net: re-editable PNGs can be large even within the
  // count cap, so if `dir` as a whole exceeds this budget, evict the oldest
  // non-pinned entries first until back under it.
  if (checkSize) {
    const CAP_BYTES = 400 * 1024 * 1024;
    const sizeOf = (id) => {
      let total = 0;
      for (const suffix of ['.png', '.thumb.png', '.orig.png']) {
        try { total += statSync(join(dir, `${id}${suffix}`)).size; } catch { /* missing file contributes 0 */ }
      }
      return total;
    };
    let totalSize = entries.reduce((sum, e) => sum + sizeOf(e.id), 0);
    if (totalSize > CAP_BYTES) {
      const byAgeAsc = entries.filter((e) => !e.pinned).sort((a, b) => a.createdAt - b.createdAt);
      for (const e of byAgeAsc) {
        if (totalSize <= CAP_BYTES) break;
        totalSize -= sizeOf(e.id);
        removeRecentFiles(dir, e.id);
        entries = entries.filter((x) => x.id !== e.id);
      }
    }
  }

  entries.sort((a, b) => b.createdAt - a.createdAt);
  return { version: 1, entries };
}

// Create-or-update one history entry: writes up to three files atomically,
// never overwrites an existing .orig.png, prunes the index, and persists it.
// Returns { ok:true, entry } or { ok:false, error }.
export function saveRecentEntry(dir, payload, limit) {
  try {
    const { id, png, thumb, orig, name, w, h, objectCount } = payload || {};
    mkdirSync(dir, { recursive: true });
    const idx = loadRecentIndex(dir);
    // Structured-clone hands these back as Uint8Array views; Buffer.from(u8)
    // would copy through a (mis)interpreted array-of-numbers path for some
    // typed-array inputs, so go through the buffer/byteOffset/byteLength
    // triple explicitly to get a zero-copy view onto the exact bytes sent.
    const toBuf = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
    const writeAtomic = (file, buf) => {
      const tmp = file + '.tmp';
      writeFileSync(tmp, buf);
      renameSync(tmp, file);
    };

    let entry = (id != null && RECENT_ID_RE.test(id))
      ? idx.entries.find((e) => e.id === id) || null
      : null;

    const isNew = !entry;
    if (!entry) {
      // No id, or an id that isn't (or is no longer) in the index: treat
      // this as a brand-new capture rather than guessing at reuse.
      const newId = genRecentId();
      entry = { id: newId, name: name || `${newId}.png`, createdAt: Date.now(), updatedAt: Date.now(), w: w || 0, h: h || 0, objectCount: objectCount || 0, pinned: false };
      idx.entries.push(entry);
    } else {
      entry.updatedAt = Date.now();
      entry.name = name || entry.name;
      entry.w = w || 0;
      entry.h = h || 0;
      entry.objectCount = objectCount || 0;
      // createdAt and pinned are deliberately left alone — this is an edit
      // of an existing history entry, not a new one.
    }

    if (png) {
      const bytes = toBuf(png);
      writeAtomic(join(dir, `${entry.id}.png`), bytes);
      entry.copyBytes = plainPngByteSize(bytes);
    }
    if (thumb) writeAtomic(join(dir, `${entry.id}.thumb.png`), toBuf(thumb));
    // The .orig.png is the one guaranteed-untouched copy of what was actually
    // captured; once it exists we must never overwrite it, or "revert to
    // original" would silently start reverting to an edit.
    const origPath = join(dir, `${entry.id}.orig.png`);
    if (orig && !fileExists(origPath)) writeAtomic(origPath, toBuf(orig));

    // Only a brand-new entry can have just pushed the count over the limit or
    // grown total disk usage meaningfully enough to need the (expensive)
    // total-size check; a plain update of an existing entry skips it.
    const pruned = pruneRecent(dir, idx, limit, { checkSize: isNew });
    saveRecentIndex(dir, pruned);
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// which:'orig' reads the pristine capture-time PNG, falling back to the
// (possibly edited) main PNG if no .orig.png was ever written for this entry
// (e.g. an index rebuilt by rebuildRecentIndex() has no orig record).
// which:'scene' (or anything else) reads the main <id>.png.
export function readRecentFile(dir, id, which) {
  if (!RECENT_ID_RE.test(id)) return null;
  if (which === 'orig') {
    try { return readFileSync(join(dir, `${id}.orig.png`)); }
    catch { /* no orig on disk for this entry — fall through to the edited PNG */ }
  }
  try { return readFileSync(join(dir, `${id}.png`)); }
  catch { return null; }
}

export function readRecentThumb(dir, id) {
  if (!RECENT_ID_RE.test(id)) return null; // malformed id — treat like "not found"
  try { return readFileSync(join(dir, `${id}.thumb.png`)); }
  catch { return null; }
}

export function removeRecentEntry(dir, id) {
  if (!RECENT_ID_RE.test(id)) return { ok: false, error: 'invalid id' };
  try {
    removeRecentFiles(dir, id);
    const idx = loadRecentIndex(dir);
    idx.entries = idx.entries.filter((e) => e.id !== id);
    saveRecentIndex(dir, idx);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export function setRecentPinned(dir, id, pinned) {
  if (!RECENT_ID_RE.test(id)) return { ok: false, error: 'invalid id' };
  try {
    const idx = loadRecentIndex(dir);
    const entry = idx.entries.find((e) => e.id === id);
    if (!entry) return { ok: false, error: 'not found' };
    entry.pinned = !!pinned;
    saveRecentIndex(dir, idx);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

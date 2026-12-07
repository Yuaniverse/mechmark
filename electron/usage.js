// Anonymous usage counting (used-today + captures-per-day).
//
// Privacy contract — keep it this narrow:
//   * Identity is a random UUID generated on first launch and stored locally.
//     No account name, machine name, file name, image or screen content is
//     ever recorded. (A hash of the account would NOT be anonymous: employee
//     IDs are easy to enumerate.)
//   * Stored per local day: { opened, captures }. `opened` = the main window
//     was shown or focused that day (a hidden launch-at-login start does not
//     count); `captures` = screenshots delivered to the main window.
//   * Every install APPENDS to ONE shared, pre-created file
//     (<share>/usage-log.jsonl). Never create a per-user file on the share:
//     NTFS records the creating account as the file OWNER, which anyone who
//     can read the share can see — a per-user file would name its user.
//     Appending to an existing file does not change or add any owner info.
//     If the log file does not exist, nothing is uploaded (it is NOT created).
//     File-server admins can still correlate writes via server audit logs;
//     this protects against colleagues, not against IT.
//
// Upload contract — at most one successful share write per calendar day:
//   * Counting only touches the local file (userData/usage.json).
//   * Finished days (today excluded) not yet sent are appended as one JSON
//     line each, in a single write. The first success of a day ends that day's
//     uploads. A failure (share unreachable, e.g. from home) is retried no
//     sooner than an hour later, on the hourly tick / focus / capture.
//   * A crash between append and local save can duplicate lines; the report
//     de-duplicates by (id, day).
//   * Consequence: today's numbers show up in the report tomorrow at the
//     earliest (the next day the app runs).
//
// Only packaged builds count; dev runs (`npm run app`) share the installed
// app's userData and would otherwise pollute the stats.
// Config: usage.json `share` overrides the share dir; "" disables all
// counting. Test overrides (process-local, never set globally):
//   MECHMARK_USAGE_SHARE=<dir>        use another share dir (also enables dev runs)
//   MECHMARK_USAGE_TODAY=YYYY-MM-DD   pretend today is that date
//   MECHMARK_USAGE_RETRY_MS=<n>       retry throttle instead of 1 hour
import { readFileSync, writeFileSync, renameSync, mkdirSync, constants as FS } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_SHARE = '\\\\wncfile3\\ji0000\\Public\\Mechmark\\usageShare';
export const LOG_NAME = 'usage-log.jsonl';
const HOUR = 60 * 60 * 1000;
const retryEnv = Number(process.env.MECHMARK_USAGE_RETRY_MS);
const RETRY_MS = process.env.MECHMARK_USAGE_RETRY_MS && retryEnv >= 0 ? retryEnv : HOUR;

let state = null;      // { id, share?, days: { 'YYYY-MM-DD': { opened, captures, sent? } }, lastUploadDay? }
let statePath = null;
let appVersion = '';
let uploading = false;
let lastAttemptAt = 0; // in-memory throttle for failed attempts

export function localDay(d = new Date()) {
  const override = process.env.MECHMARK_USAGE_TODAY;
  if (override && /^\d{4}-\d{2}-\d{2}$/.test(override)) return override;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function sharePath() {
  if (process.env.MECHMARK_USAGE_SHARE) return process.env.MECHMARK_USAGE_SHARE;
  if (state && typeof state.share === 'string') return state.share; // "" = disabled
  return DEFAULT_SHARE;
}

function enabled() { return !!state && sharePath() !== ''; }

function save() {
  try {
    const tmp = statePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, statePath);
  } catch (err) { console.error('[usage] could not save local usage:', err && err.message); }
}

function load(dir) {
  statePath = join(dir, 'usage.json');
  let s = null;
  try { s = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  if (!s || typeof s !== 'object') s = {};
  if (typeof s.id !== 'string' || !s.id) s.id = randomUUID();
  if (!s.days || typeof s.days !== 'object') s.days = {};
  state = s;
}

function todayEntry() {
  const day = localDay();
  if (!state.days[day]) state.days[day] = { opened: false, captures: 0 };
  return state.days[day];
}

/** Pure: finished, unsent days as log lines (one JSON object per line). */
export function pendingLines(s, today, version) {
  const days = Object.keys(s.days || {}).filter((d) => d < today && !s.days[d].sent).sort();
  const lines = days.map((day) => JSON.stringify({
    id: s.id, day, opened: !!s.days[day].opened, captures: s.days[day].captures | 0, v: version,
  }));
  return { days, text: lines.length ? lines.join('\n') + '\n' : '' };
}

async function maybeUpload() {
  if (!enabled() || uploading) return;
  const today = localDay();
  if (state.lastUploadDay === today) return;             // already succeeded today
  if (lastAttemptAt && Date.now() - lastAttemptAt < RETRY_MS) return; // failed recently
  const { days, text } = pendingLines(state, today, appVersion);
  if (!days.length) { state.lastUploadDay = today; save(); return; }
  uploading = true;
  lastAttemptAt = Date.now();
  let fh = null;
  try {
    // O_APPEND without O_CREAT: append-only (atomic per write on the server)
    // and never create the file — see the ownership note at the top.
    fh = await open(join(sharePath(), LOG_NAME), FS.O_WRONLY | FS.O_APPEND);
    await fh.write(text);
    await fh.close(); fh = null;
    for (const d of days) state.days[d].sent = true;
    state.lastUploadDay = today;
    lastAttemptAt = 0;
    save();
    console.log(`[usage] appended ${days.length} day(s)`);
  } catch (err) {
    console.warn('[usage] upload skipped, will retry later:', err && err.code, err && err.message);
  } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
    uploading = false;
  }
}

/** Call once from app.whenReady(). Never throws. */
export function initUsage({ userDataDir, version, packaged }) {
  try {
    if (!packaged && !process.env.MECHMARK_USAGE_SHARE) return; // dev run: off
    appVersion = version || '';
    mkdirSync(userDataDir, { recursive: true });
    load(userDataDir);
    save();
    if (!enabled()) return;
    maybeUpload();
    // Hourly tick: local date check + throttled retry. Deliberately does not
    // mark the day as used: a tray-resident app would otherwise count every day.
    const t = setInterval(() => { try { maybeUpload(); } catch { /* ignore */ } }, HOUR);
    if (t.unref) t.unref();
  } catch (err) {
    console.error('[usage] init failed:', err && err.message);
    state = null;
  }
}

/** Call when the main window is shown or focused. Never throws. */
export function noteOpen() {
  try {
    if (!enabled()) return;
    const e = todayEntry();
    if (!e.opened) { e.opened = true; save(); }
    maybeUpload();
  } catch { /* ignore */ }
}

/** Call when a screenshot has been delivered to the main window. Never throws. */
export function noteCapture() {
  try {
    if (!enabled()) return;
    todayEntry().captures += 1;
    save();
    maybeUpload();
  } catch { /* counting must never break capture */ }
}

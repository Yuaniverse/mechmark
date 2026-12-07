// Shared reader for the anonymous usage log written by electron/usage.js.
// Used by tools/usage-report.js (CSV) and tools/usage-dashboard.js (live page).
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_SHARE = '\\\\wncfile3\\ji0000\\Public\\Mechmark\\usageShare';
export const LOG_NAME = 'usage-log.jsonl';

// Parse the log into one entry per (id, day). Duplicate lines (possible after a
// crash) are merged, not summed; malformed lines are counted and skipped.
export function readEntries(shareDir = DEFAULT_SHARE) {
  const file = join(shareDir, LOG_NAME);
  const text = readFileSync(file, 'utf8');
  const entries = new Map(); // `${id}|${day}` -> { id, day, opened, captures, v }
  let bad = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { bad++; continue; }
    if (!r || typeof r.id !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.day || '')) { bad++; continue; }
    const k = `${r.id}|${r.day}`;
    const prev = entries.get(k);
    const cur = { id: r.id, day: r.day, opened: !!r.opened, captures: Math.max(0, r.captures | 0), v: String(r.v || '') };
    if (prev) {
      prev.opened = prev.opened || cur.opened;
      prev.captures = Math.max(prev.captures, cur.captures);
      if (cur.v > prev.v) prev.v = cur.v;
    } else entries.set(k, cur);
  }
  return { entries: [...entries.values()], bad, mtime: statSync(file).mtime };
}

// A day counts as "used" when the window was shown/focused OR a capture was made.
export function summarize(entries) {
  const users = new Map();
  const byDay = new Map();
  for (const e of entries) {
    const used = e.opened || e.captures > 0;
    const u = users.get(e.id) || { id: e.id, days: 0, caps: 0, last: '', v: '' };
    u.caps += e.captures;
    if (used) { u.days += 1; if (e.day > u.last) u.last = e.day; }
    if (e.v > u.v) u.v = e.v;
    users.set(e.id, u);
    const d = byDay.get(e.day) || { users: 0, captures: 0 };
    d.captures += e.captures;
    if (used) d.users += 1;
    byDay.set(e.day, d);
  }
  const rows = [...users.values()].sort((a, b) => b.days - a.days || b.caps - a.caps);
  return { rows, byDay };
}

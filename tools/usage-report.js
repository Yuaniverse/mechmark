// Summarise anonymous MechMark usage from the shared append-only log written
// by electron/usage.js.
//
//   node tools/usage-report.js [shareDir] [outDir]
//
// shareDir defaults to the production share; outDir defaults to the current
// folder. Writes two Excel-friendly CSVs (UTF-8 with BOM):
//   usage-by-user.csv  one row per anonymous id: days used, captures, last day, version
//   usage-by-day.csv   one row per date: users active, captures
// A day counts as "used" when the window was shown/focused OR a capture was made.
// Duplicate (id, day) lines (possible after a crash) are merged, not summed.
// Note: apps upload finished days, so today is never included and recent days
// fill in as people next open MechMark.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_SHARE, readEntries, summarize } from './usage-data.js';

const shareDir = process.argv[2] || DEFAULT_SHARE;
const outDir = resolve(process.argv[3] || '.');

const { entries, bad } = readEntries(shareDir);
const { rows, byDay } = summarize(entries);

const csv = (lines) => '\uFEFF' + lines.map((l) => l.join(',')).join('\r\n') + '\r\n';
writeFileSync(join(outDir, 'usage-by-user.csv'), csv([
  ['anonymous_id', 'days_used', 'captures', 'last_used', 'version'],
  ...rows.map((r) => [r.id, r.days, r.caps, r.last, r.v]),
]));
writeFileSync(join(outDir, 'usage-by-day.csv'), csv([
  ['date', 'active_users', 'captures'],
  ...[...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, e]) => [d, e.users, e.captures]),
]));

const pad = (n) => String(n).padStart(2, '0');
const ago = (n) => { const d = new Date(Date.now() - n * 864e5); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const activeSince = (since) => rows.filter((r) => r.last && r.last >= since).length;
console.log(`Users ever used      : ${rows.filter((r) => r.days > 0).length}`);
console.log(`Active last 7 days   : ${activeSince(ago(7))}`);
console.log(`Active last 30 days  : ${activeSince(ago(30))}`);
console.log(`Total captures       : ${rows.reduce((s, r) => s + r.caps, 0)}`);
if (bad) console.log(`Skipped bad lines    : ${bad}`);
console.log(`CSV written to       : ${outDir}`);

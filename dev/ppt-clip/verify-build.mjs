// Checks a fresh build: ASAR version and that the shipped app files are
// byte-identical to the repo. node dev/ppt-clip/verify-build.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

const archive = 'dist/win-unpacked/resources/app.asar';
const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
console.log('asar version:', pkg.version);
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = ['index.html', ...['src', 'electron', 'vendor'].flatMap(walk)];
let same = 0; const diff = [];
for (const f of files) {
  const rel = f.replace(/\\/g, '/');
  let packed;
  // @electron/asar on Windows resolves nested entries with the OS separator.
  try { packed = asar.extractFile(archive, rel); } catch {
    try { packed = asar.extractFile(archive, f); } catch { diff.push(rel + ' (missing)'); continue; }
  }
  if (Buffer.compare(packed, readFileSync(f)) === 0) same++; else diff.push(rel);
}
console.log(`files identical: ${same}/${files.length}`);
for (const n of ['src/ppt-export.js', 'src/ppt-record.js', 'src/ppt-xml.js', 'src/zip.js']) console.log(n, files.includes(n.replace(/\//g, '\\')) ? 'in repo' : '?');
if (diff.length) { console.log('DIFFERENT:', diff); process.exit(1); }

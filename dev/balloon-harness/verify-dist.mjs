// Run after packaging: node dev/balloon-harness/verify-dist.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import * as asar from '@electron/asar';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
assert.equal(lock.version, pkg.version);
assert.equal(lock.packages[''].version, pkg.version);
const archive = join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
assert.equal(JSON.parse(asar.extractFile(archive, 'package.json')).version, pkg.version);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? files(path) : [path];
  });
}
const packagedSources = [];
for (const path of [...files(join(root, 'src')), ...files(join(root, 'electron')), join(root, 'index.html')]) {
  const name = relative(root, path);
  const sourceHash = hash(readFileSync(path));
  assert.equal(hash(asar.extractFile(archive, name)), sourceHash, `Packaged source differs: ${name}`);
  packagedSources.push({ name, sha256: sourceHash });
}
// PowerShell cannot read app.asar: this helper must physically be unpacked.
assert.equal(hash(readFileSync(join(archive + '.unpacked', 'electron', 'native-capture.ps1'))),
  hash(readFileSync(join(root, 'electron', 'native-capture.ps1'))));
const targets = process.argv.includes('--portable-only') ? ['Portable'] : ['Setup', 'Portable'];
const artifacts = targets.map((target) => {
  const path = join(root, 'dist', `MechMark ${target} ${pkg.version}.exe`);
  const stat = statSync(path), bytes = readFileSync(path);
  assert(stat.mtimeMs >= statSync(join(root, 'package.json')).mtimeMs, 'Stale artifact');
  assert(stat.size > 50_000_000, 'Truncated artifact');
  assert.equal(bytes.subarray(0, 2).toString(), 'MZ');
  return { path, bytes: stat.size, modifiedUtc: stat.mtime.toISOString(), sha256: hash(bytes) };
});
const report = { version: pkg.version, verifiedUtc: new Date().toISOString(), artifacts, packagedSources };
const output = join(root, 'output', 'dist-builds', `${pkg.version}-verification.json`);
mkdirSync(join(root, 'output', 'dist-builds'), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ version: pkg.version, artifacts, sourceFilesVerified: packagedSources.length, report: output }, null, 2));

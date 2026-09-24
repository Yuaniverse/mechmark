const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');
global.window = { __SCROLL_DEBUG__: true };
vm.runInThisContext(fs.readFileSync(path.resolve(__dirname, '../../electron/scroll-stitch.js'), 'utf8'));
const manifestPath = path.resolve(process.argv[2]);
const manifest = JSON.parse(fs.readFileSync(manifestPath));
for (const sample of manifest.cases) {
  const s = new window.ScrollStitcher(manifest.width);
  console.log('CASE', sample.name);
  for (const entry of sample.frames) {
    const f = { data: new Uint8ClampedArray(fs.readFileSync(path.join(path.dirname(manifestPath), entry.file))), width: manifest.width, height: manifest.height };
    let r;
    for (let i = 0; i < 3; i++) {
      r = s.ingest(f);
      if (i === 1) console.log(JSON.stringify({ position: entry.position, settled: r, debug: s.lastDebug }));
    }
    console.log(JSON.stringify({ position: entry.position, result: r, insets: s.fixedInsets, path: s.lastDebug.path, anchor: s.lastDebug.anchor }));
  }
  console.log('HEIGHT', s.totalHeight, 'expected', manifest.height + sample.frames.at(-1).position);
  assert.equal(s.totalHeight, manifest.height + sample.frames.at(-1).position, sample.name);
  const output = Buffer.concat([
    ...(s._fixedTopPixels ? [Buffer.from(s._fixedTopPixels)] : []),
    ...s._chunks.map(c => Buffer.from(c.data)),
    ...(s._fixedBottomPixels ? [Buffer.from(s._fixedBottomPixels)] : []),
  ]);
  fs.writeFileSync(path.join(path.dirname(manifestPath), sample.name + '-stitched.rgba'), output);
}

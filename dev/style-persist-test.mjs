// Checks that line widths + text size survive a "restart" (fresh module load).
// Run: node dev/style-persist-test.mjs
const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
const url = new URL('../src/style.js', import.meta.url).href;
let fail = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) fail++; };

// Launch 1: change sizes.
let s = await import(url + '?run=1');
ok(s.current.lineWidth === 2.5 && s.current.textSize === 15, 'defaults on first launch');
s.set('lineWidth', 4); s.set('dimLineWidth', 2); s.set('textSize', 22);

// Launch 2: fresh module, same storage.
s = await import(url + '?run=2');
ok(s.current.lineWidth === 4, 'lineWidth remembered: ' + s.current.lineWidth);
ok(s.current.dimLineWidth === 2, 'dimLineWidth remembered: ' + s.current.dimLineWidth);
ok(s.current.textSize === 22, 'textSize remembered: ' + s.current.textSize);

// Auto-scale on + big image: stored value must stay the user's base, not the scaled one.
s.setAutoScale(true);
s.applyImageScale(2000, 1500); // factor 2
ok(s.current.lineWidth === 8, 'scaled current = 8: ' + s.current.lineWidth);
s = await import(url + '?run=3');
ok(s.current.lineWidth === 4, 'base (not scaled) stored with auto on: ' + s.current.lineWidth);

// Corrupt storage keeps defaults.
store['mechmark.styleSizes'] = '{bad';
s = await import(url + '?run=4');
ok(s.current.lineWidth === 2.5, 'corrupt data -> defaults');

process.exit(fail ? 1 : 0);

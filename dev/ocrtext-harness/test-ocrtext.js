// Node-side unit tests for the pure text-assembly helpers in
// src/tools/ocrtext.js (mergeNumericRuns, selectedText).
//
// ocrtext.js is a plain ES module and the repo's package.json sets
// "type": "module" for the whole tree, so a normal `import` from this file
// (also loaded as ESM) resolves it directly with Node's native ESM loader —
// no bundler/transpile step needed.
//
// ocrtext.js does reference `document` (canvasEl(), setCursor()) and
// `window` (window.mechmarkHost) — but only from inside function bodies
// that are never called at module-evaluation time (they only run once the
// tool is activated by the app: tool.onPointerDown/Move/Up, activate(),
// runOCR(), init()). None of that is invoked here, so importing the module
// in plain Node (no DOM/canvas globals present) is safe as-is; nothing in
// ocrtext.js needed to change to make it Node-importable.
import { selectedText, mergeNumericRuns } from '../../src/tools/ocrtext.js';

let passed = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('FAIL: ' + msg);
  passed++;
  console.log('  ok - ' + msg);
}

// Build a word token. x/y/w/h are irrelevant to these text-assembly tests
// and are filled with fixed placeholder values.
function W(text, line, order) {
  return { text, x: order * 10, y: line * 20, w: 10, h: 10, line, order };
}

// Convenience: build a same-line word list from a token-text array, order
// 0..n-1, all on line 0 (unless overridden per test).
function line(...texts) {
  return texts.map((t, i) => W(t, 0, i));
}

console.log('Test 1: 繁中 + OCR-split decimal (25 / · / 4) merges to 25.4, glued to CJK');
{
  const words = line('軸', '承', '外', '徑', '25', '·', '4', '公', '厘');
  const out = selectedText(words, 0, 8);
  ok(out === '軸承外徑25.4公厘', `got ${JSON.stringify(out)}`);
}

console.log('Test 2: pure English — no regression, all spaces preserved');
{
  const words = line('Bearing', 'outer', 'diameter', 'is', '25.4', 'millimeters.');
  const out = selectedText(words, 0, 5);
  ok(out === 'Bearing outer diameter is 25.4 millimeters.', `got ${JSON.stringify(out)}`);
}

console.log('Test 3: English + OCR-split decimal (25 / · / 4) merges, spaces around it kept');
{
  const words = line('Bearing', 'outer', 'diameter', 'is', '25', '·', '4', 'millimeters.');
  const out = selectedText(words, 0, 7);
  ok(out === 'Bearing outer diameter is 25.4 millimeters.', `got ${JSON.stringify(out)}`);
}

console.log('Test 4: chained thousands-separator merge, comma stays a comma (not normalised to dot)');
{
  const words = line('1', ',', '000', ',', '000');
  const out = selectedText(words, 0, 4);
  ok(out === '1,000,000', `got ${JSON.stringify(out)}`);
}

console.log('Test 5: separator not flanked by digits on both sides — no merge, existing spacing rules apply');
{
  const words = line('你', '好', '·', '世', '界');
  const out = selectedText(words, 0, 4);
  ok(out === '你好 · 世界', `got ${JSON.stringify(out)}`);
}

console.log('Test 6: CJK + mixed alnum token (M6) — M6 is not a pure-numeric token, space kept');
{
  const words = line('使', '用', 'M6', '螺', '絲');
  const out = selectedText(words, 0, 4);
  ok(out === '使用 M6 螺絲', `got ${JSON.stringify(out)}`);
}

console.log('Test 7: number + CJK glued even without any merge needed (already a single token)');
{
  const words = line('外', '徑', '25.4', '公', '厘');
  const out = selectedText(words, 0, 4);
  ok(out === '外徑25.4公厘', `got ${JSON.stringify(out)}`);
}

console.log('Test 8: cross-line tokens never merge, even if they look like a split decimal');
{
  const words = [W('25', 0, 0), W('·', 1, 1), W('4', 1, 2)];
  const out = selectedText(words, 0, 2);
  ok(out.includes('\n'), `expected a newline in ${JSON.stringify(out)}`);
  ok(out !== '25.4', `must not collapse across lines, got ${JSON.stringify(out)}`);
  ok(out === '25\n· 4', `got ${JSON.stringify(out)}`); // line 2: '·' + '4' — same line, but '·' isn't a digit token so no merge; normal (non-CJK) spacing applies
}

console.log('Test 9: mergeNumericRuns in isolation');
{
  const merged = mergeNumericRuns(line('25', '·', '4'));
  ok(merged.length === 1, `expected 1 merged token, got ${merged.length}`);
  ok(merged[0].text === '25.4', `got ${JSON.stringify(merged[0].text)}`);

  const notMerged = mergeNumericRuns(line('25', '·', 'abc'));
  ok(notMerged.length === 3, `expected no merge (3 tokens), got ${notMerged.length}`);
  ok(notMerged.map((w) => w.text).join('|') === '25|·|abc', `got ${JSON.stringify(notMerged.map((w) => w.text))}`);
}

console.log('Test 10: boundary cases — empty selection, single token, reversed start/end order');
{
  const words = line('foo', 'bar');
  ok(selectedText(words, null, 1) === '', 'null startOrder -> empty string');
  ok(selectedText(words, 0, null) === '', 'null endOrder -> empty string');
  ok(selectedText(words, 5, 6) === '', 'out-of-range order -> empty string (no matching words)');
  ok(selectedText(words, 0, 0) === 'foo', 'single-token selection returns just that token');
  ok(selectedText(words, 1, 0) === 'foo bar', 'reversed start/end (hi/lo swap) behaves same as 0,1');
  ok(selectedText(words, 0, 1) === selectedText(words, 1, 0), 'order args are order-independent (lo/hi swap)');
}

console.log(`\n${passed} assertions passed.`);

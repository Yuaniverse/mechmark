// Node test harness for src/png-meta.js — no DOM, no browser needed.
// Run: node dev/png-meta-test/test-png-meta.js
import { encodeSceneChunk, decodeSceneChunk } from '../../src/png-meta.js';

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  ok  - ${name}`); }
  else { fail++; console.log(`  FAIL - ${name}`); }
}

// ---- minimal legal 1x1 PNG (well-known transparent single pixel) ----
const MINIMAL_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function minimalPng() {
  return new Uint8Array(Buffer.from(MINIMAL_PNG_B64, 'base64'));
}

// ---- independent CRC32 (reimplemented separately from src/png-meta.js, to
// actually cross-check its output rather than testing it against itself) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- independent chunk walker (also reimplemented separately, used to
// validate structural legality of encodeSceneChunk's output) ----
function walkChunks(bytes) {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== SIG[i]) throw new Error('bad signature at walkChunks');
  }
  const chunks = [];
  let off = 8;
  while (off < bytes.length) {
    if (off + 8 > bytes.length) throw new Error('chunk header runs past EOF');
    const len = (bytes[off] << 24 | bytes[off + 1] << 16 | bytes[off + 2] << 8 | bytes[off + 3]) >>> 0;
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;
    if (crcEnd > bytes.length) throw new Error(`chunk ${type} data/crc runs past EOF`);
    const data = bytes.subarray(dataStart, dataEnd);
    const storedCrc = (bytes[dataEnd] << 24 | bytes[dataEnd + 1] << 16 | bytes[dataEnd + 2] << 8 | bytes[dataEnd + 3]) >>> 0;
    chunks.push({ type, data, storedCrc, crcInput: bytes.subarray(off + 4, dataEnd) });
    off = crcEnd;
    if (type === 'IEND') break;
  }
  return chunks;
}

console.log('Test 1: roundtrip with CJK + special characters');
{
  const png = minimalPng();
  const payload = JSON.stringify({
    app: 'mechmark', version: 1,
    note: '中文測試 – special chars: "quotes", \\backslash\\, \n newline, 🎯emoji, <tag>&amp;',
    objects: [{ id: 'o1', kind: 'linear', a: { x: 1, y: 2 }, b: { x: 3, y: 4 } }],
  });
  const out = encodeSceneChunk(png, payload);
  check('output is a Uint8Array', out instanceof Uint8Array);
  check('output is larger than input (chunk was added)', out.length > png.length);
  const decoded = decodeSceneChunk(out);
  check('decoded is non-null', decoded !== null);
  check('decoded matches original char-for-char', decoded === payload);
}

console.log('Test 2: re-embedding replaces, not duplicates');
{
  const png = minimalPng();
  const first = encodeSceneChunk(png, JSON.stringify({ v: 'first-payload' }));
  const second = encodeSceneChunk(first, JSON.stringify({ v: 'second-payload-is-longer-than-the-first-one' }));
  const chunks = walkChunks(second);
  const sceneChunks = chunks.filter((c) => {
    if (c.type !== 'iTXt') return false;
    // sniff keyword the same way the module does
    let i = 0;
    while (i < c.data.length && c.data[i] !== 0) i++;
    const kw = Buffer.from(c.data.subarray(0, i)).toString('latin1');
    return kw === 'mechmark:scene';
  });
  check('exactly one mechmark:scene chunk after two embeds', sceneChunks.length === 1);
  const decoded = decodeSceneChunk(second);
  const parsed = JSON.parse(decoded);
  check('decoded reflects the SECOND embed, not the first', parsed.v === 'second-payload-is-longer-than-the-first-one');
}

console.log('Test 3: decodeSceneChunk never throws on bad input');
{
  const notPng = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  let r1;
  try { r1 = decodeSceneChunk(notPng); } catch (e) { r1 = `THREW: ${e.message}`; }
  check('non-PNG bytes -> null (no throw)', r1 === null);

  const png = minimalPng();
  const embedded = encodeSceneChunk(png, JSON.stringify({ x: 1 }));
  const truncated = embedded.subarray(0, Math.floor(embedded.length / 2));
  let r2;
  try { r2 = decodeSceneChunk(truncated); } catch (e) { r2 = `THREW: ${e.message}`; }
  check('truncated PNG -> null (no throw)', r2 === null);

  let r3;
  try { r3 = decodeSceneChunk(minimalPng()); } catch (e) { r3 = `THREW: ${e.message}`; }
  check('PNG with no mechmark chunk -> null (no throw)', r3 === null);

  let r4;
  try { r4 = decodeSceneChunk(null); } catch (e) { r4 = `THREW: ${e.message}`; }
  check('null input -> null (no throw)', r4 === null);

  let r5;
  try { r5 = decodeSceneChunk(new Uint8Array(0)); } catch (e) { r5 = `THREW: ${e.message}`; }
  check('empty bytes -> null (no throw)', r5 === null);
}

console.log('Test 4: encodeSceneChunk on non-PNG input returns it unchanged');
{
  const notPng = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9, 1, 2, 3]);
  const out = encodeSceneChunk(notPng, JSON.stringify({ x: 1 }));
  check('non-PNG passthrough, same length', out.length === notPng.length);
  check('non-PNG passthrough, same bytes', out.every((b, i) => b === notPng[i]));
}

console.log('Test 5: embedded PNG is structurally legal + CRC-correct on the new chunk');
{
  const png = minimalPng();
  const payload = JSON.stringify({ hello: 'world', arr: [1, 2, 3] });
  const out = encodeSceneChunk(png, payload);
  let chunks;
  let walkErr = null;
  try { chunks = walkChunks(out); } catch (e) { walkErr = e; }
  check('chunk walk reaches IEND without running out of bounds', walkErr === null);
  if (chunks) {
    check('IHDR is the first chunk', chunks[0].type === 'IHDR');
    check('IEND is the last chunk', chunks[chunks.length - 1].type === 'IEND');
    const idx = chunks.findIndex((c) => c.type === 'iTXt');
    check('iTXt chunk is present', idx !== -1);
    check('iTXt chunk sits immediately after IHDR', idx === 1);
    const itxt = chunks[idx];
    const recomputedCrc = crc32(itxt.crcInput);
    check('inserted iTXt chunk CRC matches independent recomputation', recomputedCrc === itxt.storedCrc);
    // sanity: every other original chunk's CRC also still checks out
    let allCrcOk = true;
    for (const c of chunks) {
      if (crc32(c.crcInput) !== c.storedCrc) allCrcOk = false;
    }
    check('every chunk in the output PNG has a valid CRC', allCrcOk);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

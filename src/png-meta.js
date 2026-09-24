// ===== PNG metadata embedding (re-editable PNG) =====
// Pure functions, no DOM: embed/extract a JSON payload in a PNG file's bytes
// via a standard iTXt chunk (keyword "mechmark:scene") inserted right after
// IHDR. This lets a saved PNG carry the full annotation scene so dropping it
// back into MechMark can restore an editable document instead of a flat image.
//
// Spec refs: PNG (ISO/IEC 15948) chunk layout + iTXt (§11.3.4.4).

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SCENE_KEYWORD = 'mechmark:scene';

// Byte size of the flattened PNG, excluding only our editable-scene chunk.
// No decoding, re-encoding or allocation of a second full image is needed.
export function plainPngByteSize(bytes) {
  if (!hasPngSignature(bytes)) return null;
  let off = 8, size = 8;
  while (off + 12 <= bytes.length) {
    const len = readUint32BE(bytes, off);
    const end = off + 12 + len;
    if (end > bytes.length) return null;
    const type = String.fromCharCode(...bytes.subarray(off + 4, off + 8));
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (!(type === 'iTXt' && readKeyword(data)?.keyword === SCENE_KEYWORD)) size += len + 12;
    if (type === 'IEND') return size;
    off = end;
  }
  return null;
}

function hasPngSignature(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) return false;
  return true;
}

// ---- CRC32 (PNG standard polynomial 0xEDB88320) ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeUint32BE(buf, offset, value) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readUint32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

// Walk the chunk stream defensively — stop (without throwing) the moment a
// chunk's declared length would run past the end of the buffer, rather than
// trusting a possibly-corrupt/truncated file.
function readChunks(bytes) {
  const chunks = [];
  let off = 8;
  const n = bytes.length;
  while (off + 8 <= n) {
    const len = readUint32BE(bytes, off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (len < 0 || dataEnd + 4 > n) break; // truncated/corrupt — stop here
    chunks.push({ type, data: bytes.subarray(dataStart, dataEnd) });
    off = dataEnd + 4; // skip CRC
    if (type === 'IEND') break;
  }
  return chunks;
}

function assemblePng(chunks) {
  let total = 8;
  const built = [];
  for (const c of chunks) {
    const len = c.data.length;
    const buf = new Uint8Array(8 + len + 4);
    writeUint32BE(buf, 0, len);
    buf[4] = c.type.charCodeAt(0);
    buf[5] = c.type.charCodeAt(1);
    buf[6] = c.type.charCodeAt(2);
    buf[7] = c.type.charCodeAt(3);
    buf.set(c.data, 8);
    const crc = crc32(buf.subarray(4, 8 + len)); // type + data
    writeUint32BE(buf, 8 + len, crc);
    built.push(buf);
    total += buf.length;
  }
  const out = new Uint8Array(total);
  out.set(Uint8Array.from(SIG), 0);
  let pos = 8;
  for (const b of built) { out.set(b, pos); pos += b.length; }
  return out;
}

function latin1Decode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

// Read the null-terminated keyword at the front of a tEXt/zTXt/iTXt chunk's
// data. Returns null if there's no terminator (malformed chunk).
function readKeyword(data) {
  let i = 0;
  while (i < data.length && data[i] !== 0) i++;
  if (i >= data.length) return null;
  return { keyword: latin1Decode(data.subarray(0, i)), afterNull: i + 1 };
}

function buildSceneITXtData(jsonText) {
  const enc = new TextEncoder();
  const keywordBytes = enc.encode(SCENE_KEYWORD);
  const textBytes = enc.encode(jsonText);
  const data = new Uint8Array(keywordBytes.length + 5 + textBytes.length);
  let o = 0;
  data.set(keywordBytes, o); o += keywordBytes.length;
  data[o++] = 0; // keyword null separator
  data[o++] = 0; // compression flag = 0 (uncompressed)
  data[o++] = 0; // compression method = 0
  data[o++] = 0; // empty language tag + its null separator
  data[o++] = 0; // empty translated keyword + its null separator
  data.set(textBytes, o);
  return data;
}

// Insert (or replace) a mechmark:scene iTXt chunk right after IHDR.
// Returns pngBytes unchanged if it isn't a valid PNG.
export function encodeSceneChunk(pngBytes, jsonText) {
  if (!hasPngSignature(pngBytes)) return pngBytes;
  try {
    let chunks = readChunks(pngBytes);
    if (!chunks.length) return pngBytes;
    // Drop any pre-existing mechmark:scene chunk so re-saving doesn't grow the
    // file with stale copies.
    chunks = chunks.filter((c) => {
      if (c.type !== 'iTXt') return true;
      const kw = readKeyword(c.data);
      return !(kw && kw.keyword === SCENE_KEYWORD);
    });
    const ihdrIdx = chunks.findIndex((c) => c.type === 'IHDR');
    const insertAt = ihdrIdx >= 0 ? ihdrIdx + 1 : 0;
    chunks.splice(insertAt, 0, { type: 'iTXt', data: buildSceneITXtData(jsonText) });
    return assemblePng(chunks);
  } catch {
    return pngBytes;
  }
}

// Find the mechmark:scene iTXt chunk and return its decoded JSON text, or
// null if not present / not parseable / not a PNG. Never throws.
export function decodeSceneChunk(pngBytes) {
  try {
    if (!hasPngSignature(pngBytes)) return null;
    const chunks = readChunks(pngBytes);
    for (const c of chunks) {
      if (c.type !== 'iTXt') continue;
      const kw = readKeyword(c.data);
      if (!kw || kw.keyword !== SCENE_KEYWORD) continue;
      const data = c.data;
      let p = kw.afterNull;
      if (p + 2 > data.length) return null;
      const compressionFlag = data[p];
      // compressionMethod = data[p + 1] — unused (only method 0 exists)
      p += 2;
      if (compressionFlag !== 0) return null; // only uncompressed text supported
      let langEnd = p;
      while (langEnd < data.length && data[langEnd] !== 0) langEnd++;
      if (langEnd >= data.length) return null;
      p = langEnd + 1;
      let transEnd = p;
      while (transEnd < data.length && data[transEnd] !== 0) transEnd++;
      if (transEnd >= data.length) return null;
      p = transEnd + 1;
      const textBytes = data.subarray(p);
      return new TextDecoder('utf-8').decode(textBytes);
    }
    return null;
  } catch {
    return null;
  }
}

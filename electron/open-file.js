import { basename, extname } from 'node:path';

export const MAX_OPEN_IMAGE_BYTES = 100 * 1024 * 1024;

// Keep this deliberately narrower than the renderer's generic image loader:
// these are the formats the Windows installer advertises in Explorer.
export const OPEN_IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
});

function unquote(arg) {
  if (typeof arg !== 'string') return '';
  const value = arg.trim();
  if (value.length >= 2 && (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  )) return value.slice(1, -1);
  return value;
}

export function mimeForOpenImage(filePath) {
  return OPEN_IMAGE_MIME[extname(filePath || '').toLowerCase()] || null;
}

// Windows may prepend the executable and Electron dev mode may add the app
// directory. Scan the argv array, but accept only the first supported path
// that the caller confirms is a regular file. This also naturally enforces
// MechMark's single-scene rule when Explorer passes several files at once.
export function firstOpenImagePath(argv, isRegularFile = null) {
  if (!Array.isArray(argv)) return null;
  for (const raw of argv) {
    const filePath = unquote(raw);
    if (!filePath || !mimeForOpenImage(filePath)) continue;
    if (!isRegularFile) return filePath;
    try {
      if (isRegularFile(filePath)) return filePath;
    } catch { /* a missing/inaccessible candidate is not an open request */ }
  }
  return null;
}

// Serial main-process queue. Pending entries contain paths only; bytes exist
// for at most the single in-flight item and are retained until renderer ACK.
export class OpenFileQueue {
  constructor({ statFile, readFile, sendFile, sendError, onResult = null, maxBytes = MAX_OPEN_IMAGE_BYTES }) {
    this.statFile = statFile;
    this.readFile = readFile;
    this.sendFile = sendFile;
    this.sendError = sendError;
    this.onResult = onResult;
    this.maxBytes = maxBytes;
    this.pending = [];
    this.inFlight = null;
    this.rendererReady = false;
    this.preparing = false;
    this.awaitingAck = false;
    this.nextId = 1;
  }

  enqueueArgs(argv) {
    const filePath = firstOpenImagePath(argv);
    if (!filePath) return false;
    this.pending.push({
      requestId: this.nextId++,
      filePath,
      name: basename(filePath),
      mime: mimeForOpenImage(filePath),
    });
    void this.pump();
    return true;
  }

  rendererBecameReady() {
    this.rendererReady = true;
    void this.pump();
  }

  rendererBecameUnavailable() {
    this.rendererReady = false;
    this.awaitingAck = false;
  }

  acknowledge(result) {
    if (!this.inFlight || !this.awaitingAck || result?.requestId !== this.inFlight.requestId) return false;
    this.onResult?.(this.inFlight, { ok: result.ok === true });
    this.pending.shift();
    this.inFlight = null;
    this.awaitingAck = false;
    this.rendererReady = true;
    void this.pump();
    return true;
  }

  async pump() {
    if (!this.rendererReady || this.preparing || this.awaitingAck) return;
    if (!this.inFlight) {
      const item = this.pending[0];
      if (!item) return;
      this.inFlight = item;
      this.preparing = true;
      try {
        const info = await this.statFile(item.filePath);
        if (!info?.isFile?.()) throw new Error('不是一般檔案');
        if (info.size > this.maxBytes) throw new Error(`圖片超過 ${Math.ceil(this.maxBytes / 1024 / 1024)} MB 上限`);
        const bytes = await this.readFile(item.filePath);
        if (bytes.byteLength > this.maxBytes) throw new Error(`圖片超過 ${Math.ceil(this.maxBytes / 1024 / 1024)} MB 上限`);
        item.payload = { name: item.name, mime: item.mime, bytes: new Uint8Array(bytes) };
      } catch (err) {
        item.error = { name: item.name, message: err?.message || '無法讀取圖片檔案' };
      } finally {
        this.preparing = false;
      }
    }
    if (!this.rendererReady || !this.inFlight || this.awaitingAck) return;
    this.awaitingAck = true;
    try {
      if (this.inFlight.error) this.sendError(this.inFlight.error, this.inFlight.requestId);
      else this.sendFile(this.inFlight.payload, this.inFlight.requestId);
    } catch {
      // Keep the item in-flight. A replacement renderer will announce ready
      // and receive the same item instead of losing it silently.
      this.awaitingAck = false;
      this.rendererReady = false;
    }
  }
}

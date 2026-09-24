// Windows on-demand BGRA capture over binary stdio. No dependencies, disk
// screenshots, periodic recording, or shell command interpolation.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
let child = null;
let pending = null;
let idleTimer = null;
let keepAlive = false;
const TIMEOUT_MS = 8000;
const MAX_BYTES = 268435456;

function idle() {
  clearTimeout(idleTimer);
  if (!keepAlive && child) idleTimer = setTimeout(shutdown, 30000).unref();
}
export function setKeepAlive(on) {
  keepAlive = !!on;
  if (!keepAlive && !pending) shutdown();
  else if (keepAlive) clearTimeout(idleTimer);
}
export function shutdown() {
  clearTimeout(idleTimer);
  const p = child;
  child = null;
  if (pending) {
    const task = pending; pending = null;
    clearTimeout(task.timer);
    task.reject(new Error('Native capture stopped'));
  }
  if (p) { p.stdin.destroy(); p.kill(); }
}
function fail(error, p) {
  if (child !== p) return;
  const task = pending;
  pending = null;
  if (task) { clearTimeout(task.timer); task.reject(error); }
  shutdown();
}
function start() {
  if (child) return child;
  if (process.platform !== 'win32') throw new Error('Native capture is Windows only');
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // PowerShell is external to Electron and cannot read virtual app.asar paths.
  // electron-builder unpacks this script alongside the archive.
  const script = fileURLToPath(new URL('./native-capture.ps1', import.meta.url))
    .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  const p = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child = p;
  let chunks = [], buffered = 0, header = null, headerSize = null;
  const consume = (count) => {
    const data = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const first = chunks[0], n = Math.min(first.length, count - offset);
      first.copy(data, offset, 0, n);
      offset += n; buffered -= n;
      if (n === first.length) chunks.shift(); else chunks[0] = first.subarray(n);
    }
    return data;
  };
  p.stdout.on('data', chunk => {
    if (child !== p) return;
    chunks.push(chunk); buffered += chunk.length;
    try {
      if (!pending || buffered > MAX_BYTES + 65540) throw new Error('Unexpected native capture data');
      if (headerSize === null) {
        if (buffered < 4) return;
        headerSize = consume(4).readUInt32LE();
        if (headerSize < 1 || headerSize > 65536) throw new Error('Invalid native header');
      }
      if (header === null) {
        if (buffered < headerSize) return;
        header = JSON.parse(consume(headerSize).toString('utf8'));
        if (!header.ok) throw new Error(header.error || 'Native capture failed');
        if (!Array.isArray(header.frames) || header.frames.length !== pending.rects.length) throw new Error('Display count changed');
        header.bytes = 0;
        header.frames.forEach((f, i) => {
          const r = pending.rects[i];
          if (f.width !== r.width || f.height !== r.height || f.length !== r.width * r.height * 4) throw new Error('Invalid native frame');
          header.bytes += f.length;
        });
        if (header.bytes > MAX_BYTES) throw new Error('Native frames too large');
      }
      if (buffered < header.bytes) return;
      const frames = header.frames.map(f => ({ width: f.width, height: f.height, data: consume(f.length) }));
      header = null; headerSize = null;
      const task = pending; pending = null;
      clearTimeout(task.timer); idle(); task.resolve(frames);
    } catch (e) { fail(e, p); }
  });
  let stderr = '';
  p.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
  p.on('error', e => fail(e, p));
  p.stdin.on('error', e => fail(e, p));
  p.on('exit', code => fail(new Error(`Native capture exited (${code}): ${stderr}`), p));
  return p;
}
export function captureRects(rects) {
  if (pending) return Promise.reject(new Error('Native capture busy'));
  if (!Array.isArray(rects) || !rects.length || rects.length > 16 || rects.some(r => !['x', 'y', 'width', 'height'].every(k => Number.isInteger(r[k])) || r.width < 1 || r.height < 1 || r.width > 16384 || r.height > 16384) || rects.reduce((n, r) => n + r.width * r.height * 4, 0) > MAX_BYTES) return Promise.reject(new Error('Invalid capture rectangles'));
  return new Promise((resolve, reject) => {
    let p;
    try { p = start(); } catch (e) { reject(e); return; }
    clearTimeout(idleTimer);
    pending = { resolve, reject, rects, timer: setTimeout(() => fail(new Error('Native capture timeout'), p), TIMEOUT_MS) };
    p.stdin.write(JSON.stringify({ rects }) + '\n');
  });
}
// Warm only a single fresh pixel, discard it; never retain a desktop frame.
export async function prewarm(rect) {
  await captureRects([{ x: rect.x, y: rect.y, width: 1, height: 1 }]);
}

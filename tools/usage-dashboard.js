// Live dashboard for the anonymous usage log.
//
//   npm run usage            (or: node tools/usage-dashboard.js [shareDir])
//
// Serves tools/usage-dashboard.html on http://localhost:5175 and re-reads the
// share on every /api/usage request, so a page reload always shows the latest
// log. Listens on 127.0.0.1 only. Not part of the shipped Electron app.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DEFAULT_SHARE, readEntries } from './usage-data.js';

const HERE = join(fileURLToPath(import.meta.url), '..');
const PORT = process.env.PORT ? Number(process.env.PORT) : 5175;
const shareDir = process.argv[2] || DEFAULT_SHARE;

createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const noStore = { 'Cache-Control': 'no-store' };
  try {
    if (path === '/') {
      const body = await readFile(join(HERE, 'usage-dashboard.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...noStore }).end(body);
    } else if (path === '/api/usage') {
      const { entries, bad, mtime } = readEntries(shareDir);
      const body = JSON.stringify({ entries, bad, logUpdated: mtime.toISOString(), readAt: new Date().toISOString() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...noStore }).end(body);
    } else {
      res.writeHead(404).end('Not found');
    }
  } catch (err) {
    // Share unreachable (VPN off, not on the domain…) — let the page say so.
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', ...noStore })
      .end(JSON.stringify({ error: String(err.message || err) }));
  }
}).listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`MechMark usage dashboard → ${url}  (Ctrl+C to stop)`);
  if (process.platform === 'win32' && !process.env.NO_OPEN) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});

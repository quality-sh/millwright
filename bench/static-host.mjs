import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const rootDir = path.resolve(process.env.STATIC_DIR || '/tmp/target-app/dist');
const port = Number(process.env.PORT || '3000');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const IMMUTABLE_EXTS = new Set([
  '.js', '.mjs', '.css', '.svg', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.wasm',
]);

const stats = {
  totalRequests: 0,
  assetRequests: 0,
  htmlRequests: 0,
};

const indexHtmlPath = path.join(rootDir, 'index.html');

function serveFile(req, res, filePath, isSpaFallback = false) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const isImmutable = !isSpaFallback && IMMUTABLE_EXTS.has(ext);
  const cacheControl = isImmutable
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  if (isImmutable) stats.assetRequests++;
  else stats.htmlRequests++;

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': st.size,
      'Cache-Control': cacheControl,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = process.env.BENCH_TLS_KEY ? https.createServer({
  key: fs.readFileSync(process.env.BENCH_TLS_KEY),
  cert: fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS),
}) : http.createServer();
server.on('request', (req, res) => {
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = decodeURIComponent(urlObj.pathname);

  if (pathname === '/__mw_health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('ok');
    return;
  }
  if (pathname === '/__mw_stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(stats));
    return;
  }

  stats.totalRequests++;
  const normalized = path.posix.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
  let target = path.join(rootDir, normalized);
  if (!target.startsWith(rootDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      target = path.join(target, 'index.html');
    }
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      serveFile(req, res, target, false);
      return;
    }
  } catch {}

  // Only navigations can fall back to the SPA shell. Returning HTML
  // for a missing script makes Chromium parse it as JavaScript.
  const dest = req.headers['sec-fetch-dest'];
  const document = dest ? ['document', 'iframe', 'frame'].includes(dest)
    : req.headers.accept?.includes('text/html');
  if (document && ['GET', 'HEAD'].includes(req.method)) {
    serveFile(req, res, indexHtmlPath, true);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  res.end('Not Found');
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.listen(port, '127.0.0.1', () => {
  console.log(`[mw-static-server] Serving ${rootDir} on ${process.env.BENCH_TLS_KEY ? 'https' : 'http'}://127.0.0.1:${server.address().port}`);
});

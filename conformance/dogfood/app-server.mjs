import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

// Real-world dogfood server started & stopped automatically by Playwright `webServer`.
const port = Number(process.env.DOGFOOD_PORT || 41793);
let bundleFetches = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const cookies = Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => {
        const i = s.indexOf('=');
        return i === -1 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)];
      }),
  );

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }

  if (url.pathname === '/assets/bundle.v1.js') {
    bundleFetches++;
    res.writeHead(200, {
      'content-type': 'application/javascript',
      'cache-control': 'public, max-age=31536000, immutable',
    });
    res.end('window.__DOGFOOD_BUNDLE = "v1";');
    return;
  }

  if (url.pathname === '/_stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ bundleFetches }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/login') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': 'df_session=alice-verified; HttpOnly; Path=/',
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/login') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><script src="/assets/bundle.v1.js"></script></head><body>
      <h1>Dogfood Login</h1>
      <button id="login-btn" onclick="fetch('/api/login',{method:'POST'}).then(()=>location.href='/dashboard')">Sign In</button>
    </body></html>`);
    return;
  }

  if (url.pathname === '/api/me') {
    if (cookies.df_session !== 'alice-verified') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ user: 'alice', nonce: Math.random() }));
    return;
  }

  if (url.pathname === '/dashboard') {
    if (cookies.df_session !== 'alice-verified') {
      res.writeHead(302, { location: '/login' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><script src="/assets/bundle.v1.js"></script></head><body>
      <h1>Dashboard</h1>
      <div id="user">alice</div>
      <div id="bundle"></div>
      <script>document.getElementById('bundle').textContent = window.__DOGFOOD_BUNDLE || 'missing';</script>
    </body></html>`);
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  if (process.env.DOGFOOD_TMP_DIR) {
    try {
      fs.mkdirSync(process.env.DOGFOOD_TMP_DIR, { recursive: true });
      fs.appendFileSync(path.join(process.env.DOGFOOD_TMP_DIR, 'webserver.marker'), `listening:${process.pid}:${port}\n`);
    } catch {}
  }
  console.log(`dogfood-server listening on http://127.0.0.1:${port}`);
});

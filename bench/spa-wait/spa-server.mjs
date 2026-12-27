import crypto from 'node:crypto';
import http from 'node:http';

// Realistic Enterprise SPA + Staging-Latency Benchmark Server:
// - ~900 KB immutable vendor/app JS bundles + ~150 KB immutable CSS (Cache-Control: immutable)
//   with realistic 40ms CDN/origin fetch delay
// - HttpOnly cookie authentication + tenant-isolated state
// - Realistic staging API latency: login (250ms), list (300ms), create (250ms) = ~800ms I/O wait per test

const sessions = new Map();

// Build realistic ~750 KB vendor bundle + ~150 KB app bundle + ~150 KB CSS once at server startup
const vendorPadding = Array.from({ length: 12000 }, (_, i) => `/* vendor_mod_${i}: 0123456789abcdef0123456789abcdef */`).join('\n');
const vendorJs = `window.__VENDOR_LOADED = true;\nwindow.__VENDOR_MODULES = 12000;\n${vendorPadding}\n`;

const cssPadding = Array.from({ length: 3000 }, (_, i) => `.bw-c-${i}{display:block;margin:0;padding:1px;color:#111;}`).join('\n');
const themeCss = `body{font-family:system-ui,sans-serif;margin:16px;}${cssPadding}\n`;

const appPadding = Array.from({ length: 2400 }, (_, i) => `/* app_chunk_${i}: 0123456789abcdef0123456789abcdef */`).join('\n');
const appJs = `${appPadding}
window.__APP_BOOT = function() {
  window.__APP_READY = true;
  const form = document.getElementById('login-form');
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('username').value;
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username }),
      });
      if (res.ok) location.href = '/app';
    });
    return;
  }
  const createForm = document.getElementById('create-project');
  if (createForm) {
    async function refresh() {
      const res = await fetch('/api/projects');
      const data = await res.json();
      const ul = document.getElementById('projects');
      ul.innerHTML = '';
      for (const p of data.projects) {
        const li = document.createElement('li');
        li.textContent = p.name;
        ul.append(li);
      }
      (window.readyTimes ??= []).push(Date.now());
      document.getElementById('project-count').textContent = data.projects.length + ' projects';
    }
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('project-name').value;
      await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      await refresh();
    });
    document.getElementById('logout').addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST' });
      location.href = '/login';
    });
    refresh();
  }
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', window.__APP_BOOT);
else window.__APP_BOOT();
`;

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0)
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const headLinks = `<link rel="stylesheet" href="/assets/theme.a1b2c3.css">
<script src="/assets/vendor.9f4a2b.js"></script>
<script src="/assets/app.7c1e3d.js" defer></script>`;

const loginHtml = `<!doctype html><html><head><meta charset=utf-8><title>SPA Login</title>${headLinks}</head><body>
<h1>Enterprise SPA</h1>
<form id="login-form">
  <label>Email <input id="username" required></label>
  <button type="submit">Continue</button>
</form></body></html>`;

function appHtml(user) {
  return `<!doctype html><html><head><meta charset=utf-8><title>Workspace</title>${headLinks}</head><body>
<header>
  <h1>Workspace</h1>
  <span data-testid="user">${user}</span>
  <button id="logout">Sign out</button>
</header>
<form id="create-project">
  <label>Project name <input id="project-name" required></label>
  <button type="submit">Add Project</button>
</form>
<div id="project-count" role="status">Loading...</div>
<ul id="projects"></ul>
</body></html>`;
}

let assetFetches = 0;

export function startSpaServer(port = 0) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const cookies = parseCookies(req);
    const session = cookies.spa_sid ? sessions.get(cookies.spa_sid) : null;

    if (req.method === 'GET' && url.pathname === '/assets/vendor.9f4a2b.js') {
      assetFetches++;
      await new Promise(r => setTimeout(r, 40));
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(vendorJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/assets/app.7c1e3d.js') {
      assetFetches++;
      await new Promise(r => setTimeout(r, 30));
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(appJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/assets/theme.a1b2c3.css') {
      assetFetches++;
      await new Promise(r => setTimeout(r, 20));
      res.writeHead(200, {
        'content-type': 'text/css',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(themeCss);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ assetFetches }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(loginHtml);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readJson(req);
      await new Promise(r => setTimeout(r, 250));
      const sid = crypto.randomBytes(16).toString('hex');
      sessions.set(sid, { user: body.username, projects: [{ name: 'Default Project' }] });
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': `spa_sid=${sid}; HttpOnly; Path=/`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      if (cookies.spa_sid)
        sessions.delete(cookies.spa_sid);
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'spa_sid=; Max-Age=0; HttpOnly; Path=/',
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (!session) {
      if (url.pathname.startsWith('/api/')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      } else {
        res.writeHead(302, { location: '/login' });
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/app') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(appHtml(session.user));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/projects') {
      await new Promise(r => setTimeout(r, 300));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: session.projects }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/projects') {
      const body = await readJson(req);
      await new Promise(r => setTimeout(r, 250));
      session.projects.push({ name: String(body.name || 'Untitled') });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
    server.on('error', reject);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { baseUrl } = await startSpaServer(Number(process.env.SPA_PORT || 0));
  console.log(baseUrl);
}

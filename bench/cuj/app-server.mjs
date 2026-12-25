import crypto from 'node:crypto';
import http from 'node:http';

// Self-contained multi-route SaaS Analytics Dashboard server for realistic CUJ E2E benchmarking.
// Features real HttpOnly cookie auth, async filtered API endpoints, tenant-scoped CRUD, detail views, and logout.

const sessions = new Map(); // sid -> { user, panels: [...] }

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

function makeInitialPanels(user) {
  return Array.from({ length: 120 }, (_, i) => ({
    id: `p-${i}`,
    title: `Service-${i % 12} Latency Panel ${i}`,
    owner: user,
    threshold: 100 + (i % 50) * 10,
    status: i % 5 === 0 ? 'alerting' : 'ok',
  }));
}

const loginHtml = `<!doctype html><html><head><meta charset=utf-8><title>Sign in</title></head><body>
<h1>Bloodwright Analytics Sign In</h1>
<form id="login-form">
  <label>Username <input id="username" name="username" required></label>
  <label>Password <input id="password" name="password" type="password" required></label>
  <button type="submit">Sign in</button>
</form>
<div id="err" role="alert"></div>
<script>
document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('username').value;
  const password = document.getElementById('password').value;
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (res.ok) location.href = '/dashboard';
  else document.getElementById('err').textContent = 'Invalid credentials';
});
</script></body></html>`;

function dashboardHtml(user) {
  return `<!doctype html><html><head><meta charset=utf-8><title>Dashboard</title></head><body>
<header>
  <h1>Analytics Dashboard</h1>
  <span data-testid="user-badge">${user}</span>
  <button id="new-alert-btn">New Alert</button>
  <button id="logout-btn">Sign out</button>
</header>
<section>
  <label>Filter panels <input id="filter" type="search" placeholder="Search panels"></label>
  <div id="count" role="status">Loading...</div>
  <ul id="panels"></ul>
</section>
<dialog id="alert-modal">
  <form id="create-form">
    <h2>Create Alert Panel</h2>
    <label>Panel title <input id="panel-title" required></label>
    <label>Threshold ms <input id="panel-threshold" type="number" required></label>
    <button type="submit">Create Panel</button>
  </form>
</dialog>
<script>
let loadSeq = 0;
async function loadPanels(q = '') {
  const seq = ++loadSeq;
  const res = await fetch('/api/panels?q=' + encodeURIComponent(q));
  const data = await res.json();
  if (seq !== loadSeq) return;
  const ul = document.getElementById('panels');
  ul.innerHTML = '';
  for (const p of data.panels) {
    const li = document.createElement('li');
    li.dataset.panelId = p.id;
    const a = document.createElement('a');
    a.href = '/panels/' + encodeURIComponent(p.id);
    a.textContent = p.title + ' (' + p.threshold + 'ms)';
    li.append(a);
    ul.append(li);
  }
  document.getElementById('count').textContent = data.panels.length + ' panels';
}
document.getElementById('filter').addEventListener('input', (e) => loadPanels(e.target.value));
document.getElementById('new-alert-btn').addEventListener('click', () => document.getElementById('alert-modal').showModal());
document.getElementById('create-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('panel-title').value;
  const threshold = Number(document.getElementById('panel-threshold').value);
  await fetch('/api/panels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, threshold }),
  });
  document.getElementById('alert-modal').close();
  await loadPanels(document.getElementById('filter').value);
});
document.getElementById('logout-btn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.href = '/login';
});
loadPanels('');
</script></body></html>`;
}

function panelDetailHtml(panel) {
  const bars = Array.from({ length: 40 }, (_, i) => `<rect x="${i * 10}" y="${20 + (i * 7) % 60}" width="8" height="40" fill="#2563eb"/>`).join('');
  return `<!doctype html><html><head><meta charset=utf-8><title>${panel.title}</title></head><body>
<a href="/dashboard">Back to Dashboard</a>
<h1>${panel.title}</h1>
<div data-testid="threshold">Threshold: ${panel.threshold}ms</div>
<div data-testid="owner">Owner: ${panel.owner}</div>
<svg width="400" height="100" role="img" aria-label="Latency chart">${bars}</svg>
<button id="pin-btn">Pin Panel</button>
<div id="pin-status"></div>
<script>
document.getElementById('pin-btn').addEventListener('click', () => {
  localStorage.setItem('pinned-panel', ${JSON.stringify(panel.id)});
  document.getElementById('pin-status').textContent = 'Pinned ' + ${JSON.stringify(panel.id)};
});
</script></body></html>`;
}

export function startCujServer(port = 0) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const cookies = parseCookies(req);
    const session = cookies.bw_sid ? sessions.get(cookies.bw_sid) : null;

    if (req.method === 'GET' && url.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(loginHtml);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readJson(req);
      if (!body.username || body.password !== 'secret-pass') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const sid = crypto.randomBytes(16).toString('hex');
      sessions.set(sid, { user: body.username, panels: makeInitialPanels(body.username) });
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': `bw_sid=${sid}; HttpOnly; Path=/`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      if (cookies.bw_sid)
        sessions.delete(cookies.bw_sid);
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'bw_sid=; Max-Age=0; HttpOnly; Path=/',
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

    if (req.method === 'GET' && url.pathname === '/dashboard') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(dashboardHtml(session.user));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/panels') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      // Realistic API backend latency (60ms)
      await new Promise(r => setTimeout(r, 60));
      const panels = q
        ? session.panels.filter(p => p.title.toLowerCase().includes(q))
        : session.panels;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ panels }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/panels') {
      const body = await readJson(req);
      await new Promise(r => setTimeout(r, 40));
      const panel = {
        id: `custom-${crypto.randomBytes(4).toString('hex')}`,
        title: String(body.title || 'Untitled'),
        owner: session.user,
        threshold: Number(body.threshold || 250),
        status: 'ok',
      };
      session.panels.unshift(panel);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ panel }));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/panels/')) {
      const id = decodeURIComponent(url.pathname.slice('/panels/'.length));
      const panel = session.panels.find(p => p.id === id);
      if (!panel) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(panelDetailHtml(panel));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
    server.on('error', reject);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.CUJ_PORT || 0);
  const { baseUrl } = await startCujServer(port);
  console.log(baseUrl);
}

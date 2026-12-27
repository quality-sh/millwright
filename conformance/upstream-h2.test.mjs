import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import tls from 'node:tls';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { SharedAssetProxy } from '../packages/millwright/src/assetCache.js';

process.env.MILLWRIGHT_UPSTREAM_H2 = '1';
const dir = fs.mkdtempSync(`${os.tmpdir()}/mw-h2-`);
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
  '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
  '-keyout', dir + '/key', '-out', dir + '/cert']);
const key = fs.readFileSync(dir + '/key');
const cert = fs.readFileSync(dir + '/cert', 'utf8');
fs.rmSync(dir, { recursive: true });
tls.setDefaultCACertificates([cert]);

async function fixture(t, h2 = true) {
  const proxy = new SharedAssetProxy();
  const stats = { connections: 0, requests: 0, sessions: new Set(), versions: [] };
  const origin = h2 ? http2.createSecureServer({ key, cert, allowHTTP1: true, settings: { maxConcurrentStreams: 2 } })
    : https.createServer({ key, cert });
  origin.on('secureConnection', () => stats.connections++);
  origin.on('session', s => {
    stats.sessions.add(s);
    s.on('close', () => stats.sessions.delete(s));
  });
  origin.on('request', (req, res) => {
    stats.requests++;
    stats.versions.push(req.httpVersion);
    res.setHeader('cache-control', 'public, immutable, max-age=600');
    if (req.url === '/partial') {
      res.write('truncated');
      setTimeout(() => res.stream.close(http2.constants.NGHTTP2_CANCEL), 5);
      return;
    }
    if (req.url === '/complete') return res.end('complete');
    if (req.url === '/reset') {
      if (req.stream) req.stream.close(http2.constants.NGHTTP2_CANCEL);
      else req.socket.destroy();
      return;
    }
    res.setHeader('set-cookie', ['a=1; HttpOnly', 'b=2; Secure']);
    setTimeout(() => res.end(req.headers.cookie), 10);
  });
  await once(origin.listen(0, '127.0.0.1'), 'listening');
  const port = origin.address().port;
  const front = http.createServer((req, res) => {
    const url = new URL(req.url, `https://127.0.0.1:${port}`);
    proxy._streamForward(url, url.href, url.hostname, port, req, res, req.method === 'GET', null, null);
  });
  await once(front.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    await proxy.close();
    for (const session of stats.sessions) session.destroy();
    front.close();
    origin.close();
  });
  const send = (method = 'GET', path = '/') => new Promise((resolve, reject) => {
    http.request({ hostname: '127.0.0.1', port: front.address().port, method, path,
      headers: { cookie: 'x=1; y=2', connection: 'keep-alive' }, timeout: 3000 }, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ body, cookies: res.headers['set-cookie'] }));
    }).on('timeout', function() { this.destroy(new Error('timeout')); }).on('error', reject).end();
  });
  return { proxy, stats, send };
}

test('ALPN multiplexes within peer limits, preserves cookies and closes sessions', async t => {
  const { proxy, stats, send } = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 6 }, () => send()));
  assert.deepEqual(stats.versions, Array(6).fill('2.0'));
  assert.equal(stats.connections, 1);
  assert.equal(proxy.stats().entries, 0);
  for (const r of responses)
    assert.deepEqual(r, { body: 'x=1; y=2', cookies: ['a=1; HttpOnly', 'b=2; Secure'] });
  const closed = once([...stats.sessions][0], 'close');
  await proxy.close();
  await closed;
});

// @provenance verifies: rule_mw_proxy_rfc9111_cacheability
test('only complete immutable H2 bodies enter the cache', async t => {
  const { proxy, send } = await fixture(t);
  await assert.rejects(send('GET', '/partial'), { code: 'ECONNRESET' });
  assert.equal(proxy.stats().entries, 0);
  assert.equal((await send('GET', '/complete')).body, 'complete');
  assert.equal(proxy.stats().entries, 1);
});

test('HTTP/1.1-only ALPN falls back before sending a mutation', async t => {
  const { stats, send } = await fixture(t, false);
  await send('POST');
  assert.deepEqual(stats.versions, ['1.1']);
});

test('a request after GOAWAY uses a fresh session', async t => {
  const { stats, send } = await fixture(t);
  await send();
  const [session] = stats.sessions;
  const closed = once(session, 'close');
  session.close();
  await closed;
  await send();
  assert.equal(stats.connections, 2);
  assert.deepEqual(stats.versions, ['2.0', '2.0']);
});

test('stream resets never replay mutations', async t => {
  const { stats, send } = await fixture(t);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    await assert.rejects(send(method, '/reset'), { code: 'ECONNRESET' });
  assert.deepEqual(stats.versions, Array(4).fill('2.0'));
});

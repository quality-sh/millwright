import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { relay, verifyBuild } from './lexical-relay.mjs';

test('Chromium checks the relayed build and identifies changed or substituted scripts', async t => {
  const build = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-relay-'));
  t.after(() => fs.rm(build, { recursive: true, force: true }));
  const index = '<script src="/editor.js?v=1"></script>';
  const script = 'window.version = 1';
  await fs.writeFile(path.join(build, 'index.html'), index);
  await fs.writeFile(path.join(build, 'editor.js'), script);
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return new URL(`http://127.0.0.1:${server.address().port}/`);
  }
  let body = script;
  const host = await listen(http.createServer((req, res) => {
    const js = req.url === '/editor.js?v=1';
    res.setHeader('Content-Type', js ? 'application/javascript' : 'text/html');
    res.end(js ? body : index);
  }));
  const local = await listen(relay(host));
  assert.equal(await verifyBuild(local, build), 2);
  body = 'window.version = 2';
  await assert.rejects(verifyBuild(local, build), /editor\.js.*byte 17/);
  body = index;
  await assert.rejects(verifyBuild(local, build), /editor\.js.*byte 0[\s\S]*Unexpected token/);
});

test('preflight distinguishes a missing build asset from a 404 for an absent optional script', async t => {
  const build = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-absent-'));
  t.after(() => fs.rm(build, { recursive: true, force: true }));
  const index = '<script src="/extra.js"></script>';
  await fs.writeFile(path.join(build, 'index.html'), index);
  const host = http.createServer((req, res) => {
    if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(index);
    else res.writeHead(404).end();
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => host.close());
  const local = new URL(`http://127.0.0.1:${host.address().port}/`);
  assert.equal(await verifyBuild(local, build), 1);
  await fs.writeFile(path.join(build, 'extra.js'), 'window.x = 1');
  await assert.rejects(verifyBuild(local, build), /extra\.js HTTP 404/);
});

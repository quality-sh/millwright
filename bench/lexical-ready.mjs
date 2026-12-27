// Observe process output or Actions job metadata only. Never retry an
// HTTP health check, artifact download, build or test.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { findTunnel } from './quick-tunnel.mjs';
const mode = process.argv[2];
const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
const run = `repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
const artifact = `lexical-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`;
const api = path => JSON.parse(execFileSync('gh', ['api', run + path], {encoding: 'utf8'}));
const deadline = { server: 30, tunnel: 60, build: 1200, done: 2880 }[mode];
if (!deadline) throw Error('Invalid readiness mode');
setTimeout(() => { throw Error(`Timed out waiting for ${mode}`); }, deadline * 1000).unref();

if (mode === 'server' || mode === 'tunnel') {
  const file = mode === 'server' ? '/tmp/app-server.log' : '/tmp/tunnel.log';
  const watcher = fs.watch(file, check);
  function check() {
    const text = fs.readFileSync(file, 'utf8');
    if (mode === 'server') {
      if (!text.includes('[mw-static-server] Serving')) return;
    } else {
      const url = findTunnel(text);
      if (!url || !text.includes('Registered tunnel connection')) return;
      fs.writeFileSync('/tmp/tunnel-handoff/url.txt', url + '\n');
    }
    watcher.close();
  }
  check();
} else {
  // Neither runner can depend on the other's job completion. Observe the
  // upload step and benchmark job state while both runners are live.
  const timer = setInterval(observe, 10000);
  function observe() {
    const jobs = api(`/attempts/${GITHUB_RUN_ATTEMPT}/jobs`).jobs;
    if (mode === 'build') {
      const host = jobs.find(j => j.name.startsWith('App Host'));
      if (host?.status === 'completed') throw Error('Host stopped before handoff');
      if (!host?.steps.some(s => s.name === 'Upload Lexical build' && s.conclusion === 'success')) return;
      execFileSync('gh', ['run','download',GITHUB_RUN_ID,'-n',artifact,'-D','/tmp/tunnel-handoff'], {stdio:'inherit'});
    } else {
      for (const service of ['app-server','tunnel']) process.kill(Number(fs.readFileSync(`/tmp/${service}.pid`)), 0);
      if (!jobs.some(j => j.name.startsWith('Bench Runner') && j.status === 'completed')) return;
    }
    clearInterval(timer);
  }
  observe();
}

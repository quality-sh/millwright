const { request } = require('@playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');
const { appendFileSync, rmSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { TARGET_URL, ARM, W, ADMIN_PASSWORD } = process.env;
async function main() {
  assert.equal(require('@playwright/test/package.json').version, '1.62.1');
  assert.equal(TARGET_URL, 'https://mw-bench.quality.sh');
  assert.ok(process.env.CF_BENCH_AUTH);
  const api = await request.newContext({
    baseURL: TARGET_URL,
    extraHTTPHeaders: { 'x-mw-bench-auth': process.env.CF_BENCH_AUTH },
    maxRedirects: 0,
  });
  try {
    const health = await api.get('/api/health', { timeout: 15000 });
    assert.equal(health.status(), 200);
    const data = await health.json();
    assert.equal(data.database, 'ok');
    assert.equal(data.version, '11.4.0');
    const response = await api.post('/login', { data: { user: 'admin', password: ADMIN_PASSWORD } });
    assert.equal(response.status(), 200);
    await api.storageState({ path: 'auth.json' });
  } finally {
    await api.dispose();
  }
  const env = { ...process.env };
  delete env.ADMIN_PASSWORD;
  const args = invocation(env);
  args.push('datasourceConfigPage.spec.ts', `--workers=${W}`, '--retries=0', `--reporter=${join(__dirname, 'reporter.cjs')}`);
  if (env.MW_SUITE === 'single') {
    args.push('--grep', '^.*invalid credentials should return an error$', '--repeat-each=128', '--timeout=30000');
  } else if (env.MW_SUITE === 'joint') {
    args.push('--repeat-each=43', '--timeout=90000');
  } else if (env.MW_SUITE !== 'full') {
    args.push('--grep', '^.*invalid credentials should return an error$', `--repeat-each=${W}`);
  }
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const lines = require('node:readline').createInterface({ input: child.stderr });
  lines.on('line', line => {
    if (env.MW_DIAGNOSE === '1') recordLifecycle(line);
    if (ARM === 'P' && line.startsWith('[millwright-asset-cache] ')) {
      const { hits, bytesSaved } = JSON.parse(line.slice(line.indexOf('{')));
      writeFileSync(env.MW_RESULT + '.stats', JSON.stringify({ hit: hits, bytes_saved: bytesSaved }));
    }
  });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}
function recordLifecycle(line) {
  const event = line.match(/<launched> pid=\d+|<process did exit: exitCode=(?:null|\d+), signal=(?:null|SIG[A-Z]+)>|<kill>|<gracefully close start>|Received signal \d+|FATAL:|CBOR unavailable|broken pipe|Broken pipe|panicked at/);
  if (event) appendFileSync(process.env.MW_RESULT + '.lifecycle', JSON.stringify({at:Date.now(), event:event[0]}) + '\n');
}
function diagnosticRunner(env) {
  env.DEBUG = 'pw:browser';
  if (!['S', 'M'].includes(ARM)) return join(__dirname, '../../millwright/bin/millwright.mjs');
  const root = join(env.RUNNER_TEMP, 'previous');
  env.MW_BIN = join(root, 'target/release');
  env.MILLWRIGHT_SCHED = join(env.MW_BIN, 'millwright-sched');
  env.MW_SHADOW = '1';
  return join(root, 'packages/millwright/bin/millwright.mjs');
}
function packedInvocation(env) {
  const diagnostic = env.MW_DIAGNOSE === '1';
  const allowed = diagnostic ? ['S', 'N', 'M', 'D', 'J'] : ['B', 'C', 'D', 'J'];
  assert.ok(allowed.includes(ARM));
  Object.assign(env, { MW_SUT_ORIGIN: TARGET_URL, MW_ROOTS: '1', MW_RENDERER_LIMIT: '8', MW_REQUIRE_CBOR: '1' });
  const runner = diagnostic ? diagnosticRunner(env) : join(__dirname, '../../millwright/bin/millwright.mjs');
  const args = [runner, 'test'];
  if (ARM !== 'B') { args.push('--pack-renderers'); }
  if (['D', 'S', 'N', 'M'].includes(ARM)) { args.push('--adaptive'); }
  return args;
}
function invocation(env) {
  if (ARM === 'A') { return ['node_modules/@playwright/test/cli.js', 'test']; }
  if (ARM === 'P') {
    env.MILLWRIGHT_CACHE_STATS = '1';
    return [join(env.RUNNER_TEMP, 'patched-baseline/packages/millwright/bin/millwright.mjs'),
      'test', '--worker-isolation=virtual', '--browser-roots=1', '--lazy-paint', '--asset-cache'];
  }
  return packedInvocation(env);
}
main()
  .catch(() => {
    console.error('Benchmark setup failed');
    process.exitCode = 1;
  })
  .finally(() => rmSync('auth.json', { force: true }));

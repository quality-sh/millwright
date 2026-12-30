const { request } = require('@playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');
const { rmSync, writeFileSync } = require('node:fs');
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
  if (env.MW_SUITE === 'joint') {
    args.push('--repeat-each=43', '--timeout=90000');
  } else if (env.MW_SUITE !== 'full') {
    args.push('--grep', '^.*invalid credentials should return an error$', `--repeat-each=${W}`);
  }
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const lines = require('node:readline').createInterface({ input: child.stderr });
  lines.on('line', line => {
    if (ARM === 'P' && line.startsWith('[millwright-asset-cache] ')) {
      const { hits, bytesSaved } = JSON.parse(line.slice(line.indexOf('{')));
      writeFileSync(env.MW_RESULT + '.stats', JSON.stringify({ hit: hits, bytes_saved: bytesSaved }));
    }
  });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}
function invocation(env) {
  if (ARM === 'A') { return ['node_modules/@playwright/test/cli.js', 'test']; }
  if (ARM === 'P') {
    env.MILLWRIGHT_CACHE_STATS = '1';
    return [join(env.RUNNER_TEMP, 'patched-baseline/packages/millwright/bin/millwright.mjs'),
      'test', '--worker-isolation=virtual', '--browser-roots=1', '--lazy-paint', '--asset-cache'];
  }
  assert.ok(['B', 'C'].includes(ARM) || (env.MW_SUITE === 'joint' && ['D', 'J'].includes(ARM)));
  Object.assign(env, { MW_SUT_ORIGIN: TARGET_URL, MW_ROOTS: '1', MW_RENDERER_LIMIT: '8', MW_REQUIRE_CBOR: '1' });
  const args = [join(__dirname, '../../millwright/bin/millwright.mjs'), 'test'];
  if (ARM !== 'B') { args.push('--pack-renderers'); }
  if (ARM === 'D') { args.push('--adaptive'); }
  return args;
}
main()
  .catch(() => {
    console.error('Benchmark setup failed');
    process.exitCode = 1;
  })
  .finally(() => rmSync('auth.json', { force: true }));

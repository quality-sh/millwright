const { request } = require('@playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');
const { rmSync } = require('node:fs');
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
  args.push('--repeat-each=43', '--timeout=90000');
  const child = spawn(process.execPath, args, { env, stdio: 'ignore' });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}
function invocation(env) {
  assert.ok(env.MW_SUITE === 'joint' && ['D', 'J', 'F', 'H'].includes(ARM));
  Object.assign(env, { MW_SUT_ORIGIN: TARGET_URL, MW_ROOTS: '1', MW_RENDERER_LIMIT: '8', MW_REQUIRE_CBOR: '1' });
  const args = [join(__dirname, '../../millwright/bin/millwright.mjs'), 'test'];
  args.push('--pack-renderers');
  if (ARM === 'D') { args.push('--adaptive'); }
  return args;
}
main()
  .catch(() => {
    console.error('Benchmark setup failed');
    process.exitCode = 1;
  })
  .finally(() => rmSync('auth.json', { force: true }));

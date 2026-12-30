const { request } = require('@playwright/test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { join } = require('node:path');
const { rmSync } = require('node:fs');
const assert = require('node:assert/strict');
const { TARGET_URL, MW_BIN, ARM, W, ADMIN_PASSWORD } = process.env;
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
  const args =
    ARM === 'A'
      ? ['node_modules/@playwright/test/cli.js', 'test']
      : [join(__dirname, '../src/runner.ts'), '--roots=1'];
  if (ARM !== 'A') {
    Object.assign(env, {
      MW_ASSET_PROXY: join(MW_BIN, 'mw-asset-proxy'),
      MW_SUT_ORIGIN: TARGET_URL,
      MW_CDP_SHIM: join(MW_BIN, 'mw-cdp-shim'),
      MW_REQUIRE_CBOR: '1',
    });
  }
  if (ARM === 'C') {
    args.push('--pack-renderers', '--renderer-limit=8');
  }
  args.push(
    'datasourceConfigPage.spec.ts',
    '--grep',
    'invalid credentials should return an error',
    `--workers=${W}`,
    `--repeat-each=${W}`,
    '--retries=0',
    `--reporter=${join(__dirname, 'reporter.cjs')}`,
  );
  const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => rmSync('auth.json', { force: true }));

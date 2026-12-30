import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { availableParallelism, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const help = `millwright [test] [Playwright arguments]
  --pack-renderers --strict-isolation --worker-isolation=process
  --adaptive --coordinator URL --no-lazy-paint --no-asset-cache
millwright coord [options]
millwright daemon [options]`;

async function execute(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, stdio: 'inherit' });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    if (typeof code === 'number') { return code; }
    return signal === 'SIGINT' ? 130 : 143;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function options(args: string[], env: NodeJS.ProcessEnv) {
  const pass: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^--(roots|renderer-limit|fast-headless)(=|$)/.test(arg)) { throw Error(`Unsupported option ${arg}`); }
    if (arg === '--no-lazy-paint') { env.MW_NO_LAZY_PAINT = '1'; }
    else if (arg === '--no-asset-cache') { env.MW_NO_ASSET_CACHE = '1'; }
    else if (arg === '--coordinator' || arg.startsWith('--coordinator=')) {
      const url = new URL(arg === '--coordinator' ? args[++i] : arg.slice(14));
      if (!['http:', 'https:'].includes(url.protocol)) { throw Error('Expected an HTTP coordinator'); }
      env.MILLWRIGHT_COORDINATOR_URL = url.origin;
    } else { pass.push(arg); }
  }
  return pass;
}

function native(env: NodeJS.ProcessEnv, bin: string, packed: boolean) {
  env.MW_CDP_SHIM ??= join(bin, 'mw-cdp-shim');
  env.MW_REQUIRE_CBOR ??= '1';
  const cache = env.XDG_CACHE_HOME || join(homedir(), '.cache');
  env.PLAYWRIGHT_BROWSERS_PATH ??= join(cache, 'ms-playwright');
  if (packed || !env.MW_NO_ASSET_CACHE) {
    env.MW_PROXY_BINARY = env.MW_ASSET_PROXY ?? join(bin, 'mw-asset-proxy');
  } else { delete env.MW_ASSET_PROXY; }
  const cpus = availableParallelism();
  return [`--roots=${env.MW_ROOTS ?? Math.min(64, Math.ceil(cpus / 4))}`,
    `--renderer-limit=${env.MW_RENDERER_LIMIT ?? Math.min(64, cpus * 2)}`];
}

function binaryDir(env: NodeJS.ProcessEnv) {
  if (env.MW_BIN) { return resolve(env.MW_BIN); }
  const standard = join(root, 'target/release');
  if (existsSync(standard)) { return standard; }
  const metadata = spawnSync('cargo', ['metadata', '--format-version=1', '--no-deps'], { cwd: root, encoding: 'utf8' });
  if (metadata.status !== 0) { return standard; }
  return join(JSON.parse(metadata.stdout).target_directory, 'release');
}

export async function main(argv: string[]) {
  const env = { ...process.env };
  if (argv.includes('--help')) { console.log(help); return 0; }
  const bin = binaryDir(env);
  const sched = env.MILLWRIGHT_SCHED ?? join(bin, 'millwright-sched');
  if (argv[0] === 'coord') { return execute(sched, ['serve', ...argv.slice(1)], env); }
  if (argv[0] === 'daemon') { return execute(join(bin, 'mw-daemon'), argv.slice(1), env); }
  const args = argv[0] === 'test' ? argv.slice(1) : argv;
  if (args.includes('--worker-isolation=process')) {
    const cli = createRequire(resolve('package.json')).resolve('@playwright/test/cli');
    return execute(process.execPath, [cli, 'test', ...args.filter(a => a !== '--worker-isolation=process')], env);
  }
  env.MILLWRIGHT_SCHED = sched;
  const pass = options(args, env);
  const tuning = native(env, bin, pass.includes('--pack-renderers'));
  return execute(process.execPath, [join(root, 'packages/millwright-runner/src/runner.ts'), ...pass, ...tuning], env);
}

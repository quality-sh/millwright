import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { availableParallelism, constants } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const help = `millwright [test] [Playwright arguments]
  --pack-renderers --strict-isolation --worker-isolation=process
  --fast-headless --adaptive --coordinator URL --no-lazy-paint --asset-cache --no-asset-cache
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
    return signalCode(signal);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function signalCode(signal: NodeJS.Signals) {
  return 128 + constants.signals[signal];
}
const require = createRequire(import.meta.url);
const runner = fileURLToPath(new URL('./runner/runner.js', import.meta.url));
const switches = new Set(['--pack-renderers', '--strict-isolation', '--adaptive', '--fast-headless']);
function coordinator(value?: string) {
  if (!value || !URL.canParse(value)) throw Error('--coordinator requires an HTTP URL');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('--coordinator requires an HTTP URL');
  return url.origin + url.pathname;
}
function options(args: string[], env: NodeJS.ProcessEnv) {
  const pass: string[] = [];
  let stock = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^--(roots|renderer-limit)(=|$)/.test(arg)) throw Error(`Unsupported option ${arg}`);
    if (arg === '--no-lazy-paint') env.MW_NO_LAZY_PAINT = '1';
    else if (arg === '--asset-cache') env.MW_ASSET_CACHE = '1';
    else if (arg === '--no-asset-cache') env.MW_NO_ASSET_CACHE = '1';
    else if (/^--coordinator(=|$)/.test(arg)) env.MILLWRIGHT_COORDINATOR_URL = coordinator(arg === '--coordinator' ? args[++i] : arg.slice(14));
    else if (/^--worker-isolation(=|$)/.test(arg)) {
      const mode = arg.split('=')[1] ?? args[++i];
      if (mode !== 'process') throw Error('--worker-isolation requires process');
      stock = true;
    } else pass.push(arg);
  }
  return { pass, stock };
}
function directories(env: NodeJS.ProcessEnv) {
  const dirs = env.MW_BIN ? [resolve(env.MW_BIN)] : [];
  try {
    const pkg = require.resolve(`@millwright/sched-${process.platform}-${process.arch}/package.json`);
    dirs.push(join(dirname(pkg), 'bin'));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'MODULE_NOT_FOUND')) throw error;
  }
  dirs.push(...(env.PATH ?? '').split(delimiter).filter(Boolean));
  if (existsSync(join(root, 'crates/millwright-scheduler/Cargo.toml'))) {
    dirs.push(join(root, 'target/release'));
    if (!existsSync(join(root, `target/release/millwright-sched${process.platform === 'win32' ? '.exe' : ''}`))) {
      const meta = spawnSync('cargo', ['metadata', '--format-version=1', '--no-deps'], { cwd: root, encoding: 'utf8' });
      if (meta.status === 0) dirs.push(join(JSON.parse(meta.stdout).target_directory, 'release'));
    }
  }
  return dirs;
}
function binaries(env: NodeJS.ProcessEnv) {
  const dirs = directories(env);
  return (name: string, override?: string) => {
    const file = process.platform === 'win32' ? name + '.exe' : name;
    const candidates = dirs.map(dir => resolve(dir, file));
    if (override) candidates.unshift(resolve(override));
    const path = candidates.find(p => existsSync(p));
    if (!path) console.warn(`millwright: ${name} unavailable`);
    return path;
  };
}
// @provenance rule: rule_mw_proxy_opt_in
function configureProxy(env: NodeJS.ProcessEnv, find: ReturnType<typeof binaries>, packed: boolean) {
  const override = env.MW_PROXY_BINARY ?? env.MW_ASSET_PROXY;
  delete env.MW_ASSET_PROXY;
  delete env.MW_PROXY_BINARY;
  if (process.platform === 'win32') return;
  if (packed) {
    const binary = find('mw-asset-proxy', env.MW_PACKED_PROXY ?? override);
    if (binary) env.MW_PACKED_PROXY = binary;
    else delete env.MW_PACKED_PROXY;
  } else if (!env.MW_NO_ASSET_CACHE && (env.MW_ASSET_CACHE === '1' || override || env.MW_SUT_ORIGIN)) {
    const proxy = find('mw-asset-proxy', override);
    if (proxy) env.MW_PROXY_BINARY = proxy;
  }
}
// @provenance rule: rule_mw_cpu_roots
function native(env: NodeJS.ProcessEnv, args: string[]) {
  const find = binaries(env);
  const sched = find('millwright-sched', env.MILLWRIGHT_SCHED);
  if (sched) env.MILLWRIGHT_SCHED = sched;
  else delete env.MILLWRIGHT_SCHED;
  const shim = process.platform === 'linux' && !args.includes('--headed') && find('mw-cdp-shim', env.MW_CDP_SHIM);
  if (shim) env.MW_CDP_SHIM = shim;
  else delete env.MW_CDP_SHIM;
  configureProxy(env, find, args.includes('--pack-renderers') || env.MW_PACK_RENDERERS === '1');
  const cpus = availableParallelism();
  return [`--roots=${env.MW_ROOTS ?? Math.min(64, Math.ceil(cpus / 4))}`,
    `--renderer-limit=${env.MW_RENDERER_LIMIT ?? Math.min(64, cpus * 2)}`];
}
function stockCommand(pass: string[], stock: boolean) {
  if (['merge-reports', 'show-report'].includes(pass[0])) return [];
  if (stock || pass.some(arg => ['--ui', '--debug', '--watch', '--pause', '--help', '-h'].includes(arg))) return ['test'];
}
async function launch(argv: string[], env: NodeJS.ProcessEnv) {
  const [command, ...rest] = argv;
  if (command === 'coord' || command === 'daemon') {
    const find = binaries(env);
    const bin = command === 'coord' ? find('millwright-sched', env.MILLWRIGHT_SCHED) : find('mw-daemon');
    if (!bin) return 1;
    return execute(bin, command === 'coord' ? ['serve', ...rest] : rest, env);
  }
  const args = command === 'test' ? rest : [...argv];
  const separator = args.indexOf('--');
  const tail = separator < 0 ? [] : args.splice(separator);
  const { pass, stock } = options(args, env);
  const prefix = stockCommand(pass, stock);
  if (prefix) {
    const cli = require.resolve('@playwright/test/cli', { paths: [process.cwd(), import.meta.dirname] });
    return execute(process.execPath, [cli, ...prefix, ...pass.filter(a => !switches.has(a)), ...tail], env);
  }
  const tuning = native(env, pass);
  if (!env.MILLWRIGHT_SCHED && pass.includes('--adaptive')) throw Error('Adaptive mode requires millwright-sched');
  return execute(process.execPath, [runner, ...pass, ...tuning, ...tail], env);
}
export async function main(argv: string[]) {
  try {
    if (['--help', '-h'].includes(argv[0])) { console.log(help); return 0; }
    if (argv[0] === '--version') { console.log(require('../package.json').version); return 0; }
    return await launch(argv, { ...process.env });
  } catch (error) {
    console.error(`millwright: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
}

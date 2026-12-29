import type {
  CliOverrides,
  CoordinatorConfig,
  FileConfig,
  Flag,
  NormalizedConfig,
  OriginPolicy,
  PackConfig,
  Pattern,
  RuntimeOptions,
  SerializedPattern,
} from './types/contracts.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { VALID_PROFILES, resolveProfileDefaults } from './profiles.js';

export type { PackConfig, Pattern } from './types/contracts.js';

const DEFAULT_CONFIG_FILENAMES = [
  'millwright.config.mjs',
  'millwright.config.js',
  'millwright.config.cjs',
  'millwright.config.json',
  '.millwrightrc.json',
];

const VALID_TOP_LEVEL_KEYS = new Set([
  'profile',
  'workerIsolation',
  'nodeHosts',
  'browserRoots',
  'strictIsolation',
  'adaptive',
  'schedVerify',
  'assetCache',
  'warmContexts',
  'fastHeadless',
  'lazyPaint',
  'v8CodeCache',
  'packV8cc',
  'timewarp',
  'packRenderers',
  'coordinator',
]);

const VALID_PACK_KEYS = new Set([
  'enabled',
  'rendererLimit',
  'originMode',
  'hostInvariantAssets',
  'origins',
  'isolateTests',
]);

const VALID_ORIGIN_POLICY_KEYS = new Set(['mode', 'hostInvariantAssets']);

const VALID_COORDINATOR_KEYS = new Set(['url', 'runId', 'runnerId', 'authToken', 'waitForReclaim']);

function assertBoolean(name: string, val: unknown): asserts val is boolean {
  if (typeof val !== 'boolean') {
    throw new Error(`[millwright] Invalid config "${name}": expected boolean, got ${typeof val}`);
  }
}

function normalizeOriginKey(originStr: string) {
  let u;
  try {
    u = new URL(originStr);
  } catch {
    throw new Error(
      `[millwright] Invalid origin key "${originStr}" in packRenderers.origins (expected e.g. "http://localhost:3000")`,
    );
  }
  if (u.protocol !== 'http:') {
    throw new Error(
      `[millwright] Unsupported origin "${originStr}" in packRenderers.origins (only http:// origins can use packed renderers)`,
    );
  }
  return u.origin;
}

function serializeIsolatePattern(pat: Pattern, idx: number): SerializedPattern {
  if (typeof pat === 'string') {
    if (!pat.trim()) {
      throw new Error(`[millwright] Invalid packRenderers.isolateTests[${idx}]: empty pattern`);
    }
    return pat;
  }
  if (pat instanceof RegExp) {
    return { __re: pat.source, flags: pat.flags };
  }
  if (pat && typeof pat === 'object' && typeof pat.__re === 'string') {
    new RegExp(pat.__re, pat.flags || '');
    return { __re: pat.__re, flags: pat.flags || '' };
  }
  throw new Error(`[millwright] Invalid packRenderers.isolateTests[${idx}]: expected string or RegExp`);
}

function validateAndNormalizeConfig(raw: FileConfig | null | undefined, sourceLabel = 'config'): NormalizedConfig {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`[millwright] Invalid ${sourceLabel}: expected a plain object`);
  }

  for (const key of Object.keys(raw)) {
    if (!VALID_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`[millwright] Unknown config key "${key}" in ${sourceLabel}`);
    }
  }

  const out: NormalizedConfig = {};

  normalizeProfile(raw, out, sourceLabel);
  normalizeConcurrency(raw, out, sourceLabel);
  normalizeFlags(raw, out);
  normalizeTimewarp(raw, out, sourceLabel);
  if (raw.packRenderers !== undefined) {
    out.packRenderers = normalizePack(raw.packRenderers, sourceLabel);
  }
  if (raw.coordinator !== undefined) {
    out.coordinator = normalizeCoordinator(raw.coordinator, sourceLabel);
  }
  return out;
}

function normalizeProfile(raw: FileConfig, out: NormalizedConfig, sourceLabel: string) {
  if (raw.profile !== undefined) {
    if (typeof raw.profile !== 'string' || !VALID_PROFILES.includes(raw.profile)) {
      throw new Error(
        `[millwright] Unknown profile "${raw.profile}" in ${sourceLabel} (valid profiles: ${VALID_PROFILES.join(', ')})`,
      );
    }
    out.profile = raw.profile;
  }

  if (raw.workerIsolation !== undefined) {
    if (!['virtual', 'thread', 'process'].includes(raw.workerIsolation)) {
      throw new Error(`[millwright] Invalid workerIsolation="${raw.workerIsolation}" in ${sourceLabel}`);
    }
    out.workerIsolation = raw.workerIsolation;
  }
}

function normalizeConcurrency(raw: FileConfig, out: NormalizedConfig, sourceLabel: string) {
  if (raw.nodeHosts !== undefined) {
    if (raw.nodeHosts === 'auto') {
      out.nodeHosts = 'auto';
    } else if (Number.isInteger(raw.nodeHosts) && raw.nodeHosts >= 1 && raw.nodeHosts <= 32) {
      out.nodeHosts = String(raw.nodeHosts);
    } else {
      throw new Error(
        `[millwright] Invalid nodeHosts="${raw.nodeHosts}" in ${sourceLabel} (expected "auto" or integer 1..32)`,
      );
    }
  }

  if (raw.browserRoots !== undefined) {
    if (raw.browserRoots === 'auto') {
      out.browserRoots = 'auto';
    } else if (Number.isInteger(raw.browserRoots) && raw.browserRoots >= 0) {
      out.browserRoots = String(raw.browserRoots);
    } else {
      throw new Error(
        `[millwright] Invalid browserRoots="${raw.browserRoots}" in ${sourceLabel} (expected "auto" or non-negative integer)`,
      );
    }
  }
}

function normalizeFlags(raw: FileConfig, out: NormalizedConfig) {
  for (const boolKey of [
    'strictIsolation',
    'adaptive',
    'schedVerify',
    'assetCache',
    'warmContexts',
    'fastHeadless',
    'lazyPaint',
    'v8CodeCache',
    'packV8cc',
  ] as const satisfies readonly Flag[]) {
    if (raw[boolKey] !== undefined) {
      assertBoolean(boolKey, raw[boolKey]);
      out[boolKey] = raw[boolKey];
    }
  }
}

function normalizeTimewarp(raw: FileConfig, out: NormalizedConfig, sourceLabel: string) {
  if (raw.timewarp !== undefined) {
    if (raw.timewarp === false) {
      out.timewarp = '';
    } else if (raw.timewarp === true) {
      out.timewarp = '10';
    } else if (typeof raw.timewarp === 'number' && Number.isFinite(raw.timewarp) && raw.timewarp > 1) {
      out.timewarp = String(Math.min(raw.timewarp, 1000));
    } else {
      throw new Error(
        `[millwright] Invalid timewarp="${raw.timewarp}" in ${sourceLabel} (expected false, true, or number > 1)`,
      );
    }
  }
}

type RendererSettings = Exclude<FileConfig['packRenderers'], boolean | undefined>;
function normalizePack(pr: boolean | RendererSettings, sourceLabel: string): PackConfig {
  if (typeof pr === 'boolean') {
    return { enabled: pr };
  }
  if (!pr || typeof pr !== 'object' || Array.isArray(pr)) {
    throw new Error(`[millwright] Invalid packRenderers in ${sourceLabel}: expected boolean or object`);
  }
  for (const k of Object.keys(pr)) {
    if (!VALID_PACK_KEYS.has(k)) {
      throw new Error(`[millwright] Unknown key "packRenderers.${k}" in ${sourceLabel}`);
    }
  }

  const normPr = rendererSettings(pr, sourceLabel);
  if (pr.origins !== undefined) {
    normPr.origins = normalizeOrigins(pr.origins, sourceLabel);
  }
  if (pr.isolateTests !== undefined) {
    if (!Array.isArray(pr.isolateTests)) {
      throw new Error(`[millwright] Invalid packRenderers.isolateTests in ${sourceLabel}: expected array`);
    }
    normPr.isolateTests = pr.isolateTests.map((p, i) => serializeIsolatePattern(p, i));
  }
  return normPr;
}

function rendererSettings(pr: RendererSettings, sourceLabel: string): PackConfig {
  const normPr: PackConfig = { enabled: pr.enabled ?? true };
  if (pr.enabled !== undefined) {
    assertBoolean('packRenderers.enabled', pr.enabled);
  }
  if (pr.rendererLimit !== undefined) {
    if (!Number.isInteger(pr.rendererLimit) || pr.rendererLimit < 1) {
      throw new Error(`[millwright] Invalid packRenderers.rendererLimit="${pr.rendererLimit}" in ${sourceLabel}`);
    }
    normPr.rendererLimit = String(pr.rendererLimit);
  }
  if (pr.originMode !== undefined) {
    if (!['passthrough', 'rewrite'].includes(pr.originMode)) {
      throw new Error(
        `[millwright] Invalid packRenderers.originMode="${pr.originMode}" in ${sourceLabel} (expected "passthrough" or "rewrite")`,
      );
    }
    normPr.originMode = pr.originMode;
  }
  if (pr.hostInvariantAssets !== undefined) {
    assertBoolean('packRenderers.hostInvariantAssets', pr.hostInvariantAssets);
    normPr.hostInvariantAssets = pr.hostInvariantAssets;
  }
  return normPr;
}

function normalizeOrigins(origins: Record<string, OriginPolicy>, sourceLabel: string) {
  if (!origins || typeof origins !== 'object' || Array.isArray(origins)) {
    throw new Error(`[millwright] Invalid packRenderers.origins in ${sourceLabel}: expected object`);
  }
  const normOrigins: Record<string, OriginPolicy> = {};
  for (const [originKey, policy] of Object.entries(origins)) {
    const cleanOrigin = normalizeOriginKey(originKey);

    normOrigins[cleanOrigin] = normalizePolicy(policy, originKey, sourceLabel);
  }
  return normOrigins;
}

function normalizePolicy(policy: OriginPolicy, originKey: string, sourceLabel: string) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error(
      `[millwright] Invalid packRenderers.origins["${originKey}"] in ${sourceLabel}: expected object`,
    );
  }
  for (const pk of Object.keys(policy)) {
    if (!VALID_ORIGIN_POLICY_KEYS.has(pk)) {
      throw new Error(`[millwright] Unknown key "packRenderers.origins.${pk}" in ${sourceLabel}`);
    }
  }
  const normPolicy: OriginPolicy = {};
  if (policy.mode !== undefined) {
    if (!['passthrough', 'rewrite'].includes(policy.mode)) {
      throw new Error(`[millwright] Invalid mode="${policy.mode}" for origin "${originKey}" in ${sourceLabel}`);
    }
    normPolicy.mode = policy.mode;
  }
  if (policy.hostInvariantAssets !== undefined) {
    assertBoolean(`packRenderers.origins["${originKey}"].hostInvariantAssets`, policy.hostInvariantAssets);
    normPolicy.hostInvariantAssets = policy.hostInvariantAssets;
  }
  return normPolicy;
}

function normalizeCoordinator(c: CoordinatorConfig, sourceLabel: string) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    throw new Error(`[millwright] Invalid coordinator in ${sourceLabel}: expected object`);
  }
  for (const k of Object.keys(c)) {
    if (!VALID_COORDINATOR_KEYS.has(k)) {
      throw new Error(`[millwright] Unknown key "coordinator.${k}" in ${sourceLabel}`);
    }
  }
  const normCoord: CoordinatorConfig = {};
  for (const strKey of ['url', 'runId', 'runnerId', 'authToken'] as const) {
    if (c[strKey] !== undefined) {
      if (typeof c[strKey] !== 'string') {
        throw new Error(`[millwright] Invalid coordinator.${strKey} in ${sourceLabel}: expected string`);
      }
      normCoord[strKey] = c[strKey];
    }
  }
  if (c.waitForReclaim !== undefined) {
    assertBoolean('coordinator.waitForReclaim', c.waitForReclaim);
    normCoord.waitForReclaim = c.waitForReclaim;
  }
  return normCoord;
}

function findConfigFile(cwd = process.cwd(), explicitPath = '') {
  if (explicitPath) {
    const resolved = path.resolve(cwd, explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`[millwright] Config file not found: ${resolved}`);
    }
    return resolved;
  }
  for (const name of DEFAULT_CONFIG_FILENAMES) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function loadConfigFile(configPath: string) {
  if (!configPath) {
    return null;
  }
  const ext = path.extname(configPath).toLowerCase();
  if (ext === '.json') {
    const text = fs.readFileSync(configPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `[millwright] Failed to parse JSON config ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return validateLoadedConfig(parsed, configPath);
  }
  if (ext === '.cjs') {
    delete require.cache[require.resolve(configPath)];
    const mod: unknown = module.require(configPath);
    const value: unknown = isRecord(mod) && mod.__esModule ? mod.default : mod;
    return resolveExport(value, configPath);
  }
  const mod: unknown = await import(`${pathToFileURL(configPath).href}?t=${fs.statSync(configPath).mtimeMs}`);
  return resolveExport(isRecord(mod) && 'default' in mod ? mod.default : mod, configPath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigFactory(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

async function resolveExport(value: unknown, path: string) {
  const raw: unknown = isConfigFactory(value) ? await value() : value;
  return validateLoadedConfig(raw, path);
}

function validateLoadedConfig(raw: unknown, path: string) {
  if (raw == null) {
    return {};
  }
  if (!isRecord(raw)) {
    throw new Error(`[millwright] Invalid ${path}: expected a plain object`);
  }
  return validateAndNormalizeConfig(raw, path);
}

function parseBoolEnv(envVal: string | undefined) {
  if (envVal === undefined || envVal === '') {
    return undefined;
  }
  if (envVal === '1' || envVal === 'true') {
    return true;
  }
  if (envVal === '0' || envVal === 'false') {
    return false;
  }
  return undefined;
}

const switches = new Map<string, CliOverrides>([
  ['--print-budget', { printBudget: true }],
  ['--no-config', { noConfig: true }],
  ['--strict-isolation', { strictIsolation: true }],
  ['--no-strict-isolation', { strictIsolation: false }],
  ['--adaptive', { adaptive: true }],
  ['--no-adaptive', { adaptive: false }],
  ['--no-sched-verify', { schedVerify: false }],
  ['--sched-verify', { schedVerify: true }],
  ['--asset-cache', { assetCache: true }],
  ['--no-asset-cache', { assetCache: false }],
  ['--warm-contexts', { warmContexts: true }],
  ['--no-warm-contexts', { warmContexts: false }],
  ['--fast-headless', { fastHeadless: true }],
  ['--no-fast-headless', { fastHeadless: false }],
  ['--lazy-paint', { lazyPaint: true }],
  ['--no-lazy-paint', { lazyPaint: false }],
  ['--v8-code-cache', { v8CodeCache: true }],
  ['--no-v8-code-cache', { v8CodeCache: false }],
  ['--pack-renderers', { packRenderers: true }],
  ['--no-pack-renderers', { packRenderers: false }],
  ['--pack-host-invariant-assets', { packHostInvariantAssets: true }],
  ['--no-pack-host-invariant-assets', { packHostInvariantAssets: false }],
  ['--no-wait-for-reclaim', { waitForReclaim: false }],
  ['--wait-for-reclaim', { waitForReclaim: true }],
  ['--pack-v8cc', { packV8cc: true }],
  ['--no-pack-v8cc', { packV8cc: false }],

  ['--timewarp', { timewarp: '10' }],
  ['--no-timewarp', { timewarp: '' }],
]);
type StringOption = {
  [K in keyof CliOverrides]-?: CliOverrides[K] extends string | undefined ? K : never;
}[keyof CliOverrides];
const valueOptions = new Map<string, StringOption>([
  ['--profile', 'profile'],
  ['--millwright-config', 'configPath'],
  ['--pack-origin-mode', 'packOriginMode'],
  ['--renderer-limit', 'rendererLimit'],
  ['--timewarp', 'timewarp'],
  ['--coordinator-url', 'coordinatorUrl'],
  ['--run-id', 'runId'],
  ['--runner-id', 'runnerId'],
  ['--auth-token', 'authToken'],
  ['--worker-isolation', 'workerIsolation'],
  ['--node-hosts', 'nodeHosts'],
  ['--browser-roots', 'browserRootsArg'],
] as const);
const singleValues = new Set([
  '--pack-origin-mode',
  '--renderer-limit',
  '--timewarp',
  '--worker-isolation',
  '--node-hosts',
  '--browser-roots',
]);
function parseCliOverrides(argv: string[]) {
  const cli: CliOverrides = {};
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = switches.get(arg);
    if (flag) {
      Object.assign(cli, flag);
      continue;
    }
    const [name] = arg.split('=', 1);
    const key = valueOptions.get(name);
    if (!key) {
      passthrough.push(arg);
      continue;
    }
    if (arg.includes('=')) {
      const value = arg.slice(name.length + 1);
      cli[key] = singleValues.has(name) ? value.split('=', 1)[0] : value;
    } else if (key === 'profile' && i + 1 === argv.length) {
      throw new Error(`[millwright] Missing value for --profile (valid profiles: ${VALID_PROFILES.join(', ')})`);
    } else if (argv[i + 1] || key === 'profile') {
      cli[key] = argv[++i];
    } else {
      passthrough.push(arg);
    }
  }
  return { cli, passthrough };
}

function pick<T>(...values: (T | undefined)[]): T {
  for (const v of values) {
    if (v !== undefined) {
      return v;
    }
  }
  throw new Error('Missing option default');
}

function extractPlaywrightConfigPath(passthrough: string[], cwd: string) {
  for (let i = 0; i < passthrough.length; i++) {
    const arg = passthrough[i];
    if ((arg === '-c' || arg === '--config') && passthrough[i + 1]) {
      return path.resolve(cwd, passthrough[i + 1]);
    }
    if (arg.startsWith('--config=')) {
      return path.resolve(cwd, arg.split('=').slice(1).join('='));
    }
  }
  return null;
}

async function readOptions(cli: CliOverrides, passthrough: string[], env: NodeJS.ProcessEnv, cwd: string) {
  let configPath = null;
  let fileCfg: NormalizedConfig = {};
  if (!cli.noConfig) {
    const requestedPath = cli.configPath || env.MILLWRIGHT_CONFIG || '';
    const candidate = findConfigFile(cwd, requestedPath);
    const pwConfigPath = requestedPath ? null : extractPlaywrightConfigPath(passthrough, cwd);
    if (candidate && (!pwConfigPath || path.resolve(candidate) !== pwConfigPath)) {
      configPath = candidate;
      fileCfg = (await loadConfigFile(configPath)) ?? {};
    }
  }
  return { fileCfg, configPath };
}

function coordinatorOptions(cli: CliOverrides, env: NodeJS.ProcessEnv, fileCoord: CoordinatorConfig = {}) {
  const coordinatorUrl = pick(cli.coordinatorUrl, env.MILLWRIGHT_COORDINATOR_URL || undefined, fileCoord.url, '');
  const runId = pick(cli.runId, env.MILLWRIGHT_RUN_ID || undefined, fileCoord.runId, '');
  const runnerId = pick(cli.runnerId, env.MILLWRIGHT_RUNNER_ID || undefined, fileCoord.runnerId, '');
  const authToken = pick(cli.authToken, env.MILLWRIGHT_COORD_TOKEN || undefined, fileCoord.authToken, '');
  const waitForReclaim = pick(
    cli.waitForReclaim,
    parseBoolEnv(env.MILLWRIGHT_WAIT_FOR_RECLAIM),
    fileCoord.waitForReclaim,
    false,
  );
  return { coordinatorUrl, runId, runnerId, authToken, waitForReclaim };
}

function workerOptions(
  cli: CliOverrides,
  env: NodeJS.ProcessEnv,
  fileCfg: NormalizedConfig,
  profileCfg: NormalizedConfig,
) {
  const workerIsolation = pick(
    cli.workerIsolation,
    env.MILLWRIGHT_WORKER_ISOLATION || undefined,
    fileCfg.workerIsolation,
    profileCfg.workerIsolation,
    'virtual',
  );
  const nodeHosts = pick(
    cli.nodeHosts,
    env.MILLWRIGHT_NODE_HOSTS || undefined,
    fileCfg.nodeHosts,
    profileCfg.nodeHosts,
    '1',
  );
  const browserRootsArg = pick(
    cli.browserRootsArg,
    env.MILLWRIGHT_BROWSER_ROOTS || undefined,
    fileCfg.browserRoots,
    profileCfg.browserRoots,
    'auto',
  );
  if (workerIsolation !== 'virtual' && workerIsolation !== 'thread' && workerIsolation !== 'process') {
    throw new Error(
      `Invalid --worker-isolation="${workerIsolation}" (expected "virtual", "thread", or "process")`,
    );
  }
  if (nodeHosts !== 'auto') {
    const parsedHosts = Number(nodeHosts);
    if (!Number.isInteger(parsedHosts) || parsedHosts < 1 || parsedHosts > 32) {
      throw new Error(`Invalid --node-hosts="${nodeHosts}" (expected "auto" or integer 1..32)`);
    }
  }
  return { workerIsolation, nodeHosts, browserRootsArg } as const;
}

function packedOptions(
  cli: CliOverrides,
  env: NodeJS.ProcessEnv,
  filePack: PackConfig = {},
  profilePack: PackConfig = {},
) {
  const packRenderers = pick(
    cli.packRenderers,
    parseBoolEnv(env.MILLWRIGHT_PACK_RENDERERS),
    filePack.enabled,
    profilePack.enabled,
    false,
  );
  const rendererLimit = pick(
    cli.rendererLimit,
    env.MILLWRIGHT_RENDERER_LIMIT || undefined,
    filePack.rendererLimit,
    profilePack.rendererLimit,
    '',
  );
  const packOriginMode = pick(
    cli.packOriginMode,
    env.MILLWRIGHT_PACK_ORIGIN_MODE || undefined,
    filePack.originMode,
    profilePack.originMode,
    'passthrough',
  );
  const packHostInvariantAssets = pick(
    cli.packHostInvariantAssets,
    parseBoolEnv(env.MILLWRIGHT_PACK_HOST_INVARIANT_ASSETS),
    filePack.hostInvariantAssets,
    profilePack.hostInvariantAssets,
    false,
  );
  if (packOriginMode !== 'passthrough' && packOriginMode !== 'rewrite') {
    throw new Error(`Invalid --pack-origin-mode="${packOriginMode}" (expected "passthrough" or "rewrite")`);
  }

  const packConfig: RuntimeOptions['packConfig'] = {
    originMode: packOriginMode,
    hostInvariantAssets: Boolean(packHostInvariantAssets),

    origins: { ...profilePack.origins, ...filePack.origins },
    isolateTests: filePack.isolateTests ?? profilePack.isolateTests ?? [],
  };
  return { packRenderers, rendererLimit, packOriginMode, packHostInvariantAssets, packConfig } as const;
}
// @provenance rule: rule_mw_config_file_precedence
async function resolveMillwrightOptions(
  argv: string[],
  env = process.env,
  cwd = process.cwd(),
): Promise<RuntimeOptions> {
  const { cli, passthrough } = parseCliOverrides(argv);
  const { fileCfg, configPath } = await readOptions(cli, passthrough, env, cwd);
  if (cli.profile === '') {
    throw new Error(`[millwright] Unknown profile "" (valid profiles: ${VALID_PROFILES.join(', ')})`);
  }
  const envProfile = env.MILLWRIGHT_PROFILE ? String(env.MILLWRIGHT_PROFILE).trim() : undefined;
  const profile = pick(cli.profile, envProfile, fileCfg.profile, null);
  const profileCfg = profile ? resolveProfileDefaults(profile) : {};
  const strictIsolation = pick(
    cli.strictIsolation,
    parseBoolEnv(env.MILLWRIGHT_STRICT_ISOLATION),
    fileCfg.strictIsolation,
    profileCfg.strictIsolation,
    false,
  );
  const adaptive = pick(
    cli.adaptive,
    parseBoolEnv(env.MILLWRIGHT_ADAPTIVE),
    fileCfg.adaptive,
    profileCfg.adaptive,
    false,
  );
  const schedVerify = pick(
    cli.schedVerify,
    parseBoolEnv(env.MILLWRIGHT_SCHED_VERIFY),
    fileCfg.schedVerify,
    profileCfg.schedVerify,
    adaptive,
  );
  const assetCache = pick(
    cli.assetCache,
    parseBoolEnv(env.MILLWRIGHT_ASSET_CACHE),
    fileCfg.assetCache,
    profileCfg.assetCache,
    false,
  );
  const warmContexts = pick(
    cli.warmContexts,
    parseBoolEnv(env.MILLWRIGHT_WARM_CONTEXTS),
    fileCfg.warmContexts,
    profileCfg.warmContexts,
    true,
  );
  const fastHeadless = pick(
    cli.fastHeadless,
    parseBoolEnv(env.MILLWRIGHT_FAST_HEADLESS),
    fileCfg.fastHeadless,
    profileCfg.fastHeadless,
    false,
  );
  const lazyPaint = pick(
    cli.lazyPaint,
    parseBoolEnv(env.MILLWRIGHT_LAZY_PAINT),
    fileCfg.lazyPaint,
    profileCfg.lazyPaint,
    false,
  );
  const v8CodeCache = pick(
    cli.v8CodeCache,
    parseBoolEnv(env.MILLWRIGHT_V8_CODE_CACHE),
    fileCfg.v8CodeCache,
    profileCfg.v8CodeCache,
    false,
  );
  const timewarp = pick(
    cli.timewarp,
    env.MILLWRIGHT_TIMEWARP || undefined,
    fileCfg.timewarp,
    profileCfg.timewarp,
    '',
  );
  const printBudget = Boolean(cli.printBudget);
  return {
    configPath,
    profile,

    ...workerOptions(cli, env, fileCfg, profileCfg),
    ...packedOptions(cli, env, fileCfg.packRenderers, profileCfg.packRenderers),
    ...coordinatorOptions(cli, env, fileCfg.coordinator),
    strictIsolation,
    adaptive,
    schedVerify: adaptive ? true : schedVerify,
    assetCache,
    warmContexts,
    fastHeadless,
    lazyPaint,
    v8CodeCache,
    packV8cc: pick(cli.packV8cc, parseBoolEnv(env.MILLWRIGHT_PACK_V8CC), fileCfg.packV8cc, false),
    timewarp,
    printBudget,
    passthrough,
  };
}

function isPatternList(value: unknown): value is SerializedPattern[] {
  return (
    Array.isArray(value) &&
    value.every(
      (pattern: unknown) =>
        typeof pattern === 'string' ||
        (isRecord(pattern) &&
          typeof pattern.__re === 'string' &&
          (pattern.flags === undefined || typeof pattern.flags === 'string')),
    )
  );
}

function readPackConfig(value: string | undefined): RuntimeOptions['packConfig'] {
  const defaults: RuntimeOptions['packConfig'] = {
    originMode: 'passthrough',
    hostInvariantAssets: false,
    origins: {},
    isolateTests: [],
  };
  if (!value) {
    return defaults;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) {
      return defaults;
    }
    const origins: Record<string, OriginPolicy> = {};
    if (isRecord(parsed.origins)) {
      for (const [key, policy] of Object.entries(parsed.origins)) {
        if (isRecord(policy)) {
          origins[key] = policy;
        }
      }
    }
    return {
      originMode: parsed.originMode === 'rewrite' ? 'rewrite' : 'passthrough',
      hostInvariantAssets: Boolean(parsed.hostInvariantAssets),
      origins,
      isolateTests: isPatternList(parsed.isolateTests) ? parsed.isolateTests : [],
    };
  } catch {
    return defaults;
  }
}

function parsePackConfigFromEnv(env = process.env) {
  const base = readPackConfig(env.MILLWRIGHT_PACK_CONFIG);
  if (env.MILLWRIGHT_PACK_ORIGIN_MODE === 'rewrite' || env.MILLWRIGHT_PACK_ORIGIN_MODE === 'passthrough') {
    base.originMode = env.MILLWRIGHT_PACK_ORIGIN_MODE;
  }
  const envInvariant = parseBoolEnv(env.MILLWRIGHT_PACK_HOST_INVARIANT_ASSETS);
  if (envInvariant !== undefined) {
    base.hostInvariantAssets = envInvariant;
  }
  return base;
}

export {
  DEFAULT_CONFIG_FILENAMES,
  validateAndNormalizeConfig,
  findConfigFile,
  loadConfigFile,
  parseCliOverrides,
  resolveMillwrightOptions,
  parsePackConfigFromEnv,
};

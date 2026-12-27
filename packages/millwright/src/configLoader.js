'use strict';

/**
 * @typedef {string | RegExp | {__re: string, flags?: string}} Pattern
 * @typedef {{mode?: string, hostInvariantAssets?: boolean}} OriginPolicy
 * @typedef {{enabled?: boolean, rendererLimit?: string, originMode?: string, hostInvariantAssets?: boolean, origins?: Record<string, OriginPolicy>, isolateTests?: Pattern[]}} PackConfig
 * @typedef {{url?: string, runId?: string, runnerId?: string, authToken?: string, waitForReclaim?: boolean}} CoordinatorConfig
 * @typedef {'strictIsolation'|'adaptive'|'schedVerify'|'assetCache'|'warmContexts'|'fastHeadless'|'lazyPaint'|'v8CodeCache'|'packV8cc'} Flag
 * @typedef {Partial<Record<Flag, boolean>> & {profile?: string, workerIsolation?: string, nodeHosts?: string, browserRoots?: string, timewarp?: string, packRenderers?: PackConfig, coordinator?: CoordinatorConfig}} Config
 * @typedef {Omit<Config, 'nodeHosts'|'browserRoots'|'timewarp'|'packRenderers'> & {nodeHosts?: number|'auto', browserRoots?: number|'auto', timewarp?: number|boolean, packRenderers?: boolean | (Omit<PackConfig, 'rendererLimit'> & {rendererLimit?: number})}} FileConfig
 */

// Declarative project configuration loader for Millwright (`millwright.config.*` / `.millwrightrc.json`).
//
// Precedence (lowest to highest):
//   built-in defaults < named profile defaults < project config file < MILLWRIGHT_* env vars < explicit CLI flags.
//
// Validates every key and enum up front so typos or invalid origin-routing modes fail fast
// before launching Chromium or Playwright.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { VALID_PROFILES, resolveProfileDefaults } = require('./profiles.js');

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

const VALID_ORIGIN_POLICY_KEYS = new Set([
  'mode',
  'hostInvariantAssets',
]);

const VALID_COORDINATOR_KEYS = new Set([
  'url',
  'runId',
  'runnerId',
  'authToken',
  'waitForReclaim',
]);

/**
 * @param {string} name
 * @param {unknown} val
 */
function assertBoolean(name, val) {
  if (typeof val !== 'boolean')
    throw new Error(`[millwright] Invalid config "${name}": expected boolean, got ${typeof val}`);
}

/** @param {string} originStr */
function normalizeOriginKey(originStr) {
  let u;
  try {
    u = new URL(originStr);
  } catch {
    throw new Error(`[millwright] Invalid origin key "${originStr}" in packRenderers.origins (expected e.g. "http://localhost:3000")`);
  }
  if (u.protocol !== 'http:')
    throw new Error(`[millwright] Unsupported origin "${originStr}" in packRenderers.origins (only http:// origins can use packed renderers)`);
  return u.origin;
}

/**
 * @param {Pattern} pat
 * @param {number} idx
 */
function serializeIsolatePattern(pat, idx) {
  if (typeof pat === 'string') {
    if (!pat.trim())
      throw new Error(`[millwright] Invalid packRenderers.isolateTests[${idx}]: empty pattern`);
    return pat;
  }
  if (pat instanceof RegExp) {
    return { __re: pat.source, flags: pat.flags };
  }
  if (pat && typeof pat === 'object' && typeof pat.__re === 'string') {
    // Already serialized regex descriptor
    new RegExp(pat.__re, pat.flags || '');
    return { __re: pat.__re, flags: pat.flags || '' };
  }
  throw new Error(`[millwright] Invalid packRenderers.isolateTests[${idx}]: expected string or RegExp`);
}

/**
 * @param {FileConfig} raw
 * @returns {Config}
 */
function validateAndNormalizeConfig(raw, sourceLabel = 'config') {
  if (raw === null || raw === undefined)
    return {};
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`[millwright] Invalid ${sourceLabel}: expected a plain object`);

  for (const key of Object.keys(raw)) {
    if (!VALID_TOP_LEVEL_KEYS.has(key))
      throw new Error(`[millwright] Unknown config key "${key}" in ${sourceLabel}`);
  }

  /** @type {Config} */
  const out = {};

  if ('profile' in raw && raw.profile !== undefined) {
    if (typeof raw.profile !== 'string' || !VALID_PROFILES.includes(raw.profile)) {
      throw new Error(
        `[millwright] Unknown profile "${raw.profile}" in ${sourceLabel} (valid profiles: ${VALID_PROFILES.join(', ')})`,
      );
    }
    out.profile = raw.profile;
  }

  if ('workerIsolation' in raw && raw.workerIsolation !== undefined) {
    if (!['virtual', 'thread', 'process'].includes(raw.workerIsolation))
      throw new Error(`[millwright] Invalid workerIsolation="${raw.workerIsolation}" in ${sourceLabel}`);
    out.workerIsolation = raw.workerIsolation;
  }

  if ('nodeHosts' in raw && raw.nodeHosts !== undefined) {
    if (raw.nodeHosts === 'auto') {
      out.nodeHosts = 'auto';
    } else if (Number.isInteger(raw.nodeHosts) && raw.nodeHosts >= 1 && raw.nodeHosts <= 32) {
      out.nodeHosts = String(raw.nodeHosts);
    } else {
      throw new Error(`[millwright] Invalid nodeHosts="${raw.nodeHosts}" in ${sourceLabel} (expected "auto" or integer 1..32)`);
    }
  }

  if ('browserRoots' in raw && raw.browserRoots !== undefined) {
    if (raw.browserRoots === 'auto') {
      out.browserRoots = 'auto';
    } else if (Number.isInteger(raw.browserRoots) && raw.browserRoots >= 0) {
      out.browserRoots = String(raw.browserRoots);
    } else {
      throw new Error(`[millwright] Invalid browserRoots="${raw.browserRoots}" in ${sourceLabel} (expected "auto" or non-negative integer)`);
    }
  }

  for (const boolKey of /** @type {Flag[]} */ (['strictIsolation', 'adaptive', 'schedVerify', 'assetCache', 'warmContexts', 'fastHeadless', 'lazyPaint', 'v8CodeCache', 'packV8cc'])) {
    if (boolKey in raw && raw[boolKey] !== undefined) {
      assertBoolean(boolKey, raw[boolKey]);
      out[boolKey] = raw[boolKey];
    }
  }

  if ('timewarp' in raw && raw.timewarp !== undefined) {
    if (raw.timewarp === false) {
      out.timewarp = '';
    } else if (raw.timewarp === true) {
      out.timewarp = '10';
    } else if (typeof raw.timewarp === 'number' && Number.isFinite(raw.timewarp) && raw.timewarp > 1) {
      out.timewarp = String(Math.min(raw.timewarp, 1000));
    } else {
      throw new Error(`[millwright] Invalid timewarp="${raw.timewarp}" in ${sourceLabel} (expected false, true, or number > 1)`);
    }
  }

  if ('packRenderers' in raw && raw.packRenderers !== undefined) {
    const pr = raw.packRenderers;
    if (typeof pr === 'boolean') {
      out.packRenderers = { enabled: pr };
    } else if (pr && typeof pr === 'object' && !Array.isArray(pr)) {
      for (const k of Object.keys(pr)) {
        if (!VALID_PACK_KEYS.has(k))
          throw new Error(`[millwright] Unknown key "packRenderers.${k}" in ${sourceLabel}`);
      }
      /** @type {PackConfig} */
      const normPr = { enabled: pr.enabled !== undefined ? Boolean(pr.enabled) : true };
      if ('enabled' in pr && pr.enabled !== undefined)
        assertBoolean('packRenderers.enabled', pr.enabled);
      if ('rendererLimit' in pr && pr.rendererLimit !== undefined) {
        if (!Number.isInteger(pr.rendererLimit) || pr.rendererLimit < 1)
          throw new Error(`[millwright] Invalid packRenderers.rendererLimit="${pr.rendererLimit}" in ${sourceLabel}`);
        normPr.rendererLimit = String(pr.rendererLimit);
      }
      if ('originMode' in pr && pr.originMode !== undefined) {
        if (!['passthrough', 'rewrite'].includes(pr.originMode))
          throw new Error(`[millwright] Invalid packRenderers.originMode="${pr.originMode}" in ${sourceLabel} (expected "passthrough" or "rewrite")`);
        normPr.originMode = pr.originMode;
      }
      if ('hostInvariantAssets' in pr && pr.hostInvariantAssets !== undefined) {
        assertBoolean('packRenderers.hostInvariantAssets', pr.hostInvariantAssets);
        normPr.hostInvariantAssets = pr.hostInvariantAssets;
      }
      if ('origins' in pr && pr.origins !== undefined) {
        if (!pr.origins || typeof pr.origins !== 'object' || Array.isArray(pr.origins))
          throw new Error(`[millwright] Invalid packRenderers.origins in ${sourceLabel}: expected object`);
        /** @type {Record<string, OriginPolicy>} */
        const normOrigins = {};
        for (const [originKey, policy] of Object.entries(pr.origins)) {
          const cleanOrigin = normalizeOriginKey(originKey);
          if (!policy || typeof policy !== 'object' || Array.isArray(policy))
            throw new Error(`[millwright] Invalid packRenderers.origins["${originKey}"] in ${sourceLabel}: expected object`);
          for (const pk of Object.keys(policy)) {
            if (!VALID_ORIGIN_POLICY_KEYS.has(pk))
              throw new Error(`[millwright] Unknown key "packRenderers.origins.${pk}" in ${sourceLabel}`);
          }
          /** @type {OriginPolicy} */
          const normPolicy = {};
          if ('mode' in policy && policy.mode !== undefined) {
            if (!['passthrough', 'rewrite'].includes(policy.mode))
              throw new Error(`[millwright] Invalid mode="${policy.mode}" for origin "${originKey}" in ${sourceLabel}`);
            normPolicy.mode = policy.mode;
          }
          if ('hostInvariantAssets' in policy && policy.hostInvariantAssets !== undefined) {
            assertBoolean(`packRenderers.origins["${originKey}"].hostInvariantAssets`, policy.hostInvariantAssets);
            normPolicy.hostInvariantAssets = policy.hostInvariantAssets;
          }
          normOrigins[cleanOrigin] = normPolicy;
        }
        normPr.origins = normOrigins;
      }
      if ('isolateTests' in pr && pr.isolateTests !== undefined) {
        if (!Array.isArray(pr.isolateTests))
          throw new Error(`[millwright] Invalid packRenderers.isolateTests in ${sourceLabel}: expected array`);
        normPr.isolateTests = pr.isolateTests.map((p, i) => serializeIsolatePattern(p, i));
      }
      out.packRenderers = normPr;
    } else {
      throw new Error(`[millwright] Invalid packRenderers in ${sourceLabel}: expected boolean or object`);
    }
  }

  if ('coordinator' in raw && raw.coordinator !== undefined) {
    const c = raw.coordinator;
    if (!c || typeof c !== 'object' || Array.isArray(c))
      throw new Error(`[millwright] Invalid coordinator in ${sourceLabel}: expected object`);
    for (const k of Object.keys(c)) {
      if (!VALID_COORDINATOR_KEYS.has(k))
        throw new Error(`[millwright] Unknown key "coordinator.${k}" in ${sourceLabel}`);
    }
    /** @type {CoordinatorConfig} */
    const normCoord = {};
    for (const strKey of /** @type {const} */ (['url', 'runId', 'runnerId', 'authToken'])) {
      if (strKey in c && c[strKey] !== undefined) {
        if (typeof c[strKey] !== 'string')
          throw new Error(`[millwright] Invalid coordinator.${strKey} in ${sourceLabel}: expected string`);
        normCoord[strKey] = c[strKey];
      }
    }
    if ('waitForReclaim' in c && c.waitForReclaim !== undefined) {
      assertBoolean('coordinator.waitForReclaim', c.waitForReclaim);
      normCoord.waitForReclaim = c.waitForReclaim;
    }
    out.coordinator = normCoord;
  }

  return out;
}

function findConfigFile(cwd = process.cwd(), explicitPath = '') {
  if (explicitPath) {
    const resolved = path.resolve(cwd, explicitPath);
    if (!fs.existsSync(resolved))
      throw new Error(`[millwright] Config file not found: ${resolved}`);
    return resolved;
  }
  for (const name of DEFAULT_CONFIG_FILENAMES) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate))
      return candidate;
  }
  return null;
}

/** @param {string} configPath */
async function loadConfigFile(configPath) {
  if (!configPath)
    return null;
  const ext = path.extname(configPath).toLowerCase();
  if (ext === '.json') {
    const text = fs.readFileSync(configPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`[millwright] Failed to parse JSON config ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return validateAndNormalizeConfig(parsed, configPath);
  }
  if (ext === '.cjs') {
    delete require.cache[require.resolve(configPath)];
    const mod = require(configPath);
    const val = mod && mod.__esModule ? mod.default : mod;
    const resolved = typeof val === 'function' ? await val() : val;
    return validateAndNormalizeConfig(resolved, configPath);
  }
  // .mjs or .js — use dynamic import with cache-busting query when needed
  const mod = await import(`${pathToFileURL(configPath).href}?t=${fs.statSync(configPath).mtimeMs}`);
  const val = mod && 'default' in mod ? mod.default : mod;
  const resolved = typeof val === 'function' ? await val() : val;
  return validateAndNormalizeConfig(resolved, configPath);
}

/** @param {string | undefined} envVal */
function parseBoolEnv(envVal) {
  if (envVal === undefined || envVal === '')
    return undefined;
  if (envVal === '1' || envVal === 'true')
    return true;
  if (envVal === '0' || envVal === 'false')
    return false;
  return undefined;
}

/** @param {string[]} argv */
function parseCliOverrides(argv) {
  const cli = {};
  const passthrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--print-budget') {
      cli.printBudget = true;
    } else if (arg === '--no-config') {
      cli.noConfig = true;
    } else if (arg.startsWith('--profile=')) {
      cli.profile = arg.slice('--profile='.length);
    } else if (arg === '--profile') {
      if (i + 1 >= argv.length) {
        throw new Error(`[millwright] Missing value for --profile (valid profiles: ${VALID_PROFILES.join(', ')})`);
      }
      cli.profile = argv[++i];
    } else if (arg.startsWith('--millwright-config=')) {
      cli.configPath = arg.split('=').slice(1).join('=');
    } else if (arg === '--millwright-config' && argv[i + 1]) {
      cli.configPath = argv[++i];
    } else if (arg === '--strict-isolation') {
      cli.strictIsolation = true;
    } else if (arg === '--no-strict-isolation') {
      cli.strictIsolation = false;
    } else if (arg === '--adaptive') {
      cli.adaptive = true;
    } else if (arg === '--no-adaptive') {
      cli.adaptive = false;
    } else if (arg === '--no-sched-verify') {
      cli.schedVerify = false;
    } else if (arg === '--sched-verify') {
      cli.schedVerify = true;
    } else if (arg === '--asset-cache') {
      cli.assetCache = true;
    } else if (arg === '--no-asset-cache') {
      cli.assetCache = false;
    } else if (arg === '--warm-contexts') {
      cli.warmContexts = true;
    } else if (arg === '--no-warm-contexts') {
      cli.warmContexts = false;
    } else if (arg === '--fast-headless') {
      cli.fastHeadless = true;
    } else if (arg === '--no-fast-headless') {
      cli.fastHeadless = false;
    } else if (arg === '--lazy-paint') {
      cli.lazyPaint = true;
    } else if (arg === '--no-lazy-paint') {
      cli.lazyPaint = false;
    } else if (arg === '--v8-code-cache') {
      cli.v8CodeCache = true;
    } else if (arg === '--no-v8-code-cache') {
      cli.v8CodeCache = false;
    } else if (arg === '--pack-v8cc' || arg === '--no-pack-v8cc') {
      cli.packV8cc = arg === '--pack-v8cc';
    } else if (arg === '--pack-renderers') {
      cli.packRenderers = true;
    } else if (arg === '--no-pack-renderers') {
      cli.packRenderers = false;
    } else if (arg.startsWith('--pack-origin-mode=')) {
      cli.packOriginMode = arg.split('=')[1];
    } else if (arg === '--pack-origin-mode' && argv[i + 1]) {
      cli.packOriginMode = argv[++i];
    } else if (arg === '--pack-host-invariant-assets') {
      cli.packHostInvariantAssets = true;
    } else if (arg === '--no-pack-host-invariant-assets') {
      cli.packHostInvariantAssets = false;
    } else if (arg.startsWith('--renderer-limit=')) {
      cli.rendererLimit = arg.split('=')[1];
    } else if (arg === '--renderer-limit' && argv[i + 1]) {
      cli.rendererLimit = argv[++i];
    } else if (arg === '--timewarp') {
      cli.timewarp = '10';
    } else if (arg.startsWith('--timewarp=')) {
      cli.timewarp = arg.split('=')[1];
    } else if (arg === '--no-timewarp') {
      cli.timewarp = '';
    } else if (arg === '--no-wait-for-reclaim') {
      cli.waitForReclaim = false;
    } else if (arg === '--wait-for-reclaim') {
      cli.waitForReclaim = true;
    } else if (arg.startsWith('--coordinator-url=')) {
      cli.coordinatorUrl = arg.split('=').slice(1).join('=');
    } else if (arg === '--coordinator-url' && argv[i + 1]) {
      cli.coordinatorUrl = argv[++i];
    } else if (arg.startsWith('--run-id=')) {
      cli.runId = arg.split('=').slice(1).join('=');
    } else if (arg === '--run-id' && argv[i + 1]) {
      cli.runId = argv[++i];
    } else if (arg.startsWith('--runner-id=')) {
      cli.runnerId = arg.split('=').slice(1).join('=');
    } else if (arg === '--runner-id' && argv[i + 1]) {
      cli.runnerId = argv[++i];
    } else if (arg.startsWith('--auth-token=')) {
      cli.authToken = arg.split('=').slice(1).join('=');
    } else if (arg === '--auth-token' && argv[i + 1]) {
      cli.authToken = argv[++i];
    } else if (arg.startsWith('--worker-isolation=')) {
      cli.workerIsolation = arg.split('=')[1];
    } else if (arg === '--worker-isolation' && argv[i + 1]) {
      cli.workerIsolation = argv[++i];
    } else if (arg.startsWith('--node-hosts=')) {
      cli.nodeHosts = arg.split('=')[1];
    } else if (arg === '--node-hosts' && argv[i + 1]) {
      cli.nodeHosts = argv[++i];
    } else if (arg.startsWith('--browser-roots=')) {
      cli.browserRootsArg = arg.split('=')[1];
    } else if (arg === '--browser-roots' && argv[i + 1]) {
      cli.browserRootsArg = argv[++i];
    } else {
      passthrough.push(arg);
    }
  }

  return { cli, passthrough };
}

/**
 * @template T
 * @param {...(T | undefined)} values
 * @returns {T}
 */
function pick(...values) {
  for (const v of values) {
    if (v !== undefined)
      return v;
  }
  throw new Error('Missing option default');
}

/**
 * @param {string[]} passthrough
 * @param {string} cwd
 */
function extractPlaywrightConfigPath(passthrough, cwd) {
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

// @provenance rule: rule_mw_config_file_precedence
/** @param {string[]} argv */
async function resolveMillwrightOptions(argv, env = process.env, cwd = process.cwd()) {
  const { cli, passthrough } = parseCliOverrides(argv);

  let configPath = null;
  /** @type {Config} */
  let fileCfg = {};
  if (!cli.noConfig) {
    const requestedPath = cli.configPath || env.MILLWRIGHT_CONFIG || '';
    const candidate = findConfigFile(cwd, requestedPath);
    const pwConfigPath = requestedPath ? null : extractPlaywrightConfigPath(passthrough, cwd);
    if (candidate && (!pwConfigPath || path.resolve(candidate) !== pwConfigPath)) {
      configPath = candidate;
      fileCfg = await loadConfigFile(configPath) ?? {};
    }
  }

  // Profile selection precedence: fileCfg.profile < env.MILLWRIGHT_PROFILE < cli.profile
  if (cli.profile === '') {
    throw new Error(`[millwright] Unknown profile "" (valid profiles: ${VALID_PROFILES.join(', ')})`);
  }
  const envProfile = env.MILLWRIGHT_PROFILE ? String(env.MILLWRIGHT_PROFILE).trim() : undefined;
  const profile = pick(cli.profile, envProfile, fileCfg.profile, null);
  /** @type {Config} */
  const profileCfg = profile ? resolveProfileDefaults(profile) : {};
  const profilePack = profileCfg.packRenderers || {};
  const filePack = fileCfg.packRenderers || {};
  const fileCoord = fileCfg.coordinator || {};

  // Precedence: built-in defaults < named profile defaults < config file < env < explicit CLI flags
  const workerIsolation = pick(cli.workerIsolation, env.MILLWRIGHT_WORKER_ISOLATION || undefined, fileCfg.workerIsolation, profileCfg.workerIsolation, 'virtual');
  const nodeHosts = pick(cli.nodeHosts, env.MILLWRIGHT_NODE_HOSTS || undefined, fileCfg.nodeHosts, profileCfg.nodeHosts, '1');
  const browserRootsArg = pick(cli.browserRootsArg, env.MILLWRIGHT_BROWSER_ROOTS || undefined, fileCfg.browserRoots, profileCfg.browserRoots, 'auto');
  const strictIsolation = pick(cli.strictIsolation, parseBoolEnv(env.MILLWRIGHT_STRICT_ISOLATION), fileCfg.strictIsolation, profileCfg.strictIsolation, false);
  const adaptive = pick(cli.adaptive, parseBoolEnv(env.MILLWRIGHT_ADAPTIVE), fileCfg.adaptive, profileCfg.adaptive, false);
  const schedVerify = pick(cli.schedVerify, parseBoolEnv(env.MILLWRIGHT_SCHED_VERIFY), fileCfg.schedVerify, profileCfg.schedVerify, adaptive);
  const assetCache = pick(cli.assetCache, parseBoolEnv(env.MILLWRIGHT_ASSET_CACHE), fileCfg.assetCache, profileCfg.assetCache, false);
  const warmContexts = pick(cli.warmContexts, parseBoolEnv(env.MILLWRIGHT_WARM_CONTEXTS), fileCfg.warmContexts, profileCfg.warmContexts, true);
  const fastHeadless = pick(cli.fastHeadless, parseBoolEnv(env.MILLWRIGHT_FAST_HEADLESS), fileCfg.fastHeadless, profileCfg.fastHeadless, false);
  const lazyPaint = pick(cli.lazyPaint, parseBoolEnv(env.MILLWRIGHT_LAZY_PAINT), fileCfg.lazyPaint, profileCfg.lazyPaint, false);
  const v8CodeCache = pick(cli.v8CodeCache, parseBoolEnv(env.MILLWRIGHT_V8_CODE_CACHE), fileCfg.v8CodeCache, profileCfg.v8CodeCache, false);
  const packRenderers = pick(cli.packRenderers, parseBoolEnv(env.MILLWRIGHT_PACK_RENDERERS), filePack.enabled, profilePack.enabled, false);
  const rendererLimit = pick(cli.rendererLimit, env.MILLWRIGHT_RENDERER_LIMIT || undefined, filePack.rendererLimit, profilePack.rendererLimit, '');
  const packOriginMode = pick(cli.packOriginMode, env.MILLWRIGHT_PACK_ORIGIN_MODE || undefined, filePack.originMode, profilePack.originMode, 'passthrough');
  const packHostInvariantAssets = pick(cli.packHostInvariantAssets, parseBoolEnv(env.MILLWRIGHT_PACK_HOST_INVARIANT_ASSETS), filePack.hostInvariantAssets, profilePack.hostInvariantAssets, false);
  const timewarp = pick(cli.timewarp, env.MILLWRIGHT_TIMEWARP || undefined, fileCfg.timewarp, profileCfg.timewarp, '');
  const coordinatorUrl = pick(cli.coordinatorUrl, env.MILLWRIGHT_COORDINATOR_URL || undefined, fileCoord.url, '');
  const runId = pick(cli.runId, env.MILLWRIGHT_RUN_ID || undefined, fileCoord.runId, '');
  const runnerId = pick(cli.runnerId, env.MILLWRIGHT_RUNNER_ID || undefined, fileCoord.runnerId, '');
  const authToken = pick(cli.authToken, env.MILLWRIGHT_COORD_TOKEN || undefined, fileCoord.authToken, '');
  const waitForReclaim = pick(cli.waitForReclaim, parseBoolEnv(env.MILLWRIGHT_WAIT_FOR_RECLAIM), fileCoord.waitForReclaim, false);
  const printBudget = Boolean(cli.printBudget);

  if (!['virtual', 'thread', 'process'].includes(workerIsolation)) {
    throw new Error(`Invalid --worker-isolation="${workerIsolation}" (expected "virtual", "thread", or "process")`);
  }
  if (nodeHosts !== 'auto') {
    const parsedHosts = Number(nodeHosts);
    if (!Number.isInteger(parsedHosts) || parsedHosts < 1 || parsedHosts > 32) {
      throw new Error(`Invalid --node-hosts="${nodeHosts}" (expected "auto" or integer 1..32)`);
    }
  }
  if (!['passthrough', 'rewrite'].includes(packOriginMode)) {
    throw new Error(`Invalid --pack-origin-mode="${packOriginMode}" (expected "passthrough" or "rewrite")`);
  }

  const packConfig = {
    originMode: packOriginMode,
    hostInvariantAssets: Boolean(packHostInvariantAssets),
    origins: { ...(profilePack.origins || {}), ...(filePack.origins || {}) },
    isolateTests: filePack.isolateTests !== undefined
      ? filePack.isolateTests
      : (profilePack.isolateTests || []),
  };

  return {
    configPath,
    profile,
    workerIsolation,
    nodeHosts: String(nodeHosts),
    browserRootsArg,
    strictIsolation,
    adaptive,
    schedVerify: adaptive ? true : schedVerify,
    assetCache,
    warmContexts,
    fastHeadless,
    lazyPaint,
    v8CodeCache,
    packV8cc: pick(cli.packV8cc, parseBoolEnv(env.MILLWRIGHT_PACK_V8CC), fileCfg.packV8cc, false),
    packRenderers,
    rendererLimit,
    packOriginMode,
    packHostInvariantAssets: Boolean(packHostInvariantAssets),
    packConfig,
    timewarp,
    coordinatorUrl,
    runId,
    runnerId,
    authToken,
    waitForReclaim,
    printBudget,
    passthrough,
  };
}

function parsePackConfigFromEnv(env = process.env) {
  /** @type {PackConfig} */
  let base = {
    originMode: 'passthrough',
    hostInvariantAssets: false,
    origins: {},
    isolateTests: [],
  };
  if (env.MILLWRIGHT_PACK_CONFIG) {
    try {
      const parsed = JSON.parse(env.MILLWRIGHT_PACK_CONFIG);
      if (parsed && typeof parsed === 'object') {
        base = {
          originMode: parsed.originMode === 'rewrite' ? 'rewrite' : 'passthrough',
          hostInvariantAssets: Boolean(parsed.hostInvariantAssets),
          origins: parsed.origins && typeof parsed.origins === 'object' ? parsed.origins : {},
          isolateTests: Array.isArray(parsed.isolateTests) ? parsed.isolateTests : [],
        };
      }
    } catch {}
  }
  if (env.MILLWRIGHT_PACK_ORIGIN_MODE === 'rewrite' || env.MILLWRIGHT_PACK_ORIGIN_MODE === 'passthrough') {
    base.originMode = env.MILLWRIGHT_PACK_ORIGIN_MODE;
  }
  const envInvariant = parseBoolEnv(env.MILLWRIGHT_PACK_HOST_INVARIANT_ASSETS);
  if (envInvariant !== undefined) {
    base.hostInvariantAssets = envInvariant;
  }
  return base;
}

module.exports = {
  DEFAULT_CONFIG_FILENAMES,
  validateAndNormalizeConfig,
  findConfigFile,
  loadConfigFile,
  parseCliOverrides,
  resolveMillwrightOptions,
  parsePackConfigFromEnv,
};

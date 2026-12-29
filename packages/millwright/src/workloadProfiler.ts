import type { JSONReport, JSONReportSuite, JSONReportTestResult } from '@playwright/test/reporter';
import type { FileConfig, OriginMode, Probe, Profile, WorkerIsolation } from './types/contracts.js';

interface ProfileOptions {
  autotune?: boolean;
  sampleTests?: number;
  budget?: { effectiveCpus: number; effectiveMemGiB: number };
  cwd?: string;
  playwrightArgs?: string[];
  sampleWorkers?: number;
  staticOnly?: boolean;
  writeConfigPath?: string | null;
  millwrightBin?: string;
  env?: NodeJS.ProcessEnv;
}
interface MeasurementOptions extends Required<Pick<ProfileOptions, 'cwd' | 'playwrightArgs' | 'sampleWorkers' | 'millwrightBin'>> {
  flags?: string[];
  includeTestDetails?: boolean;
  workerIsolation: WorkerIsolation;
  env?: NodeJS.ProcessEnv;
}
interface OriginProbe {
  probed: boolean;
  targetUrl: string;
  probeHost: string | null;
  statusCode: number | null;
  detectedOriginMode: OriginMode;
  reason: string;
}
interface CoordinatorProbe {
  cpuSec: number;
  elP50Ms: number;
  elP95Ms: number;
  elP99Ms: number;
  elMaxMs: number;
  assetCacheStats?: ReturnType<typeof import('./assetCache').sharedAssetProxy.stats>;
}
type BaseConfig = ReturnType<typeof resolveBaseConfig> | undefined;
interface AuditInput {
  cwd: string;
  configPath: string | null;
  configSource: string;
  baseConfig: BaseConfig;
  scanRoot: string;
  specFiles: string[];
  setupFiles: string[];
  reportedTestDirs?: string[];
  reportedBaseUrls?: string[];
  assetCache?: Pick<NonNullable<CoordinatorProbe['assetCacheStats']>, 'hits' | 'misses' | 'bypassed' | 'tunnels'> | null;
  scopedToExecuted?: boolean;
}
type Audit = ReturnType<typeof buildCompatibilityAudit>;
type Sample = Awaited<ReturnType<typeof runSampleMeasurement>>;
type TestRecord = { title: string; file: string; durationMs: number; status: string };
type WithBaseUrl = { use?: { baseURL?: string } };
type Report = Omit<JSONReport, 'config'> & {
  config: WithBaseUrl & {
    configFile?: string;
    rootDir?: string;
    projects?: (JSONReport['config']['projects'][number] & WithBaseUrl)[];
  };
};

// Compatibility & Concurrency-Density Workload Profiler (`millwright profile`).
//
// Audits Playwright config + spec files statically for Millwright mode compatibility,
// optionally runs a lightweight instrumented sample execution to measure whole-tree PSS,
// per-worker memory footprint, I/O-wait vs CPU ratio, coordinator event-loop lag, HTTP asset
// cacheability, and test duration skew, then recommends a validated `millwright.config.json`
// optimized for safe concurrency density (tests/min/GiB) and CI fleet tail elimination.

import { spawn } from 'node:child_process';
import fs = require('node:fs');
import http = require('node:http');
import os = require('node:os');
import path = require('node:path');

import { validateAndNormalizeConfig } from './configLoader.js';
import { runAutotune, formatAutotune } from './autotuner.js';

const CLK_TCK = 100; // Linux USER_HZ
const SAMPLE_INTERVAL_MS = 200;
const FIXED_BASELINE_MIB = 160;
const MIN_MIB_PER_WORKER = 15;

const STANDARD_PW_CONFIGS = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'runs',
  'test-results',
  'playwright-report',
  '.next',
  'dist',
  'build',
  'coverage',
]);

const SPEC_FILE_RE = /\.(spec|test)\.[cm]?[jt]sx?$/i;
const SETUP_FILE_RE = /\.setup\.[cm]?[jt]sx?$/i;

const NON_PACKABLE_PATTERNS = [
  { id: 'webauthn', label: 'WebAuthn/Passkeys', re: /\b(VirtualAuthenticator|addVirtualAuthenticator|navigator\.credentials|webauthn)\b/i },
  { id: 'storageState', label: 'storageState', re: /\bstorageState\s*:|\.\s*storageState\s*\(/ },
  { id: 'recordVideo', label: 'recordVideo', re: /\brecordVideo\s*:|\bvideo\s*:\s*['"](?:on|retain-on-failure|on-first-retry)['"]/ },
  { id: 'recordHar', label: 'recordHar', re: /\brecordHar\s*:|\brouteFromHAR\s*\(/ },
  { id: 'httpCredentials', label: 'httpCredentials', re: /\bhttpCredentials\s*:/ },
  { id: 'geolocation', label: 'geolocation', re: /\bgeolocation\s*:|\bsetGeolocation\s*\(/ },
  { id: 'permissions', label: 'permissions', re: /\b(?:grantPermissions|clearPermissions)\s*\(|\bpermissions\s*:\s*\[/ },
  { id: 'offline', label: 'offline: true', re: /\boffline\s*:\s*true\b|\bsetOffline\s*\(\s*true\s*\)/ },
  { id: 'extraHTTPHeaders', label: 'extraHTTPHeaders', re: /\bextraHTTPHeaders\s*:|\bsetExtraHTTPHeaders\s*\(/ },
  { id: 'trace:on', label: "trace: 'on'", re: /\btrace\s*:\s*['"]on['"]/ },
];

const CLOCK_PATTERNS = [
  { id: 'totp', re: /\btotp\b/i },
  { id: 'Date.now', re: /\bDate\.now\s*\(/ },
  { id: 'performance.now', re: /\bperformance\.now\s*\(/ },
  { id: 'setSystemTime', re: /\bsetSystemTime\s*\(/ },
  { id: 'clock.install', re: /\bclock\.install\s*\(/ },
];

const PROCESS_ROLES = ['coordinator', 'worker-host', 'browser', 'renderer', 'gpu', 'utility', 'other'];

function parseProfileCliArgs(argv: string[], defaultSampleWorkers = Math.min(4, Math.max(2, os.cpus().length || 2))) {
  let writeConfigPath = null;
  let jsonOutput = false;
  let sampleWorkers = defaultSampleWorkers;
  let staticOnly = false;
  let autotune = false;
  let sampleTests;
  const playwrightArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      playwrightArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--autotune') {
      autotune = true;
    } else if (arg === '--sample-tests' || arg.startsWith('--sample-tests=')) {
      sampleTests = Number(arg === '--sample-tests' ? argv[++i] : arg.slice('--sample-tests='.length));
      if (!Number.isSafeInteger(sampleTests) || sampleTests < 1)
        throw new Error('Expected a positive integer for --sample-tests');
    } else if (arg === '--static-only') {
      staticOnly = true;
    } else if (arg === '--write-config') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && !SPEC_FILE_RE.test(next)) {
        writeConfigPath = next;
        i++;
      } else {
        writeConfigPath = 'millwright.config.json';
      }
    } else if (arg.startsWith('--write-config=')) {
      const val = arg.slice('--write-config='.length).trim();
      writeConfigPath = val || 'millwright.config.json';
    } else if (arg.startsWith('--sample-workers=')) {
      const raw = arg.slice('--sample-workers='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`[millwright] Invalid --sample-workers="${raw}" (expected positive integer)`);
      }
      sampleWorkers = parsed;
    } else if (arg === '--sample-workers') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`[millwright] Invalid --sample-workers="${raw || ''}" (expected positive integer)`);
      }
      sampleWorkers = parsed;
    } else {
      playwrightArgs.push(arg);
    }
  }

  if (autotune && staticOnly) throw new Error('--autotune cannot run with --static-only');
  if (sampleTests && !autotune) throw new Error('--sample-tests requires --autotune');
  return {
    autotune,
    sampleTests,
    writeConfigPath,
    jsonOutput,
    sampleWorkers,
    staticOnly,
    playwrightArgs,
  };
}

function stripCommentLines(source: string) {
  return String(source || '')
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

function discoverPlaywrightConfig(cwd: string, playwrightArgs: string[] = []) {
  let explicit = null;
  for (let i = 0; i < playwrightArgs.length; i++) {
    const arg = playwrightArgs[i];
    if ((arg === '-c' || arg === '--config') && playwrightArgs[i + 1]) {
      explicit = path.resolve(cwd, playwrightArgs[i + 1]);
      break;
    }
    if (arg.startsWith('--config=')) {
      explicit = path.resolve(cwd, arg.slice('--config='.length));
      break;
    }
  }

  if (explicit) {
    if (fs.existsSync(explicit)) {
      const st = fs.statSync(explicit);
      if (st.isDirectory()) {
        for (const name of STANDARD_PW_CONFIGS) {
          const candidate = path.join(explicit, name);
          if (fs.existsSync(candidate))
            return candidate;
        }
        return null;
      }
      return explicit;
    }
    return null;
  }

  for (const name of STANDARD_PW_CONFIGS) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate))
      return candidate;
  }
  return null;
}

const RELATIVE_CONFIG_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.cjs'];

function resolveRelativeImportFile(fromFilePath: string, specifier: string) {
  if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../')))
    return null;
  const fromResolved = path.resolve(fromFilePath);
  const base = path.resolve(path.dirname(fromResolved), specifier);
  const candidates = [base];
  if (/\.[cm]?js$/i.test(base)) {
    const stem = base.replace(/\.[cm]?js$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.mts`);
  }
  for (const ext of RELATIVE_CONFIG_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
  }
  for (const ext of RELATIVE_CONFIG_EXTENSIONS) {
    candidates.push(path.join(base, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (path.resolve(candidate) === fromResolved)
      continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
        return candidate;
    } catch {}
  }
  return null;
}

function resolveBaseConfig(configPath: string | null, configSource: string) {
  if (!configPath || !configSource)
    return null;
  const clean = stripCommentLines(configSource);
  const specifiers = [];
  const importExportRe = /\b(?:import|export)\s+[^;\n]*?\bfrom\s*['"`](\.\.?\/[^'"`]+)['"`]/g;
  const requireRe = /\brequire\s*\(\s*['"`](\.\.?\/[^'"`]+)['"`]\s*\)/g;

  let m;
  while ((m = importExportRe.exec(clean)) !== null) specifiers.push(m[1]);
  while ((m = requireRe.exec(clean)) !== null) specifiers.push(m[1]);

  const seen = new Set<string>();
  const candidates = [];
  for (const spec of specifiers) {
    const resolved = resolveRelativeImportFile(configPath, spec);
    if (!resolved || seen.has(resolved))
      continue;
    seen.add(resolved);
    try {
      const source = fs.readFileSync(resolved, 'utf8');
      candidates.push({ path: resolved, source });
    } catch {}
  }

  if (candidates.length === 0)
    return null;

  // Prefer a candidate that clearly looks like a Playwright config
  for (const cand of candidates) {
    const cClean = stripCommentLines(cand.source);
    if (
      /\bdefineConfig\b/.test(cClean) ||
      /\btestDir\s*:/.test(cClean) ||
      /\bbaseURL\s*:/.test(cClean) ||
      /config/i.test(path.basename(cand.path))
    ) {
      return cand;
    }
  }
  return candidates[0];
}

function extractTestDirFromSource(configDir: string, configSource: string) {
  if (!configSource)
    return null;
  const clean = stripCommentLines(configSource);
  const joinMatch = clean.match(
    /\btestDir\s*:\s*path\.(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname)\s*,\s*['"`]([^'"`]+)['"`]\s*\)/,
  );
  if (joinMatch) {
    const resolved = path.resolve(configDir, joinMatch[1]);
    if (fs.existsSync(resolved))
      return resolved;
  }
  const strMatch = clean.match(/\btestDir\s*:\s*['"`]([^'"`]+)['"`]/);
  if (strMatch) {
    const resolved = path.resolve(configDir, strMatch[1]);
    if (fs.existsSync(resolved))
      return resolved;
  }
  return null;
}

function extractBaseUrlFromSource(configSource: string) {
  if (!configSource)
    return null;
  const clean = stripCommentLines(configSource);
  const direct = clean.match(/\bbaseURL\s*:\s*['"`](https?:\/\/[^'"`\s$]+)['"`]/i);
  if (direct)
    return direct[1];
  const fallback = clean.match(/\bbaseURL\s*:[^\n,};]*?['"`](https?:\/\/[^'"`\s$]+)['"`]/i);
  if (fallback)
    return fallback[1];
  return null;
}

function resolveScanRoot(cwd: string, configPath: string | null, configSource: string, baseConfig: BaseConfig = undefined) {
  if (!configPath)
    return cwd;
  const configDir = path.dirname(configPath);
  if (!configSource)
    return configDir;

  const direct = extractTestDirFromSource(configDir, configSource);
  if (direct)
    return direct;

  const base = baseConfig !== undefined ? baseConfig : resolveBaseConfig(configPath, configSource);
  if (base && base.source) {
    const fromBaseDir = extractTestDirFromSource(path.dirname(base.path), base.source);
    if (fromBaseDir)
      return fromBaseDir;
    const fromConfigDir = extractTestDirFromSource(configDir, base.source);
    if (fromConfigDir)
      return fromConfigDir;
  }
  return configDir;
}

function walkSuiteFiles(rootDir: string) {
  const specFiles: string[] = [];
  const setupFiles: string[] = [];

  function visit(dir: string) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (EXCLUDED_DIRS.has(ent.name))
          continue;
        visit(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        if (SPEC_FILE_RE.test(ent.name)) {
          specFiles.push(full);
        } else if (SETUP_FILE_RE.test(ent.name)) {
          setupFiles.push(full);
        }
      }
    }
  }

  visit(rootDir);
  specFiles.sort();
  setupFiles.sort();
  return { specFiles, setupFiles };
}

function scanSourceText(source: string) {
  const clean = stripCommentLines(source);
  const processChdir = /\bprocess\.chdir\s*\(/.test(clean);
  const hasHttps = /https:\/\/[^\s'"`)]+/i.test(clean);
  const hasHttp = /http:\/\/[^\s'"`)]+/i.test(clean);

  const nonPackableReasons = [];
  for (const pat of NON_PACKABLE_PATTERNS) {
    if (pat.re.test(clean))
      nonPackableReasons.push(pat.id);
  }

  const clockReasons = [];
  for (const pat of CLOCK_PATTERNS) {
    if (pat.re.test(clean))
      clockReasons.push(pat.id);
  }

  return {
    processChdir,
    hasHttps,
    hasHttp,
    nonPackableReasons,
    clockReasons,
  };
}

function mergeConfigScans(configSource: string, baseConfigSource: string) {
  const empty = {
    processChdir: false,
    hasHttps: false,
    hasHttp: false,
    nonPackableReasons: [],
    clockReasons: [],
  };
  const ownScan = configSource ? scanSourceText(configSource) : empty;
  const baseScan = baseConfigSource ? scanSourceText(baseConfigSource) : empty;

  const cleanWrapper = stripCommentLines(configSource || '');
  const cancelledReasons = new Set<string>();
  if (/\btrace\s*:\s*['"](?:off|retain-on-failure|on-first-retry)['"]/.test(cleanWrapper)) {
    cancelledReasons.add('trace:on');
  }
  if (/\bvideo\s*:\s*['"]off['"]/.test(cleanWrapper)) {
    cancelledReasons.add('recordVideo');
  }
  if (/\bstorageState\s*:\s*(?:undefined|null)\b/.test(cleanWrapper)) {
    cancelledReasons.add('storageState');
  }
  if (/\boffline\s*:\s*false\b/.test(cleanWrapper)) {
    cancelledReasons.add('offline');
  }

  const mergedReasons = new Set(ownScan.nonPackableReasons);
  for (const r of baseScan.nonPackableReasons) {
    if (!cancelledReasons.has(r))
      mergedReasons.add(r);
  }

  const ownBaseUrl = extractBaseUrlFromSource(configSource);
  const baseBaseUrl = extractBaseUrlFromSource(baseConfigSource);
  const resolvedBaseUrl = ownBaseUrl || baseBaseUrl || null;

  return {
    ownScan,
    baseScan,
    processChdir: ownScan.processChdir || baseScan.processChdir,
    hasHttp: ownScan.hasHttp || baseScan.hasHttp,
    hasHttps: ownScan.hasHttps || (baseScan.hasHttps && !(ownBaseUrl && /^http:\/\//i.test(ownBaseUrl))),
    nonPackableReasons: Array.from(mergedReasons),
    resolvedBaseUrl,
  };
}

function buildCompatibilityAudit({
  cwd,
  configPath,
  configSource,
  baseConfig,
  scanRoot,
  specFiles,
  setupFiles,
  reportedTestDirs = [],
  reportedBaseUrls = [],
  assetCache = null,
  scopedToExecuted = false,
}: AuditInput) {
  const rel = (p: string) => path.relative(cwd, p) || path.basename(p);
  const configMerged = mergeConfigScans(configSource, baseConfig?.source || '');

  const processChdirFiles = [];
  const httpsFiles = [];
  const fileFindings = [];
  const nonPackableFiles = [];
  const clockSensitiveFiles = [];
  const isolateSet = new Set<string>();

  if (configPath && configMerged.ownScan.processChdir)
    processChdirFiles.push(rel(configPath));
  if (baseConfig && configMerged.baseScan.processChdir)
    processChdirFiles.push(rel(baseConfig.path));
  if (configPath && configMerged.ownScan.hasHttps)
    httpsFiles.push(rel(configPath));
  if (baseConfig && configMerged.baseScan.hasHttps && configMerged.hasHttps)
    httpsFiles.push(rel(baseConfig.path));

  let hasHttpUrls = configMerged.hasHttp;
  let hasHttpsUrls = configMerged.hasHttps;

  const specSet = new Set(specFiles);
  for (const filePath of [...specFiles, ...setupFiles]) {
    let src = '';
    try {
      src = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const scan = scanSourceText(src);
    const isSpec = specSet.has(filePath);
    const relPath = rel(filePath);
    const baseName = path.basename(filePath);

    if (scan.hasHttp) hasHttpUrls = true;
    if (scan.hasHttps) {
      hasHttpsUrls = true;
      httpsFiles.push(relPath);
    }
    if (scan.processChdir) {
      processChdirFiles.push(relPath);
    }
    if (scan.clockReasons.length > 0) {
      clockSensitiveFiles.push({ file: relPath, basename: baseName, reasons: scan.clockReasons });
    }
    if (isSpec) {
      fileFindings.push({
        file: relPath,
        basename: baseName,
        processChdir: scan.processChdir,
        hasHttps: scan.hasHttps,
        hasHttp: scan.hasHttp,
        nonPackableReasons: scan.nonPackableReasons,
        clockReasons: scan.clockReasons,
      });
      if (scan.nonPackableReasons.length > 0) {
        nonPackableFiles.push({
          file: relPath,
          basename: baseName,
          reasons: scan.nonPackableReasons,
        });
        isolateSet.add(baseName);
      }
    }
  }

  const baseUrlSet = new Set<string>();
  for (const u of reportedBaseUrls) {
    if (typeof u === 'string' && /^https?:\/\//i.test(u))
      baseUrlSet.add(u);
  }
  if (configMerged.resolvedBaseUrl) {
    baseUrlSet.add(configMerged.resolvedBaseUrl);
  }
  const baseUrls = Array.from(baseUrlSet);

  let sawHttp = false;
  let sawHttps = false;
  for (const u of baseUrls) {
    if (/^http:\/\//i.test(u)) sawHttp = true;
    else if (/^https:\/\//i.test(u)) sawHttps = true;
  }
  // The proxy also sees browser background traffic and third-party assets.
  // Only infer the target from aggregate counts when no base URL is known.
  if (!baseUrls.length && assetCache) {
    if ((assetCache.hits || 0) + (assetCache.misses || 0) + (assetCache.bypassed || 0) > 0) {
      sawHttp = true;
    }
    if ((assetCache.tunnels || 0) > 0) {
      sawHttps = true;
    }
  }
  if (!sawHttp && !sawHttps) {
    if (hasHttpUrls) sawHttp = true;
    if (hasHttpsUrls) sawHttps = true;
  }

  let targetProtocol = 'unknown';
  if (sawHttp && sawHttps) targetProtocol = 'mixed';
  else if (sawHttp) targetProtocol = 'http';
  else if (sawHttps) targetProtocol = 'https';

  const baseUrlProtocol = targetProtocol;

  const specFilesCount = specFiles.length;
  const packableFilesCount = Math.max(0, specFilesCount - nonPackableFiles.length);
  const packableFilePct = specFilesCount > 0
    ? Math.round((packableFilesCount / specFilesCount) * 100)
    : 100;

  const configBlocksPacking = configMerged.nonPackableReasons.length > 0;
  const effectivePackablePct = configBlocksPacking ? 0 : packableFilePct;
  const isolateTests = Array.from(isolateSet).sort();
  const hasProcessChdir = processChdirFiles.length > 0;

  const notes = [];
  if (baseConfig) {
    notes.push(`Resolved wrapper config base: ${rel(baseConfig.path)} (inherited testDir/baseURL/options where not overridden).`);
  }
  if (scopedToExecuted) {
    notes.push(`Scoped compatibility audit to ${specFilesCount} spec file(s) actually executed in Playwright's JSON report.`);
  }
  if (hasProcessChdir) {
    notes.push(`process.chdir() detected in ${processChdirFiles.join(', ')} — virtual workers disallow CWD mutation; use profile "compat" (workerIsolation: "process").`);
  } else {
    notes.push('No process.chdir() calls detected — safe for virtual workers (workerIsolation: "virtual").');
  }
  if (targetProtocol === 'https' || targetProtocol === 'mixed') {
    notes.push('HTTPS traffic uses a CONNECT tunnel unless --pack-renderers assigns a local TLS alias.');
  }
  if (configMerged.nonPackableReasons.length > 0) {
    notes.push(`Playwright config defines project/global non-packable options (${configMerged.nonPackableReasons.join(', ')}) — packed renderers would fall back to native contexts for affected projects.`);
  }
  if (isolateTests.length > 0) {
    notes.push(`Detected ${isolateTests.length} non-packable spec file(s) (${isolateTests.join(', ')}) — auto-populated packRenderers.isolateTests for native context fallback.`);
  }
  if (clockSensitiveFiles.length > 0) {
    const reasons = Array.from(new Set(clockSensitiveFiles.flatMap((f) => f.reasons))).join(', ');
    notes.push(`Clock/duration assertions detected (${reasons}) in ${clockSensitiveFiles.length} file(s) — keeping timewarp: false by default to preserve real-time/TOTP semantics.`);
  } else {
    notes.push('timewarp stays false by default (opt-in only for suites without real-time/TOTP assertions).');
  }

  return {
    configPath: configPath ? rel(configPath) : null,
    baseConfigPath: baseConfig ? rel(baseConfig.path) : null,
    scanRoot: typeof scanRoot === 'string' ? (path.isAbsolute(scanRoot) ? rel(scanRoot) : scanRoot) : rel(cwd),
    reportedTestDirs: reportedTestDirs.map((d) => rel(d)),
    baseUrls,
    scopedToExecuted,
    specFilesCount,
    setupFilesCount: setupFiles.length,
    hasProcessChdir,
    processChdirFiles,
    targetProtocol,
    baseUrlProtocol,
    detectedOriginMode: targetProtocol === 'https' ? 'rewrite' : 'passthrough',
    originModeProbe: null as OriginProbe | null,
    hasHttpUrls,
    hasHttpsUrls,
    httpsFiles,
    configNonPackableReasons: configMerged.nonPackableReasons,
    fileFindings,
    nonPackableFiles,
    isolateTests,
    packableFilesCount,
    packableFilePct,
    effectivePackablePct,
    clockSensitiveFiles,
    notes,
  };
}

function loadConfigAndBase(cwd: string, playwrightArgs: string[] = [], overrideConfigPath: string | null = null) {
  const configPath = overrideConfigPath && fs.existsSync(overrideConfigPath)
    ? overrideConfigPath
    : discoverPlaywrightConfig(cwd, playwrightArgs);
  let configSource = '';
  if (configPath) {
    try {
      configSource = fs.readFileSync(configPath, 'utf8');
    } catch {}
  }
  const baseConfig = resolveBaseConfig(configPath, configSource);
  return { configPath, configSource, baseConfig };
}

function auditSuiteCompatibility(cwd = process.cwd(), playwrightArgs: string[] = []) {
  const { configPath, configSource, baseConfig } = loadConfigAndBase(cwd, playwrightArgs);
  const scanRoot = resolveScanRoot(cwd, configPath, configSource, baseConfig);
  const { specFiles, setupFiles } = walkSuiteFiles(scanRoot);

  return buildCompatibilityAudit({
    cwd,
    configPath,
    configSource,
    baseConfig,
    scanRoot,
    specFiles,
    setupFiles,
  });
}

function rescopeAuditWithSample(staticAudit: Audit, sample: Sample | null, cwd: string, playwrightArgs: string[] = []) {
  if (!sample || !sample.reportParsed)
    return staticAudit;

  const { configPath, configSource, baseConfig } = loadConfigAndBase(
    cwd,
    playwrightArgs,
    sample.reportedConfigFile || null,
  );

  const executedFiles = Array.isArray(sample.executedSpecFiles) ? sample.executedSpecFiles : [];
  let specFiles: string[] = [];
  let setupFiles: string[] = [];
  let scopedToExecuted = false;
  let scanRoot = sample.reportedTestDirs?.length === 1
    ? sample.reportedTestDirs[0]
    : (sample.reportedRootDir || resolveScanRoot(cwd, configPath, configSource, baseConfig));

  if (executedFiles.length > 0) {
    scopedToExecuted = true;
    for (const f of executedFiles) {
      const bn = path.basename(f);
      if (SETUP_FILE_RE.test(bn) && !SPEC_FILE_RE.test(bn)) {
        setupFiles.push(f);
      } else {
        specFiles.push(f);
      }
    }
    specFiles.sort();
    setupFiles.sort();
  } else {
    const walked = walkSuiteFiles(scanRoot);
    specFiles = walked.specFiles;
    setupFiles = walked.setupFiles;
  }

  return buildCompatibilityAudit({
    cwd,
    configPath,
    configSource,
    baseConfig,
    scanRoot,
    specFiles,
    setupFiles,
    reportedTestDirs: sample.reportedTestDirs || [],
    reportedBaseUrls: sample.reportedBaseUrls || [],
    assetCache: sample.assetCache || null,
    scopedToExecuted,
  });
}

function classifyCmdline(cmd: string) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes('millwright.mjs')) return 'coordinator';
  if (trimmed.includes('workerHostEntry.js')) return 'worker-host';
  if (trimmed.includes('type=renderer')) return 'renderer';
  if (trimmed.includes('type=gpu-process')) return 'gpu';
  if (trimmed.includes('type=utility') || trimmed.includes('type=zygote')) return 'utility';
  if (trimmed.includes('headless') || trimmed.includes('chrome')) return 'browser';
  return 'other';
}

class ProcessTreeTracker {
  rootPid;
  pidInfo;
  knownTreePids;
  peakPssMiB;
  peakProcs;
  peakRendererProcs;
  peakPssRoleMiB;
  sampleCount;

  constructor(rootPid: number) {
    this.rootPid = rootPid;
    this.pidInfo = new Map<number, { role: string | null; cpuSec: number }>();
    this.knownTreePids = new Set([rootPid]);
    this.peakPssMiB = 0;
    this.peakProcs = 0;
    this.peakRendererProcs = 0;
    this.peakPssRoleMiB = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));
    this.sampleCount = 0;
  }

  sample() {
    this.sampleCount++;
    let entries;
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return;
    }

    const children = new Map<number, number[]>();
    const statMap = new Map<number, { ppid: number; pgrp: number; cpuSec: number }>();

    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = st.lastIndexOf(')');
        if (rp < 0) continue;
        const fields = st.slice(rp + 2).split(' ');
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        const utime = Number(fields[11]);
        const stime = Number(fields[12]);
        const cpuSec = (utime + stime) / CLK_TCK;
        statMap.set(pid, { ppid, pgrp, cpuSec });
        if (!children.has(ppid)) children.set(ppid, []);
        children.get(ppid)!.push(pid);
      } catch {
        // Exited mid-scan
      }
    }

    const q: number[] = [];
    const aliveTree = new Set<number>();
    const enqueue = (p: number) => {
      if (statMap.has(p) && !aliveTree.has(p)) {
        aliveTree.add(p);
        q.push(p);
      }
    };

    enqueue(this.rootPid);
    for (const p of this.knownTreePids) enqueue(p);
    for (const [p, st] of statMap.entries()) {
      if (st.pgrp === this.rootPid) enqueue(p);
    }
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const c of children.get(cur) || []) enqueue(c);
    }

    let totalPssKb = 0;
    const liveRolePssKb = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));
    const liveRoleCounts = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));

    for (const pid of aliveTree) {
      this.knownTreePids.add(pid);
      let info = this.pidInfo.get(pid);
      if (!info) {
        info = { role: null, cpuSec: 0 };
        this.pidInfo.set(pid, info);
      }
      if (info.role === null) {
        try {
          const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
          const detected = classifyCmdline(rawCmd);
          if (detected !== null) info.role = detected;
        } catch {}
      }
      const st = statMap.get(pid);
      if (st && st.cpuSec > info.cpuSec) {
        info.cpuSec = st.cpuSec;
      }

      const role = info.role || 'other';
      liveRoleCounts[role]++;

      let pssKb = 0;
      try {
        const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const m = rollup.match(/^Pss:\s+(\d+)/m);
        if (m) pssKb = Number(m[1]);
      } catch {}
      totalPssKb += pssKb;
      liveRolePssKb[role] += pssKb;
    }

    const totalPssMiB = Math.round(totalPssKb / 1024);
    if (totalPssMiB > this.peakPssMiB) {
      this.peakPssMiB = totalPssMiB;
      for (const r of PROCESS_ROLES) {
        this.peakPssRoleMiB[r] = Math.round(liveRolePssKb[r] / 1024);
      }
    }
    if (aliveTree.size > this.peakProcs) this.peakProcs = aliveTree.size;
    if (liveRoleCounts.renderer > this.peakRendererProcs) {
      this.peakRendererProcs = liveRoleCounts.renderer;
    }
  }

  finalize() {
    const cpuByRoleSec = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));
    for (const info of this.pidInfo.values()) {
      const role = info.role || 'other';
      cpuByRoleSec[role] += info.cpuSec;
    }
    const coordinatorCpuSec = Number((cpuByRoleSec.coordinator + cpuByRoleSec['worker-host']).toFixed(2));
    const chromiumCpuSec = Number(
      (cpuByRoleSec.browser + cpuByRoleSec.renderer + cpuByRoleSec.gpu + cpuByRoleSec.utility).toFixed(2),
    );
    const totalCpuSec = Number(Object.values(cpuByRoleSec).reduce((a, b) => a + b, 0).toFixed(2));

    return {
      sampleCount: this.sampleCount,
      peakPssMiB: this.peakPssMiB,
      peakProcs: this.peakProcs,
      peakRendererProcs: this.peakRendererProcs,
      peakPssRoleMiB: { ...this.peakPssRoleMiB },
      coordinatorCpuSec,
      chromiumCpuSec,
      totalCpuSec,
    };
  }
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function stripAnsi(str: string) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function firstErrorLine(rawText: string, fallback = 'Test failed') {
  const clean = stripAnsi(rawText || '');
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
    }
  }
  return fallback;
}

function extractResultErrorLine(result: JSONReportTestResult | undefined, status: string) {
  const raw = result?.error?.message
    || result?.errors?.[0]?.message
    || result?.error?.value
    || result?.error?.stack
    || '';
  const fallback = status === 'timedOut' ? 'Test timed out' : 'Test failed';
  return firstErrorLine(raw, fallback);
}

function resolveReportedSpecFile(rawFile: string, { rootDir, projectTestDir, allTestDirs, cwd }: { rootDir: string | null; projectTestDir: string | null; allTestDirs: string[]; cwd: string }) {
  if (!rawFile || typeof rawFile !== 'string')
    return null;
  const candidates = [];
  if (path.isAbsolute(rawFile)) {
    candidates.push(rawFile);
  } else {
    if (projectTestDir) candidates.push(path.resolve(projectTestDir, rawFile));
    if (rootDir) candidates.push(path.resolve(rootDir, rawFile));
    for (const td of allTestDirs) candidates.push(path.resolve(td, rawFile));
    if (cwd) candidates.push(path.resolve(cwd, rawFile));
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile())
        return c;
    } catch {}
  }
  return null;
}

function parsePlaywrightJsonReport(rawStdout: string, cwd = process.cwd(), strict = false) {
  const empty = {
    parsed: false,
    testList: [],
    testsTotal: 0,
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
    durationsMs: [],
    sumTestWallMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    maxMs: 0,
    durationSkew: 1,
    slowestTests: [],
    failedTests: [],
    runErrors: [],
    reportedConfigFile: null,
    reportedRootDir: null,
    reportedTestDirs: [],
    reportedBaseUrls: [],
    executedSpecFiles: [],
  };

  if (!rawStdout || typeof rawStdout !== 'string')
    return empty;

  let json: Report | null = null;
  try {
    json = JSON.parse(rawStdout);
  } catch {
    const configMarker = rawStdout.indexOf('{\n  "config":');
    const endIdx = rawStdout.lastIndexOf('}');
    if (configMarker >= 0 && endIdx > configMarker) {
      try {
        json = JSON.parse(rawStdout.slice(configMarker, endIdx + 1));
      } catch {}
    }
    if (!json) {
      const startIdx = rawStdout.indexOf('{');
      if (startIdx >= 0 && endIdx > startIdx) {
        try {
          json = JSON.parse(rawStdout.slice(startIdx, endIdx + 1));
        } catch {
          return empty;
        }
      }
    }
  }

  if (!json || !Array.isArray(json.suites))
    return empty;

  const reportedConfigFile = typeof json.config?.configFile === 'string' ? json.config.configFile : null;
  const reportedRootDir = typeof json.config?.rootDir === 'string' ? json.config.rootDir : null;
  const testDirSet = new Set<string>();
  const baseUrlSet = new Set<string>();
  const projectTestDirById = new Map<string, string>();
  const projectTestDirByName = new Map<string, string>();

  if (typeof json.config?.use?.baseURL === 'string' && json.config.use.baseURL) {
    baseUrlSet.add(json.config.use.baseURL);
  }
  if (Array.isArray(json.config?.projects)) {
    for (const proj of json.config.projects) {
      if (!proj || typeof proj !== 'object') continue;
      if (typeof proj.testDir === 'string' && proj.testDir) {
        testDirSet.add(proj.testDir);
        if (proj.id) projectTestDirById.set(proj.id, proj.testDir);
        if (proj.name) projectTestDirByName.set(proj.name, proj.testDir);
      }
      if (typeof proj.use?.baseURL === 'string' && proj.use.baseURL) {
        baseUrlSet.add(proj.use.baseURL);
      }
    }
  }
  const reportedTestDirs = Array.from(testDirSet);
  const reportedBaseUrls = Array.from(baseUrlSet);
  const executedSpecSet = new Set<string>();

  let testsTotal = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  let testsSkipped = 0;
  const testRecords: TestRecord[] = [];
  const testList: string[] = [];
  const failedTests: { title: string; file: string; status: string; error: string }[] = [];

  function walk(suite: JSONReportSuite, parentTitles: string[] = [], inheritedFile = '') {
    const suiteFile = suite.file || inheritedFile || '';
    const nextTitles = suite.title && suite.title !== suite.file
      ? [...parentTitles, suite.title]
      : parentTitles;

    for (const spec of suite.specs || []) {
      const rawSpecFile = spec.file || suiteFile;
      const specTitle = spec.title || '';
      const fullTitle = [...nextTitles, specTitle].filter(Boolean).join(' › ');

      for (const t of spec.tests || []) {
        testList.push(`[${t.projectName || ''}] › ${rawSpecFile} › ${fullTitle}`);
        testsTotal++;
        const projTestDir = projectTestDirById.get(t.projectId)
          || projectTestDirByName.get(t.projectName)
          || null;
        const resolvedFile = resolveReportedSpecFile(rawSpecFile, {
          rootDir: reportedRootDir,
          projectTestDir: projTestDir,
          allTestDirs: reportedTestDirs,
          cwd,
        });
        if (resolvedFile) executedSpecSet.add(resolvedFile);

        const results = Array.isArray(t.results) ? t.results : [];
        const finalRes = results[results.length - 1];
        const status = strict && (results.length !== 1 || !Number.isFinite(finalRes?.duration) || !finalRes?.status)
          ? 'failed' : finalRes?.status || t.status || 'unknown';
        if (status === 'passed' || status === 'expected') {
          testsPassed++;
        } else if (status === 'skipped') {
          testsSkipped++;
        } else {
          testsFailed++;
          failedTests.push({
            title: fullTitle || specTitle || '(untitled test)',
            file: rawSpecFile || '',
            status,
            error: extractResultErrorLine(finalRes, status),
          });
        }

        const durationMs = typeof finalRes?.duration === 'number' ? finalRes.duration : 0;
        testRecords.push({
          title: specTitle,
          file: rawSpecFile,
          durationMs,
          status,
        });
      }
    }
    for (const child of suite.suites || []) walk(child, nextTitles, suiteFile);
  }

  for (const s of json.suites) walk(s);

  const runErrors = Array.isArray(json.errors)
    ? json.errors.map((e) => firstErrorLine(e?.message || e?.value || e?.stack || String(e || ''), 'Run error'))
    : [];

  const durationsMs = testRecords
    .filter((r) => r.status !== 'skipped')
    .map((r) => r.durationMs)
    .sort((a, b) => a - b);

  const sumTestWallMs = Math.round(durationsMs.reduce((a, b) => a + b, 0));
  const p50Ms = percentile(durationsMs, 0.5);
  const p95Ms = percentile(durationsMs, 0.95);
  const maxMs = durationsMs.length > 0 ? Math.round(durationsMs[durationsMs.length - 1]) : 0;
  const durationSkew = durationsMs.length > 0
    ? Number((maxMs / Math.max(1, p50Ms)).toFixed(2))
    : 1;

  const slowestTests = [...testRecords]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 3)
    .map((t) => ({
      title: t.title,
      file: t.file,
      durationMs: Math.round(t.durationMs),
    }));

  return {
    parsed: true,
    testList,
    testsTotal,
    testsPassed,
    testsFailed,
    testsSkipped,
    durationsMs,
    sumTestWallMs,
    p50Ms,
    p95Ms,
    maxMs,
    durationSkew,
    slowestTests,
    failedTests,
    runErrors,
    reportedConfigFile,
    reportedRootDir,
    reportedTestDirs,
    reportedBaseUrls,
    executedSpecFiles: Array.from(executedSpecSet).sort(),
  };
}

function stripConflictingSampleArgs(playwrightArgs: string[]) {
  const out = [];
  let startIdx = 0;
  if (playwrightArgs[0] === 'test') {
    startIdx = 1;
  }
  for (let i = startIdx; i < playwrightArgs.length; i++) {
    const arg = playwrightArgs[i];
    if (arg === '--workers' || arg === '-j' || arg === '--reporter') {
      i++;
      continue;
    }
    if (arg.startsWith('--workers=') || arg.startsWith('--reporter=')) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function writeCoordinatorProbeScript(probeScriptPath: string) {
  fs.writeFileSync(
    probeScriptPath,
    `'use strict';
if (process.env.MILLWRIGHT_WORKER_HOST_ID !== undefined) return;
if (!process.argv.some((a) => String(a).includes('millwright.mjs'))) return;

const fs = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const outFile = process.env.MW_PROFILER_PROBE_OUT;
if (!outFile) return;

const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
const t0 = process.hrtime.bigint();
const c0 = process.cpuUsage();

process.on('exit', () => {
  try {
    h.disable();
    const c = process.cpuUsage(c0);
    const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
    let assetCacheStats = null;
    try {
      const assetCachePath = process.env.MW_PROFILER_ASSET_CACHE_PATH;
      if (assetCachePath && require.cache[assetCachePath]) {
        const mod = require.cache[assetCachePath].exports;
        if (mod && mod.sharedAssetProxy && typeof mod.sharedAssetProxy.stats === 'function') {
          assetCacheStats = mod.sharedAssetProxy.stats();
        }
      }
    } catch {}
    fs.writeFileSync(outFile, JSON.stringify({
      pid: process.pid,
      wallMs: Math.round(wallMs),
      userMs: Math.round(c.user / 1000),
      sysMs: Math.round(c.system / 1000),
      cpuSec: Number(((c.user + c.system) / 1e6).toFixed(3)),
      elP50Ms: Number((h.percentile(50) / 1e6).toFixed(2)),
      elP95Ms: Number((h.percentile(95) / 1e6).toFixed(2)),
      elP99Ms: Number((h.percentile(99) / 1e6).toFixed(2)),
      elMaxMs: Number((h.max / 1e6).toFixed(2)),
      assetCacheStats,
    }));
  } catch {}
});
`,
  );
}

// A renderer can be killed even if the coordinator survives. A shared
// cgroup can over-report kills, so conservatively reject that measurement.
function oomKillCount() {
  try {
    const group = fs.readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*)$/m)?.[1] || '/';
    const events = fs.readFileSync(path.join('/sys/fs/cgroup', group, 'memory.events'), 'utf8');
    return Number(events.match(/^oom_kill (\d+)/m)?.[1] || 0);
  } catch {
    return 0;
  }
}

async function runSampleMeasurement({
  flags = ['--asset-cache', '--lazy-paint'],
  includeTestDetails = false,
  cwd,
  playwrightArgs,
  sampleWorkers,
  workerIsolation,
  millwrightBin,
  env = process.env,
}: MeasurementOptions) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-profiler-'));
  const probeScriptPath = path.join(tmpDir, 'probe.cjs');
  const probeOutPath = path.join(tmpDir, 'probe.json');
  writeCoordinatorProbeScript(probeScriptPath);

  const samplePwArgs = stripConflictingSampleArgs(playwrightArgs);
  const initialKills = includeTestDetails ? oomKillCount() : 0;
  const nodeArgs = [
    '--require', probeScriptPath,
    millwrightBin,
    '--no-config',
    `--worker-isolation=${workerIsolation}`,
    ...flags,
    'test',
    ...samplePwArgs,
    `--workers=${sampleWorkers}`,
    '--reporter=json',
  ];

  const t0 = process.hrtime.bigint();
  let stdout = '';
  let stderr = '';
  let exitCode = 1;
  let tracker: ProcessTreeTracker | null = null;
  let interval = null;

  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (k.startsWith('MILLWRIGHT_') || k.startsWith('PLAYWRIGHT_JSON_OUTPUT_') || k === 'TEST_WORKER_INDEX' || k === 'TEST_PARALLEL_INDEX') {
      continue;
    }
    cleanEnv[k] = v;
  }

  try {
    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env: {
        ...cleanEnv,
        MW_PROFILER_PROBE_OUT: probeOutPath,
        MW_PROFILER_ASSET_CACHE_PATH: require.resolve('./assetCache.js'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    tracker = new ProcessTreeTracker(child.pid!);
    tracker.sample();
    interval = setInterval(() => {
      tracker!.sample();
    }, SAMPLE_INTERVAL_MS);
    interval.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    exitCode = await new Promise((resolve, reject) => {
      child.on('close', (code, signal) => resolve(code ?? (signal === 'SIGKILL' ? 137 : 1)));
      child.on('error', reject);
    });
  } finally {
    if (interval) clearInterval(interval);
    if (tracker) tracker.sample();
  }

  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const wallSec = Number(Math.max(0.01, wallMs / 1000).toFixed(2));

  let probeData: CoordinatorProbe | null = null;
  try {
    if (fs.existsSync(probeOutPath)) {
      probeData = JSON.parse(fs.readFileSync(probeOutPath, 'utf8'));
    }
  } catch {}

  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}

  const procStats = tracker ? tracker.finalize() : {
    sampleCount: 0,
    peakPssMiB: 0,
    peakProcs: 0,
    peakRendererProcs: 0,
    peakPssRoleMiB: {},
    coordinatorCpuSec: 0,
    chromiumCpuSec: 0,
    totalCpuSec: 0,
  };

  const reportStats = parsePlaywrightJsonReport(stdout, cwd, includeTestDetails && !samplePwArgs.includes('--list'));

  const coordinatorCpuSec = probeData && typeof probeData.cpuSec === 'number'
    ? Math.max(probeData.cpuSec, procStats.coordinatorCpuSec)
    : procStats.coordinatorCpuSec;
  const chromiumCpuSec = procStats.chromiumCpuSec;
  const totalCpuSec = Number(Math.max(procStats.totalCpuSec, coordinatorCpuSec + chromiumCpuSec).toFixed(2));
  const totalCpuMs = Math.round(totalCpuSec * 1000);

  const effectiveConcurrency = Math.max(1, Math.min(sampleWorkers, reportStats.testsTotal || sampleWorkers));
  const peakPssMiB = procStats.peakPssMiB;
  const estimatedMiBPerWorker = peakPssMiB > 0
    ? Math.max(MIN_MIB_PER_WORKER, Math.round((peakPssMiB - FIXED_BASELINE_MIB) / effectiveConcurrency))
    : 64;

  const testWallToCpuRatio = totalCpuMs > 0
    ? Number((reportStats.sumTestWallMs / totalCpuMs).toFixed(2))
    : 0;
  const ioWaitPct = reportStats.sumTestWallMs > 0
    ? Math.max(0, Math.min(100, Math.round(((reportStats.sumTestWallMs - totalCpuMs) / reportStats.sumTestWallMs) * 100)))
    : 0;

  const nodeUtilPct = Number(Math.min(100, (coordinatorCpuSec / Math.max(0.05, wallSec)) * 100).toFixed(1));
  const elP50Ms = probeData?.elP50Ms ?? 0;
  const elP95Ms = probeData?.elP95Ms ?? 0;
  const elP99Ms = probeData?.elP99Ms ?? 0;
  const elMaxMs = probeData?.elMaxMs ?? 0;

  const testsPerMin = wallSec > 0 ? Number(((reportStats.testsTotal / wallSec) * 60).toFixed(1)) : 0;
  const peakGiB = Math.max(0.05, peakPssMiB / 1024);
  const testsPerMinPerGiB = peakPssMiB > 0
    ? Number((testsPerMin / peakGiB).toFixed(1))
    : 0;

  const rawCache = probeData?.assetCacheStats || null;
  let assetCache = null;
  if (rawCache) {
    const cacheableTotal = (rawCache.hits || 0) + (rawCache.misses || 0);
    assetCache = {
      hits: rawCache.hits || 0,
      misses: rawCache.misses || 0,
      bypassed: rawCache.bypassed || 0,
      tunnels: rawCache.tunnels || 0,
      entries: rawCache.entries || 0,
      cachedBytes: rawCache.cachedBytes || 0,
      bytesSaved: rawCache.bytesSaved || 0,
      hitRatePct: cacheableTotal > 0 ? Math.round(((rawCache.hits || 0) / cacheableTotal) * 100) : 0,
    };
  }

  return {
    exitCode,
    reportParsed: reportStats.parsed,
    ...(includeTestDetails ? {
      testList: reportStats.testList, durationsMs: reportStats.durationsMs,
      oomKills: Math.max(0, oomKillCount() - initialKills),
    } : {}),
    sampleWorkers,
    workerIsolation,
    wallSec,
    testsTotal: reportStats.testsTotal,
    testsPassed: reportStats.testsPassed,
    testsFailed: reportStats.testsFailed,
    testsSkipped: reportStats.testsSkipped,
    failedTests: reportStats.failedTests,
    runErrors: reportStats.runErrors,
    reportedConfigFile: reportStats.reportedConfigFile,
    reportedRootDir: reportStats.reportedRootDir,
    reportedTestDirs: reportStats.reportedTestDirs,
    reportedBaseUrls: reportStats.reportedBaseUrls,
    executedSpecFiles: reportStats.executedSpecFiles,
    p50Ms: reportStats.p50Ms,
    p95Ms: reportStats.p95Ms,
    maxMs: reportStats.maxMs,
    durationSkew: reportStats.durationSkew,
    slowestTests: reportStats.slowestTests,
    sumTestWallMs: reportStats.sumTestWallMs,
    peakPssMiB,
    peakProcs: procStats.peakProcs,
    peakRendererProcs: procStats.peakRendererProcs,
    peakPssRoleMiB: procStats.peakPssRoleMiB,
    estimatedMiBPerWorker,
    coordinatorCpuSec: Number(coordinatorCpuSec.toFixed(2)),
    chromiumCpuSec,
    totalCpuSec,
    totalCpuMs,
    testWallToCpuRatio,
    ioWaitPct,
    nodeUtilPct,
    elP50Ms,
    elP95Ms,
    elP99Ms,
    elMaxMs,
    testsPerMin,
    testsPerMinPerGiB,
    assetCache,
    stderrSnippet: exitCode !== 0 && stderr ? stderr.trim().slice(-600) : null,
  };
}

function probeOriginMode(baseUrl: string, timeoutMs = 2000): Promise<OriginProbe> {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return Promise.resolve({
      probed: false,
      targetUrl: baseUrl,
      probeHost: null,
      statusCode: null,
      detectedOriginMode: 'passthrough',
      reason: `Invalid baseURL "${baseUrl}" — defaulting to originMode: "passthrough"`,
    });
  }

  if (parsed.protocol !== 'http:') {
    return Promise.resolve({
      probed: false,
      targetUrl: baseUrl,
      probeHost: null,
      statusCode: null,
      detectedOriginMode: 'passthrough',
      reason: 'Non-HTTP baseURL — skipping Host probe',
    });
  }

  const port = parsed.port ? Number(parsed.port) : 80;
  const portSuffix = parsed.port ? `:${parsed.port}` : '';
  const probeHost = `mw-probe.localhost${portSuffix}`;
  const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;

  const realOrigins = new Set([parsed.origin.toLowerCase()]);
  if (parsed.hostname === '127.0.0.1') {
    realOrigins.add(`http://localhost${portSuffix}`);
  } else if (parsed.hostname === 'localhost') {
    realOrigins.add(`http://127.0.0.1${portSuffix}`);
  }
  const realOriginList = Array.from(realOrigins);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: OriginProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.request(
      {
        hostname: parsed.hostname,
        port,
        path: reqPath,
        method: 'GET',
        headers: {
          Host: probeHost,
          'User-Agent': 'millwright-profiler-probe',
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const locationHeader = String(res.headers.location || '');
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        const isText = !contentType || /text\/|json|javascript|xml|html/.test(contentType);

        const chunks: Buffer[] = [];
        let collected = 0;
        const MAX_PROBE_BYTES = 64 * 1024;

        res.on('data', (chunk: Buffer) => {
          if (!isText || collected >= MAX_PROBE_BYTES) return;
          const remain = MAX_PROBE_BYTES - collected;
          chunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
          collected += Math.min(chunk.length, remain);
        });

        res.on('end', () => {
          const bodyText = isText ? Buffer.concat(chunks).toString('utf8') : '';
          const locLower = locationHeader.toLowerCase();
          const bodyLower = bodyText.toLowerCase();

          if (statusCode === 400 || statusCode === 403 || statusCode === 421) {
            finish({
              probed: true,
              targetUrl: baseUrl,
              probeHost,
              statusCode,
              detectedOriginMode: 'rewrite',
              reason: `HTTP Host probe (${probeHost}) rejected with status ${statusCode} — server enforces Host header; using originMode: "rewrite"`,
            });
            return;
          }

          const locMatch = realOriginList.find((orig) => locLower.includes(orig));
          if (locMatch) {
            finish({
              probed: true,
              targetUrl: baseUrl,
              probeHost,
              statusCode,
              detectedOriginMode: 'rewrite',
              reason: `HTTP Host probe (${probeHost}) returned Location header referencing real origin (${locMatch}) — using originMode: "rewrite"`,
            });
            return;
          }

          const bodyMatch = realOriginList.find((orig) => bodyLower.includes(orig));
          if (bodyMatch) {
            finish({
              probed: true,
              targetUrl: baseUrl,
              probeHost,
              statusCode,
              detectedOriginMode: 'rewrite',
              reason: `HTTP Host probe (${probeHost}) response body referenced real origin (${bodyMatch}) — using originMode: "rewrite"`,
            });
            return;
          }

          finish({
            probed: true,
            targetUrl: baseUrl,
            probeHost,
            statusCode,
            detectedOriginMode: 'passthrough',
            reason: `HTTP Host probe (${probeHost}) accepted with status ${statusCode} without leaking real origin — safe for originMode: "passthrough"`,
          });
        });

        res.on('error', (err) => {
          finish({
            probed: false,
            targetUrl: baseUrl,
            probeHost,
            statusCode: null,
            detectedOriginMode: 'passthrough',
            reason: `HTTP Host probe failed (${(err as NodeJS.ErrnoException).code || err.message}) — defaulting to originMode: "passthrough"`,
          });
        });
      },
    );

    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({
        probed: false,
        targetUrl: baseUrl,
        probeHost,
        statusCode: null,
        detectedOriginMode: 'passthrough',
        reason: `HTTP Host probe timed out after ${timeoutMs}ms — defaulting to originMode: "passthrough"`,
      });
    }, timeoutMs);

    req.on('error', (err) => {
      finish({
        probed: false,
        targetUrl: baseUrl,
        probeHost,
        statusCode: null,
        detectedOriginMode: 'passthrough',
        reason: `HTTP Host probe unavailable (${(err as NodeJS.ErrnoException).code || err.message}) — defaulting to originMode: "passthrough"`,
      });
    });

    req.end();
  });
}

function buildRecommendations(audit: Audit, sample: Sample | null) {
  const packablePct = audit.effectivePackablePct;
  const detectedOriginMode = audit.detectedOriginMode === 'rewrite' ? 'rewrite' : 'passthrough';
  const reasons = [];

  let recommendedProfile: Profile = 'balanced';
  if (audit.hasProcessChdir) {
    recommendedProfile = 'compat';
    reasons.push('process.chdir() detected — requires OS process isolation ("compat").');
  } else if (sample) {
    const isIoBound = sample.ioWaitPct >= 40 || sample.testWallToCpuRatio >= 1.6;
    const hasHeavyCachedBundles = Boolean(sample.assetCache && sample.assetCache.cachedBytes >= 256 * 1024);
    const isChromiumHeavy = sample.chromiumCpuSec >= Math.max(0.4, sample.coordinatorCpuSec * 2.5);

    if (packablePct >= 50 && isIoBound) {
      recommendedProfile = 'io-dense';
      reasons.push(
        `Suite is ${packablePct}% packable with high I/O wait (${sample.ioWaitPct}% I/O wait, ${sample.testWallToCpuRatio}x test-wall/CPU ratio) — use --autotune to verify packed throughput.`,
      );
      if (detectedOriginMode === 'rewrite') {
        reasons.push(
          audit.originModeProbe?.reason
            || 'Server requires canonical Host/origin — configuring packRenderers.originMode: "rewrite".',
        );
      }
    } else if (!isIoBound && (hasHeavyCachedBundles || isChromiumHeavy)) {
      reasons.push(
        `Using "balanced" (${sample.chromiumCpuSec}s Chromium CPU vs ${sample.coordinatorCpuSec}s Node CPU). CPU use and asset size do not show that V8 can reuse bytecode after the HTTP cache reset.`,
      );
    } else {
      recommendedProfile = 'balanced';
      if (packablePct < 50) {
        reasons.push(`Packable qualification is ${packablePct}% (due to config/spec context options) — using "balanced" virtual-worker preset.`);
      } else {
        reasons.push('Mixed CPU/I/O workload — using "balanced" virtual-worker + asset-cache + lazy-paint preset.');
      }
    }
  } else {
    recommendedProfile = 'balanced';
    reasons.push('Static-only audit found no virtual-worker blockers — using "balanced" default (run without --static-only to measure I/O wait).');
  }

  // Concurrency capacity sizing on 2-vCPU / 8 GiB and 4-vCPU / 16 GiB CI runners (35% RAM headroom)
  const measuredMiBPerWorker = sample ? sample.estimatedMiBPerWorker : 80;
  const effectiveMiBPerWorker = recommendedProfile === 'io-dense'
    ? Math.max(MIN_MIB_PER_WORKER, Math.round(measuredMiBPerWorker * 0.45))
    : (recommendedProfile === 'compat' ? Math.max(120, Math.round(measuredMiBPerWorker * 1.4)) : measuredMiBPerWorker);
  const baseMiB = recommendedProfile === 'compat' ? 220 : FIXED_BASELINE_MIB;
  const ioRatio = sample ? Math.max(1, sample.testWallToCpuRatio) : 1.5;

  function sizeRunner(vcpus: number, ramGiB: number) {
    const usableMiB = ramGiB * 1024 * 0.65; // Leave 35% RAM headroom
    const ramCeilingWorkers = Math.max(2, Math.floor((usableMiB - baseMiB) / effectiveMiBPerWorker));
    let cpuCap;
    if (recommendedProfile === 'compat') {
      cpuCap = vcpus * 4;
    } else if (recommendedProfile === 'io-dense') {
      cpuCap = Math.min(vcpus <= 2 ? 48 : 96, Math.round(vcpus * (ioRatio >= 2.5 ? 24 : 16)));
    } else {
      cpuCap = Math.min(vcpus <= 2 ? 16 : 32, Math.round(vcpus * (ioRatio >= 1.8 ? 8 : 4)));
    }
    const cpuCeilingWorkers = Math.max(2, cpuCap);
    const safeWorkers = Math.max(2, Math.min(ramCeilingWorkers, cpuCeilingWorkers));

    const maxCeiling = Math.max(ramCeilingWorkers, cpuCeilingWorkers);
    const diffRatio = Math.abs(ramCeilingWorkers - cpuCeilingWorkers) / Math.max(1, maxCeiling);
    let bottleneck = 'balanced';
    if (diffRatio > 0.15) {
      bottleneck = cpuCeilingWorkers < ramCeilingWorkers ? 'cpu' : 'ram';
    }

    const rendererLimit = recommendedProfile === 'io-dense'
      ? Math.max(2, Math.min(8, vcpus * 2))
      : null;

    // nodeHosts=1 by default (always 1 on 2 vCPUs);
    // nodeHosts=2 on >=4 vCPUs ONLY when projected high concurrency saturates Node coordinator.
    let nodeHosts = 1;
    let projectedNodeUtilPct = null;
    if (sample && sample.sampleWorkers > 0) {
      const scale = safeWorkers / sample.sampleWorkers;
      projectedNodeUtilPct = Number(Math.min(400, sample.nodeUtilPct * Math.min(scale, 6)).toFixed(1));
      const sustainedSaturation = sample.wallSec >= 3 && (
        sample.nodeUtilPct >= 75 || (safeWorkers >= 32 && projectedNodeUtilPct >= 75)
      );
      if (
        vcpus >= 4 &&
        recommendedProfile !== 'compat' &&
        (sample.elP95Ms >= 25 || sustainedSaturation)
      ) {
        nodeHosts = 2;
      }
    }

    const estimatedPeakMiB = Math.round(baseMiB + safeWorkers * effectiveMiBPerWorker);

    return {
      vcpus,
      ramGiB,
      usableRamMiB: Math.round(usableMiB),
      effectiveMiBPerWorker,
      ramCeilingWorkers,
      cpuCeilingWorkers,
      bottleneck,
      safeWorkers,
      nodeHosts,
      rendererLimit,
      estimatedPeakMiB,
      projectedNodeUtilPct,
      // Keep the schema, but do not extrapolate throughput from one worker count.
      projectedTestsPerMin: null,
      projectedTestsPerMinPerGiB: null,
    };
  }

  const runner2vcpu8gib = sizeRunner(2, 8);
  const runner4vcpu16gib = sizeRunner(4, 16);

  const nodeHostsGuidance = runner4vcpu16gib.nodeHosts > 1
    ? 'Use nodeHosts: 1 on 2-vCPU runners; set nodeHosts: 2 on >=4-vCPU runners (projected Node coordinator saturation).'
    : 'Keep nodeHosts: 1 (default) on both 2-vCPU and 4-vCPU runners — coordinator headroom is healthy (Phase 3C empirical guidance).';

  const durationSkew = sample ? sample.durationSkew : null;
  const maxMs = sample ? sample.maxMs : null;
  const workStealingRecommended = Boolean(
    sample && (sample.durationSkew >= 3.0 || sample.maxMs >= 10000),
  );
  const fleetSizingGuidance = workStealingRecommended
    ? `High duration skew detected (${sample!.durationSkew}x max/p50; max=${sample!.maxMs}ms vs p50=${sample!.p50Ms}ms) — static --shard=1/N wastes CI runner minutes waiting on stragglers; use \`millwright coord\` dynamic work-stealing.`
    : (sample
      ? `Duration skew is balanced (${sample.durationSkew}x max/p50; max=${sample.maxMs}ms) — single-runner high density or static sharding is efficient; add \`millwright coord\` if suite grows skewed.`
      : 'Run without --static-only to measure duration skew and evaluate `millwright coord` dynamic work-stealing.');

  // Build validated millwright.config.json object
  const recommendedConfig: FileConfig = {
    profile: recommendedProfile,
  };
  if (recommendedProfile === 'io-dense') {
    recommendedConfig.packRenderers = {
      enabled: true,
      originMode: detectedOriginMode,
      hostInvariantAssets: false,
      ...(audit.isolateTests.length > 0 ? { isolateTests: [...audit.isolateTests] } : {}),
    };
  }

  // Guarantee generated config passes Millwright's strict schema validator!
  validateAndNormalizeConfig(recommendedConfig, 'recommendedConfig');

  return {
    recommendedProfile,
    detectedOriginMode,
    reasons,
    runnerSizing: {
      runner2vcpu8gib,
      runner4vcpu16gib,
    },
    nodeHosts: {
      defaultRecommended: 1,
      on4vcpuRecommended: runner4vcpu16gib.nodeHosts,
      guidance: nodeHostsGuidance,
    },
    fleetSizing: {
      workStealingRecommended,
      durationSkew,
      maxMs,
      guidance: fleetSizingGuidance,
    },
    recommendedConfig,
  };
}

function formatRunnerBottleneck(runner: ReturnType<typeof buildRecommendations>['runnerSizing']['runner2vcpu8gib'], sample: Sample | null) {
  const bLabel = runner.bottleneck === 'cpu'
    ? 'CPU'
    : (runner.bottleneck === 'ram' ? 'RAM' : 'balanced');
  const ioSuffix = sample ? `, ${sample.ioWaitPct}% I/O wait` : '';
  return `RAM ceiling: ~${runner.ramCeilingWorkers}w, CPU/I/O ceiling: ~${runner.cpuCeilingWorkers}w — bottleneck: ${bLabel}${ioSuffix}`;
}

function formatProfileReport(report: Awaited<ReturnType<typeof runWorkloadProfile>>) {
  if (report.mode === 'autotune') return formatAutotune(report);
  const { compatibility: c, sample: s, recommendations: r, writtenConfigPath } = report;
  const lines = [];
  const protocol = c.targetProtocol || c.baseUrlProtocol || 'unknown';
  const originMode = c.detectedOriginMode || r.detectedOriginMode || 'passthrough';

  lines.push('=== Millwright Workload Profile ===');
  lines.push('');
  lines.push('1. Compatibility Matrix');
  lines.push(`   Config:               ${c.configPath || '(not found; scanned cwd)'}${c.baseConfigPath ? ` (base: ${c.baseConfigPath})` : ''}`);
  lines.push(`   Specs scanned:        ${c.specFilesCount} spec(s), ${c.setupFilesCount} setup(s) under ${c.scanRoot}${c.scopedToExecuted ? ' (executed specs)' : ''}`);
  lines.push(`   Virtual workers:      ${c.hasProcessChdir ? `BLOCKED (process.chdir in ${c.processChdirFiles.join(', ')})` : 'COMPATIBLE (no process.chdir)'}`);
  lines.push(`   Target protocol:      ${protocol}${(protocol === 'https' || protocol === 'mixed') ? ' (HTTPS tunnels by default)' : ''}`);
  lines.push(`   Pack origin mode:     ${originMode}${c.originModeProbe ? ` (${c.originModeProbe.reason})` : ''}`);
  lines.push(`   Pack qualification:   ${c.packableFilePct}% files packable (${c.packableFilesCount}/${c.specFilesCount}), effective=${c.effectivePackablePct}%`);
  if (c.configNonPackableReasons.length > 0) {
    lines.push(`   Config pack blockers: ${c.configNonPackableReasons.join(', ')}`);
  }
  if (c.isolateTests.length > 0) {
    lines.push(`   Auto isolateTests:    [${c.isolateTests.join(', ')}]`);
  }
  lines.push(`   Timewarp default:     false (${c.clockSensitiveFiles.length > 0 ? `clock/duration checks in ${c.clockSensitiveFiles.length} file(s)` : 'opt-in only'})`);

  lines.push('');
  lines.push('2. Measured Concurrency Density & Skew');
  if (!s) {
    lines.push('   (skipped — --static-only mode)');
  } else {
    const nonGreen = s.testsFailed > 0 || s.exitCode !== 0;
    lines.push(`   Sample run:           ${s.testsPassed}/${s.testsTotal} passed (${s.testsFailed} failed) in ${s.wallSec}s at ${s.sampleWorkers}w (${s.workerIsolation})${nonGreen ? '  [NON-GREEN]' : ''}`);
    if (s.testsFailed > 0) {
      lines.push('');
      lines.push(`   WARNING: Sample run had ${s.testsFailed} failed test(s) — timing and concurrency metrics may be skewed by failures:`);
      const failedList = Array.isArray(s.failedTests) ? s.failedTests : [];
      const maxShown = 10;
      for (const ft of failedList.slice(0, maxShown)) {
        const filePrefix = ft.file ? `[${ft.file}] ` : '';
        lines.push(`     - ${filePrefix}${ft.title}: ${ft.error}`);
      }
      if (failedList.length > maxShown) {
        lines.push(`     ... and ${failedList.length - maxShown} more failed test(s)`);
      }
      lines.push('');
    } else if (s.exitCode !== 0) {
      lines.push('');
      lines.push(`   WARNING: Sample run exited with code ${s.exitCode} (non-green):`);
      if (Array.isArray(s.runErrors) && s.runErrors.length > 0) {
        for (const errLine of s.runErrors.slice(0, 5)) {
          lines.push(`     - ${errLine}`);
        }
      } else if (s.stderrSnippet) {
        lines.push(`     - ${firstErrorLine(s.stderrSnippet, `exit code ${s.exitCode}`)}`);
      }
      lines.push('');
    }
    lines.push(`   Duration & skew:      p50=${s.p50Ms}ms  p95=${s.p95Ms}ms  max=${s.maxMs}ms  skew=${s.durationSkew}x`);
    lines.push(`   Memory footprint:     peak PSS=${s.peakPssMiB} MiB  (~${s.estimatedMiBPerWorker} MiB/worker, peak procs=${s.peakProcs}, renderers=${s.peakRendererProcs})`);
    lines.push(`   I/O vs CPU ratio:     ${s.ioWaitPct}% I/O wait (${s.testWallToCpuRatio}x test-wall/CPU; total CPU=${s.totalCpuSec}s: node=${s.coordinatorCpuSec}s, chromium=${s.chromiumCpuSec}s)`);
    lines.push(`   Node coordinator:     CPU util=${s.nodeUtilPct}%  event-loop p95=${s.elP95Ms}ms  max=${s.elMaxMs}ms`);
    if (s.assetCache) {
      lines.push(`   HTTP asset cache:     hits=${s.assetCache.hits} misses=${s.assetCache.misses} hitRate=${s.assetCache.hitRatePct}% saved=${Math.round(s.assetCache.bytesSaved / 1024)} KiB tunnels=${s.assetCache.tunnels}`);
    }
    const nonGreenTag = s.testsFailed > 0
      ? `  [NON-GREEN: ${s.testsFailed} failed]`
      : (s.exitCode !== 0 ? `  [NON-GREEN: exit=${s.exitCode}]` : '');
    lines.push(`   Concurrency density:  ${s.testsPerMin} tests/min  |  ${s.testsPerMinPerGiB} tests/min/GiB${nonGreenTag}`);
  }

  lines.push('');
  lines.push('3. Runner & Fleet Sizing');
  const r2 = r.runnerSizing.runner2vcpu8gib;
  const r4 = r.runnerSizing.runner4vcpu16gib;
  lines.push(`   Recommended profile:  ${r.recommendedProfile}`);
  for (const reason of r.reasons) {
    lines.push(`     - ${reason}`);
  }
  lines.push(`   2-vCPU / 8 GiB CI:    up to ${r2.safeWorkers} workers, nodeHosts=${r2.nodeHosts}${r2.rendererLimit ? `, rendererLimit=${r2.rendererLimit}` : ''} (${formatRunnerBottleneck(r2, s)}; ~${r2.estimatedPeakMiB} MiB est. peak)`);
  lines.push(`   4-vCPU / 16 GiB CI:   up to ${r4.safeWorkers} workers, nodeHosts=${r4.nodeHosts}${r4.rendererLimit ? `, rendererLimit=${r4.rendererLimit}` : ''} (${formatRunnerBottleneck(r4, s)}; ~${r4.estimatedPeakMiB} MiB est. peak)`);
  lines.push(`   Node sharding:        ${r.nodeHosts.guidance}`);
  lines.push(`   CI Fleet / Sharding:  ${r.fleetSizing.guidance}`);

  lines.push('');
  lines.push('4. Recommended millwright.config.json');
  lines.push(JSON.stringify(r.recommendedConfig, null, 2));
  if (writtenConfigPath) {
    lines.push(`\nWrote config to: ${writtenConfigPath}`);
  }

  return lines.join('\n');
}

// @provenance rule: rule_mw_workload_profiler_audit
async function runWorkloadProfile({
  autotune = false,
  sampleTests = 12,
  budget,
  cwd = process.cwd(),
  playwrightArgs = [],
  sampleWorkers = Math.min(4, Math.max(2, os.cpus().length || 2)),
  staticOnly = false,
  writeConfigPath = null,
  millwrightBin = path.resolve(__dirname, '../bin/millwright.mjs'),
  env = process.env,
}: ProfileOptions = {}) {
  if (autotune) {
    const { effectiveCpus, effectiveMemGiB } = budget || (await import('./cgroup.mjs')).detectResourceBudget();
    return runAutotune({
      cwd, sampleTests, sampleWorkers, writeConfigPath, cpus: effectiveCpus,
      memoryMiB: Math.floor(effectiveMemGiB * 1024 * 0.65),
      playwrightArgs: stripConflictingSampleArgs(playwrightArgs),
    }, (flags, args) => runSampleMeasurement({
      cwd, flags, playwrightArgs: args, sampleWorkers, workerIsolation: 'virtual', millwrightBin, env,
      includeTestDetails: true,
    }) as Promise<Sample & Probe>);
  }
  let compatibility = auditSuiteCompatibility(cwd, playwrightArgs);

  let sample = null;
  if (!staticOnly) {
    const sampleIsolation = compatibility.hasProcessChdir ? 'process' : 'virtual';
    sample = await runSampleMeasurement({
      cwd,
      playwrightArgs,
      sampleWorkers,
      workerIsolation: sampleIsolation,
      millwrightBin,
      env,
    });

    if (sample.reportParsed) {
      compatibility = rescopeAuditWithSample(compatibility, sample, cwd, playwrightArgs);
    }

    const liveHttpBaseUrl = (compatibility.baseUrls || []).find((u) => /^http:\/\//i.test(u));
    if (compatibility.targetProtocol === 'http' && liveHttpBaseUrl) {
      const probe = await probeOriginMode(liveHttpBaseUrl, 2000);
      compatibility.originModeProbe = probe;
      compatibility.detectedOriginMode = probe.detectedOriginMode;
      compatibility.notes.push(probe.reason);
    }
  }

  const recommendations = buildRecommendations(compatibility, sample);

  let writtenConfigPath = null;
  if (writeConfigPath) {
    const targetPath = path.resolve(cwd, writeConfigPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, JSON.stringify(recommendations.recommendedConfig, null, 2) + '\n', 'utf8');
    writtenConfigPath = targetPath;
  }

  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    mode: staticOnly ? 'static-only' as const : 'full' as const,
    compatibility,
    sample,
    recommendations,
    recommendedConfig: recommendations.recommendedConfig,
    writtenConfigPath,
  };
}

export {
  parseProfileCliArgs,
  auditSuiteCompatibility,
  probeOriginMode,
  buildRecommendations,
  formatProfileReport,
  runWorkloadProfile,
};

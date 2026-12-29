import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { CacheStats } from './assetCache.js';
import type { OriginMode } from './types/contracts.js';
import type { Sample } from './sampleMeasurement.js';
interface OriginProbe {
  probed: boolean;
  targetUrl: string;
  probeHost: string | null;
  statusCode: number | null;
  detectedOriginMode: OriginMode;
  reason: string;
}

type BaseConfig = { path: string; source: string } | null | undefined;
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
  assetCache?: Pick<CacheStats, 'hits' | 'misses' | 'bypassed' | 'tunnels'> | null;
  scopedToExecuted?: boolean;
}

interface Audit {
  configPath: string | null;
  baseConfigPath: string | null;
  scanRoot: string;
  reportedTestDirs: string[];
  baseUrls: string[];
  scopedToExecuted: boolean;
  specFilesCount: number;
  setupFilesCount: number;
  hasProcessChdir: boolean;
  processChdirFiles: string[];
  targetProtocol: string;
  baseUrlProtocol: string;
  detectedOriginMode: OriginMode;
  originModeProbe: OriginProbe | null;
  hasHttpUrls: boolean;
  hasHttpsUrls: boolean;
  httpsFiles: string[];
  configNonPackableReasons: string[];
  fileFindings: {
    file: string;
    basename: string;
    processChdir: boolean;
    hasHttps: boolean;
    hasHttp: boolean;
    nonPackableReasons: string[];
    clockReasons: string[];
  }[];
  nonPackableFiles: {
    file: string;
    basename: string;
    reasons: string[];
  }[];
  isolateTests: string[];
  packableFilesCount: number;
  packableFilePct: number;
  effectivePackablePct: number;
  clockSensitiveFiles: {
    file: string;
    basename: string;
    reasons: string[];
  }[];
  notes: string[];
}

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
  {
    id: 'webauthn',
    label: 'WebAuthn/Passkeys',
    re: /\b(VirtualAuthenticator|addVirtualAuthenticator|navigator\.credentials|webauthn)\b/i,
  },
  { id: 'storageState', label: 'storageState', re: /\bstorageState\s*:|\.\s*storageState\s*\(/ },
  {
    id: 'recordVideo',
    label: 'recordVideo',
    re: /\brecordVideo\s*:|\bvideo\s*:\s*['"](?:on|retain-on-failure|on-first-retry)['"]/,
  },
  { id: 'recordHar', label: 'recordHar', re: /\brecordHar\s*:|\brouteFromHAR\s*\(/ },
  { id: 'httpCredentials', label: 'httpCredentials', re: /\bhttpCredentials\s*:/ },
  { id: 'geolocation', label: 'geolocation', re: /\bgeolocation\s*:|\bsetGeolocation\s*\(/ },
  {
    id: 'permissions',
    label: 'permissions',
    re: /\b(?:grantPermissions|clearPermissions)\s*\(|\bpermissions\s*:\s*\[/,
  },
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
    if (!fs.existsSync(explicit)) {
      return null;
    }
    if (!fs.statSync(explicit).isDirectory()) {
      return explicit;
    }
    cwd = explicit;
  }
  for (const name of STANDARD_PW_CONFIGS) {
    const candidate = path.join(cwd, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const RELATIVE_CONFIG_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.cjs'];

function resolveRelativeImportFile(fromFilePath: string, specifier: string) {
  if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
    return null;
  }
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
    if (path.resolve(candidate) === fromResolved) {
      continue;
    }
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function resolveBaseConfig(configPath: string | null, configSource: string) {
  if (!configPath || !configSource) {
    return null;
  }
  const clean = stripCommentLines(configSource);
  const specifiers = [];
  const importExportRe = /\b(?:import|export)\s+[^;\n]*?\bfrom\s*['"`](\.\.?\/[^'"`]+)['"`]/g;
  const requireRe = /\brequire\s*\(\s*['"`](\.\.?\/[^'"`]+)['"`]\s*\)/g;

  let m;
  while ((m = importExportRe.exec(clean)) !== null) {
    specifiers.push(m[1]);
  }
  while ((m = requireRe.exec(clean)) !== null) {
    specifiers.push(m[1]);
  }

  const seen = new Set<string>();
  const candidates = [];
  for (const spec of specifiers) {
    const resolved = resolveRelativeImportFile(configPath, spec);
    if (!resolved || seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    try {
      const source = fs.readFileSync(resolved, 'utf8');
      candidates.push({ path: resolved, source });
    } catch {
      continue;
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  for (const cand of candidates) {
    if (looksLikeConfig(cand)) {
      return cand;
    }
  }
  return candidates[0];
}

function looksLikeConfig(cand: { path: string; source: string }) {
  const cClean = stripCommentLines(cand.source);
  return (
    /\bdefineConfig\b/.test(cClean) ||
    /\btestDir\s*:/.test(cClean) ||
    /\bbaseURL\s*:/.test(cClean) ||
    /config/i.test(path.basename(cand.path))
  );
}

function extractTestDirFromSource(configDir: string, configSource: string) {
  if (!configSource) {
    return null;
  }
  const clean = stripCommentLines(configSource);
  const joinMatch = clean.match(
    /\btestDir\s*:\s*path\.(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname)\s*,\s*['"`]([^'"`]+)['"`]\s*\)/,
  );
  if (joinMatch) {
    const resolved = path.resolve(configDir, joinMatch[1]);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  const strMatch = clean.match(/\btestDir\s*:\s*['"`]([^'"`]+)['"`]/);
  if (strMatch) {
    const resolved = path.resolve(configDir, strMatch[1]);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return null;
}

function extractBaseUrlFromSource(configSource: string) {
  if (!configSource) {
    return null;
  }
  const clean = stripCommentLines(configSource);
  const direct = clean.match(/\bbaseURL\s*:\s*['"`](https?:\/\/[^'"`\s$]+)['"`]/i);
  if (direct) {
    return direct[1];
  }
  const fallback = clean.match(/\bbaseURL\s*:[^\n,};]*?['"`](https?:\/\/[^'"`\s$]+)['"`]/i);
  if (fallback) {
    return fallback[1];
  }
  return null;
}

function resolveScanRoot(
  cwd: string,
  configPath: string | null,
  configSource: string,
  baseConfig: BaseConfig = undefined,
) {
  if (!configPath) {
    return cwd;
  }
  const configDir = path.dirname(configPath);
  if (!configSource) {
    return configDir;
  }

  const direct = extractTestDirFromSource(configDir, configSource);
  if (direct) {
    return direct;
  }

  const base = baseConfig !== undefined ? baseConfig : resolveBaseConfig(configPath, configSource);
  if (base && base.source) {
    const fromBaseDir = extractTestDirFromSource(path.dirname(base.path), base.source);
    if (fromBaseDir) {
      return fromBaseDir;
    }
    const fromConfigDir = extractTestDirFromSource(configDir, base.source);
    if (fromConfigDir) {
      return fromConfigDir;
    }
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
        if (EXCLUDED_DIRS.has(ent.name)) {
          continue;
        }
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
    if (pat.re.test(clean)) {
      nonPackableReasons.push(pat.id);
    }
  }

  const clockReasons = [];
  for (const pat of CLOCK_PATTERNS) {
    if (pat.re.test(clean)) {
      clockReasons.push(pat.id);
    }
  }

  return {
    processChdir,
    hasHttps,
    hasHttp,
    nonPackableReasons,
    clockReasons,
  };
}

function cancelledOptions(configSource: string) {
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
  return cancelledReasons;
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

  const cancelledReasons = cancelledOptions(configSource);

  const mergedReasons = new Set(ownScan.nonPackableReasons);
  for (const r of baseScan.nonPackableReasons) {
    if (!cancelledReasons.has(r)) {
      mergedReasons.add(r);
    }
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

interface ConfigScan {
  processChdir: boolean;
  hasHttps: boolean;
  hasHttp: boolean;
  nonPackableReasons: string[];
  clockReasons: string[];
}

interface MergedScan {
  ownScan: ConfigScan;
  baseScan: ConfigScan;
  processChdir: boolean;
  hasHttp: boolean;
  hasHttps: boolean;
  nonPackableReasons: string[];
  resolvedBaseUrl: string | null;
}

function configFindings(
  { configPath, baseConfig }: AuditInput,
  configMerged: MergedScan,
  rel: (file: string) => string,
) {
  const processChdirFiles = [];
  const httpsFiles = [];
  if (configPath && configMerged.ownScan.processChdir) {
    processChdirFiles.push(rel(configPath));
  }
  if (baseConfig && configMerged.baseScan.processChdir) {
    processChdirFiles.push(rel(baseConfig.path));
  }
  if (configPath && configMerged.ownScan.hasHttps) {
    httpsFiles.push(rel(configPath));
  }
  if (baseConfig && configMerged.baseScan.hasHttps && configMerged.hasHttps) {
    httpsFiles.push(rel(baseConfig.path));
  }
  return { processChdirFiles, httpsFiles };
}

function suiteFindings(input: AuditInput, configMerged: MergedScan, rel: (file: string) => string) {
  const { specFiles, setupFiles } = input;
  const { processChdirFiles, httpsFiles } = configFindings(input, configMerged, rel);
  const fileFindings = [];
  const nonPackableFiles = [];
  const clockSensitiveFiles = [];
  const isolateSet = new Set<string>();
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

    if (scan.hasHttp) {
      hasHttpUrls = true;
    }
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
  return {
    processChdirFiles,
    httpsFiles,
    fileFindings,
    nonPackableFiles,
    clockSensitiveFiles,
    isolateTests: Array.from(isolateSet).sort(),
    hasHttpUrls,
    hasHttpsUrls,
  };
}

function auditUrls(reportedBaseUrls: string[], configMerged: MergedScan) {
  const baseUrlSet = new Set<string>();
  for (const u of reportedBaseUrls) {
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
      baseUrlSet.add(u);
    }
  }
  if (configMerged.resolvedBaseUrl) {
    baseUrlSet.add(configMerged.resolvedBaseUrl);
  }
  const baseUrls = Array.from(baseUrlSet);
  return baseUrls;
}

function protocolFor(http: boolean, https: boolean) {
  if (http && https) {
    return 'mixed';
  }
  if (http) {
    return 'http';
  }
  return https ? 'https' : 'unknown';
}

function auditProtocol(
  baseUrls: string[],
  assetCache: AuditInput['assetCache'],
  hasHttpUrls: boolean,
  hasHttpsUrls: boolean,
) {
  const http = baseUrls.some((url) => url.startsWith('http:'));
  const https = baseUrls.some((url) => url.startsWith('https:'));
  if (http || https) {
    return protocolFor(http, https);
  }
  if (!baseUrls.length && assetCache) {
    const { hits = 0, misses = 0, bypassed = 0, tunnels = 0 } = assetCache;
    if (hits + misses + bypassed > 0 || tunnels > 0) {
      return protocolFor(hits + misses + bypassed > 0, tunnels > 0);
    }
  }
  return protocolFor(hasHttpUrls, hasHttpsUrls);
}

function auditNotes(audit: Omit<Audit, 'notes'>) {
  const {
    baseConfigPath,
    scopedToExecuted,
    specFilesCount,
    hasProcessChdir,
    processChdirFiles,
    targetProtocol,
    configNonPackableReasons,
    isolateTests,
    clockSensitiveFiles,
  } = audit;
  const notes = [];
  if (baseConfigPath) {
    notes.push(
      `Resolved wrapper config base: ${baseConfigPath} (inherited testDir/baseURL/options where not overridden).`,
    );
  }
  if (scopedToExecuted) {
    notes.push(
      `Scoped compatibility audit to ${specFilesCount} spec file(s) actually executed in Playwright's JSON report.`,
    );
  }
  if (hasProcessChdir) {
    notes.push(
      `process.chdir() detected in ${processChdirFiles.join(', ')} — virtual workers disallow CWD mutation; use profile "compat" (workerIsolation: "process").`,
    );
  } else {
    notes.push('No process.chdir() calls detected — safe for virtual workers (workerIsolation: "virtual").');
  }
  if (targetProtocol === 'https' || targetProtocol === 'mixed') {
    notes.push('HTTPS traffic uses a CONNECT tunnel unless --pack-renderers assigns a local TLS alias.');
  }
  if (configNonPackableReasons.length > 0) {
    notes.push(
      `Playwright config defines project/global non-packable options (${configNonPackableReasons.join(', ')}) — packed renderers would fall back to native contexts for affected projects.`,
    );
  }
  if (isolateTests.length > 0) {
    notes.push(
      `Detected ${isolateTests.length} non-packable spec file(s) (${isolateTests.join(', ')}) — auto-populated packRenderers.isolateTests for native context fallback.`,
    );
  }
  if (clockSensitiveFiles.length > 0) {
    const reasons = Array.from(new Set(clockSensitiveFiles.flatMap((f) => f.reasons))).join(', ');
    notes.push(
      `Clock/duration assertions detected (${reasons}) in ${clockSensitiveFiles.length} file(s) — keeping timewarp: false by default to preserve real-time/TOTP semantics.`,
    );
  } else {
    notes.push('timewarp stays false by default (opt-in only for suites without real-time/TOTP assertions).');
  }

  return notes;
}

function buildCompatibilityAudit(input: AuditInput): Audit {
  const {
    cwd,
    configPath,
    configSource,
    baseConfig,
    scanRoot,
    specFiles,
    setupFiles,
    reportedTestDirs = [],
    reportedBaseUrls = [],
    assetCache,
    scopedToExecuted = false,
  } = input;
  const rel = (p: string) => path.relative(cwd, p) || path.basename(p);
  const configMerged = mergeConfigScans(configSource, baseConfig?.source ?? '');

  const {
    processChdirFiles,
    httpsFiles,
    fileFindings,
    nonPackableFiles,
    clockSensitiveFiles,
    isolateTests,
    hasHttpUrls,
    hasHttpsUrls,
  } = suiteFindings(input, configMerged, rel);
  const baseUrls = auditUrls(reportedBaseUrls, configMerged);
  const targetProtocol = auditProtocol(baseUrls, assetCache, hasHttpUrls, hasHttpsUrls);
  const baseUrlProtocol = targetProtocol;

  const specFilesCount = specFiles.length;
  const packableFilesCount = Math.max(0, specFilesCount - nonPackableFiles.length);
  const packableFilePct = specFilesCount > 0 ? Math.round((packableFilesCount / specFilesCount) * 100) : 100;

  const configBlocksPacking = configMerged.nonPackableReasons.length > 0;
  const effectivePackablePct = configBlocksPacking ? 0 : packableFilePct;
  const hasProcessChdir = processChdirFiles.length > 0;
  const audit: Omit<Audit, 'notes'> = {
    configPath: configPath ? rel(configPath) : null,
    baseConfigPath: baseConfig ? rel(baseConfig.path) : null,
    scanRoot: path.isAbsolute(scanRoot) ? rel(scanRoot) : scanRoot,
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
  };
  return { ...audit, notes: auditNotes(audit) };
}

function loadConfigAndBase(cwd: string, playwrightArgs: string[] = [], overrideConfigPath: string | null = null) {
  const configPath =
    overrideConfigPath && fs.existsSync(overrideConfigPath)
      ? overrideConfigPath
      : discoverPlaywrightConfig(cwd, playwrightArgs);
  let configSource = '';
  if (configPath) {
    try {
      configSource = fs.readFileSync(configPath, 'utf8');
    } catch {
      configSource = '';
    }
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

function rescopeAuditWithSample(
  staticAudit: Audit,
  sample: Sample | null,
  cwd: string,
  playwrightArgs: string[] = [],
) {
  if (!sample || !sample.reportParsed) {
    return staticAudit;
  }

  const { configPath, configSource, baseConfig } = loadConfigAndBase(
    cwd,
    playwrightArgs,
    sample.reportedConfigFile || null,
  );

  const executedFiles = sample.executedSpecFiles;
  let specFiles: string[] = [];
  let setupFiles: string[] = [];
  let scopedToExecuted = false;
  const scanRoot =
    sample.reportedTestDirs.length === 1
      ? sample.reportedTestDirs[0]
      : sample.reportedRootDir || resolveScanRoot(cwd, configPath, configSource, baseConfig);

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
    reportedTestDirs: sample.reportedTestDirs,
    reportedBaseUrls: sample.reportedBaseUrls,
    assetCache: sample.assetCache,
    scopedToExecuted,
  });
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
      if (settled) {
        return;
      }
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
          if (!isText || collected >= MAX_PROBE_BYTES) {
            return;
          }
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
      req.destroy();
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

export { auditSuiteCompatibility, rescopeAuditWithSample, probeOriginMode, SPEC_FILE_RE, type Audit };

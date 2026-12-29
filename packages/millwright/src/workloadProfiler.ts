import type { AutotuneReport, FileConfig, Profile } from './types/contracts.js';
import {
  runSampleMeasurement,
  stripConflictingSampleArgs,
  firstErrorLine,
  FIXED_BASELINE_MIB,
  MIN_MIB_PER_WORKER,
  type Sample,
} from './sampleMeasurement.js';
import {
  auditSuiteCompatibility,
  rescopeAuditWithSample,
  probeOriginMode,
  SPEC_FILE_RE,
  type Audit,
} from './compatibilityAudit.js';
import fs from 'node:fs';

import os from 'node:os';
import path from 'node:path';
import { validateAndNormalizeConfig } from './configLoader.js';
import { runAutotune, formatAutotune } from './autotuner.js';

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

interface RunnerSizing {
  vcpus: number;
  ramGiB: number;
  usableRamMiB: number;
  effectiveMiBPerWorker: number;
  ramCeilingWorkers: number;
  cpuCeilingWorkers: number;
  bottleneck: string;
  safeWorkers: number;
  nodeHosts: number;
  rendererLimit: number | null;
  estimatedPeakMiB: number;
  projectedNodeUtilPct: number | null;
  projectedTestsPerMin: null;
  projectedTestsPerMinPerGiB: null;
}

interface Recommendations {
  recommendedProfile: Profile;
  detectedOriginMode: string;
  reasons: string[];
  runnerSizing: {
    runner2vcpu8gib: RunnerSizing;
    runner4vcpu16gib: RunnerSizing;
  };
  nodeHosts: {
    defaultRecommended: number;
    on4vcpuRecommended: number;
    guidance: string;
  };
  fleetSizing: {
    workStealingRecommended: boolean;
    durationSkew: number | null;
    maxMs: number | null;
    guidance: string;
  };
  recommendedConfig: FileConfig;
}

interface ProfileReport {
  schemaVersion: number;
  timestamp: string;
  mode: 'static-only' | 'full';
  compatibility: Audit;
  sample: Sample | null;
  recommendations: Recommendations;
  recommendedConfig: FileConfig;
  writtenConfigPath: string | null;
}

function sampleSize(name: string, raw: string) {
  const count = Number(raw);
  if (name === '--sample-tests' && (!Number.isSafeInteger(count) || count < 1)) {
    throw new Error('Expected a positive integer for --sample-tests');
  }
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`[millwright] Invalid --sample-workers="${raw}" (expected positive integer)`);
  }
  return count;
}

function configOutput(arg: string, next: string | undefined) {
  if (arg.includes('=')) {
    return { path: arg.slice('--write-config='.length).trim() || 'millwright.config.json', skip: 0 };
  }
  if (next && !next.startsWith('-') && !SPEC_FILE_RE.test(next)) {
    return { path: next, skip: 1 };
  }
  return { path: 'millwright.config.json', skip: 0 };
}

function parseProfileCliArgs(argv: string[], defaultSampleWorkers = Math.min(4, Math.max(2, os.cpus().length))) {
  const options = {
    autotune: false,
    staticOnly: false,
    jsonOutput: false,
    sampleWorkers: defaultSampleWorkers,
    sampleTests: undefined as number | undefined,
    writeConfigPath: null as string | null,
    playwrightArgs: [] as string[],
  };
  function consume(i: number) {
    const arg = argv[i];
    if (arg === '--autotune') {
      options.autotune = true;
    } else if (arg === '--static-only') {
      options.staticOnly = true;
    } else if (arg === '--json') {
      options.jsonOutput = true;
    } else {
      const [name] = arg.split('=', 1);
      if (name === '--write-config') {
        const output = configOutput(arg, argv[i + 1]);
        options.writeConfigPath = output.path;
        return i + output.skip;
      }
      if (name === '--sample-workers' || name === '--sample-tests') {
        const raw = arg.includes('=') ? arg.slice(name.length + 1) : argv[++i];
        const key = name === '--sample-workers' ? 'sampleWorkers' : 'sampleTests';
        options[key] = sampleSize(name, raw ?? '');
      } else {
        options.playwrightArgs.push(arg);
      }
    }
    return i;
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') {
      options.playwrightArgs.push(...argv.slice(i + 1));
      break;
    }
    i = consume(i);
  }
  const { autotune, staticOnly, sampleTests } = options;
  if (autotune && staticOnly) {
    throw new Error('--autotune cannot run with --static-only');
  }
  if (sampleTests && !autotune) {
    throw new Error('--sample-tests requires --autotune');
  }
  return options;
}

function chooseProfile(audit: Audit, sample: Sample | null, reasons: string[]): Profile {
  const { effectivePackablePct: packablePct, detectedOriginMode } = audit;
  if (audit.hasProcessChdir) {
    reasons.push('process.chdir() detected — requires OS process isolation ("compat").');
    return 'compat';
  }
  if (!sample) {
    reasons.push(
      'Static-only audit found no virtual-worker blockers — using "balanced" default (run without --static-only to measure I/O wait).',
    );
    return 'balanced';
  }
  const isIoBound = sample.ioWaitPct >= 40 || sample.testWallToCpuRatio >= 1.6;
  if (packablePct >= 50 && isIoBound) {
    reasons.push(
      `Suite is ${packablePct}% packable with high I/O wait (${sample.ioWaitPct}% I/O wait, ${sample.testWallToCpuRatio}x test-wall/CPU ratio) — use --autotune to verify packed throughput.`,
    );
    if (detectedOriginMode === 'rewrite') {
      reasons.push(
        audit.originModeProbe?.reason ||
          'Server requires canonical Host/origin — configuring packRenderers.originMode: "rewrite".',
      );
    }
    return 'io-dense';
  }
  explainBalanced(sample, isIoBound, packablePct, reasons);
  return 'balanced';
}

function explainBalanced(sample: Sample, isIoBound: boolean, packablePct: number, reasons: string[]) {
  const hasHeavyCachedBundles = Boolean(sample.assetCache && sample.assetCache.cachedBytes >= 256 * 1024);
  const isChromiumHeavy = sample.chromiumCpuSec >= Math.max(0.4, sample.coordinatorCpuSec * 2.5);
  if (!isIoBound && (hasHeavyCachedBundles || isChromiumHeavy)) {
    reasons.push(
      `Using "balanced" (${sample.chromiumCpuSec}s Chromium CPU vs ${sample.coordinatorCpuSec}s Node CPU). CPU use and asset size do not show that V8 can reuse bytecode after the HTTP cache reset.`,
    );
  } else {
    if (packablePct < 50) {
      reasons.push(
        `Packable qualification is ${packablePct}% (due to config/spec context options) — using "balanced" virtual-worker preset.`,
      );
    } else {
      reasons.push('Mixed CPU/I/O workload — using "balanced" virtual-worker + asset-cache + lazy-paint preset.');
    }
  }
}

function workerMemory(profile: Profile, measured: number) {
  if (profile === 'io-dense') {
    return Math.max(MIN_MIB_PER_WORKER, Math.round(measured * 0.45));
  }
  if (profile === 'compat') {
    return Math.max(120, Math.round(measured * 1.4));
  }
  return measured;
}

function buildRecommendations(audit: Audit, sample: Sample | null): Recommendations {
  const reasons: string[] = [];
  const recommendedProfile = chooseProfile(audit, sample, reasons);
  const detectedOriginMode = audit.detectedOriginMode === 'rewrite' ? 'rewrite' : 'passthrough';
  const effectiveMiBPerWorker = workerMemory(recommendedProfile, sample?.estimatedMiBPerWorker ?? 80);
  const baseMiB = recommendedProfile === 'compat' ? 220 : FIXED_BASELINE_MIB;
  const ioRatio = sample ? Math.max(1, sample.testWallToCpuRatio) : 1.5;

  function projectHosts(safeWorkers: number, vcpus: number) {
    let nodeHosts = 1;
    let projectedNodeUtilPct = null;
    if (sample && sample.sampleWorkers > 0) {
      const scale = safeWorkers / sample.sampleWorkers;
      projectedNodeUtilPct = Number(Math.min(400, sample.nodeUtilPct * Math.min(scale, 6)).toFixed(1));
      const sustainedSaturation =
        sample.wallSec >= 3 && (sample.nodeUtilPct >= 75 || (safeWorkers >= 32 && projectedNodeUtilPct >= 75));
      if (vcpus >= 4 && recommendedProfile !== 'compat' && (sample.elP95Ms >= 25 || sustainedSaturation)) {
        nodeHosts = 2;
      }
    }
    return { nodeHosts, projectedNodeUtilPct };
  }
  function sizeRunner(vcpus: number, ramGiB: number) {
    const usableMiB = ramGiB * 1024 * 0.65;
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

    const rendererLimit = recommendedProfile === 'io-dense' ? Math.max(2, Math.min(8, vcpus * 2)) : null;

    const { nodeHosts, projectedNodeUtilPct } = projectHosts(safeWorkers, vcpus);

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
      projectedTestsPerMin: null,
      projectedTestsPerMinPerGiB: null,
    };
  }

  const runner2vcpu8gib = sizeRunner(2, 8);
  const runner4vcpu16gib = sizeRunner(4, 16);

  const nodeHostsGuidance =
    runner4vcpu16gib.nodeHosts > 1
      ? 'Use nodeHosts: 1 on 2-vCPU runners; set nodeHosts: 2 on >=4-vCPU runners (projected Node coordinator saturation).'
      : 'Keep nodeHosts: 1 (default) on both 2-vCPU and 4-vCPU runners — coordinator headroom is healthy (Phase 3C empirical guidance).';

  const fleetSizing = fleetAdvice(sample);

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
    fleetSizing,
    recommendedConfig,
  };
}

function fleetAdvice(sample: Sample | null) {
  const durationSkew = sample ? sample.durationSkew : null;
  const maxMs = sample ? sample.maxMs : null;
  const workStealingRecommended = Boolean(sample && (sample.durationSkew >= 3.0 || sample.maxMs >= 10000));
  let guidance =
    'Run without --static-only to measure duration skew and evaluate `millwright coord` dynamic work-stealing.';
  if (sample) {
    guidance = workStealingRecommended
      ? `High duration skew detected (${sample.durationSkew}x max/p50; max=${sample.maxMs}ms vs p50=${sample.p50Ms}ms) — static --shard=1/N wastes CI runner minutes waiting on stragglers; use \`millwright coord\` dynamic work-stealing.`
      : `Duration skew is balanced (${sample.durationSkew}x max/p50; max=${sample.maxMs}ms) — single-runner high density or static sharding is efficient; add \`millwright coord\` if suite grows skewed.`;
  }
  return { workStealingRecommended, durationSkew, maxMs, guidance };
}

function formatRunnerBottleneck(runner: RunnerSizing, sample: Sample | null) {
  const bLabel = runner.bottleneck === 'balanced' ? 'balanced' : runner.bottleneck.toUpperCase();
  const ioSuffix = sample ? `, ${sample.ioWaitPct}% I/O wait` : '';
  return `RAM ceiling: ~${runner.ramCeilingWorkers}w, CPU/I/O ceiling: ~${runner.cpuCeilingWorkers}w — bottleneck: ${bLabel}${ioSuffix}`;
}

function formatCompatibility(lines: string[], c: Audit, originMode: string) {
  const protocol = c.targetProtocol;
  lines.push('=== Millwright Workload Profile ===');
  lines.push('');
  lines.push('1. Compatibility Matrix');
  lines.push(
    `   Config:               ${c.configPath || '(not found; scanned cwd)'}${c.baseConfigPath ? ` (base: ${c.baseConfigPath})` : ''}`,
  );
  lines.push(
    `   Specs scanned:        ${c.specFilesCount} spec(s), ${c.setupFilesCount} setup(s) under ${c.scanRoot}${c.scopedToExecuted ? ' (executed specs)' : ''}`,
  );
  lines.push(
    `   Virtual workers:      ${c.hasProcessChdir ? `BLOCKED (process.chdir in ${c.processChdirFiles.join(', ')})` : 'COMPATIBLE (no process.chdir)'}`,
  );
  lines.push(
    `   Target protocol:      ${protocol}${protocol === 'https' || protocol === 'mixed' ? ' (HTTPS tunnels by default)' : ''}`,
  );
  lines.push(`   Pack origin mode:     ${originMode}${c.originModeProbe ? ` (${c.originModeProbe.reason})` : ''}`);
  lines.push(
    `   Pack qualification:   ${c.packableFilePct}% files packable (${c.packableFilesCount}/${c.specFilesCount}), effective=${c.effectivePackablePct}%`,
  );
  if (c.configNonPackableReasons.length > 0) {
    lines.push(`   Config pack blockers: ${c.configNonPackableReasons.join(', ')}`);
  }
  if (c.isolateTests.length > 0) {
    lines.push(`   Auto isolateTests:    [${c.isolateTests.join(', ')}]`);
  }
  lines.push(
    `   Timewarp default:     false (${c.clockSensitiveFiles.length > 0 ? `clock/duration checks in ${c.clockSensitiveFiles.length} file(s)` : 'opt-in only'})`,
  );
}

function formatFailures(lines: string[], s: Sample) {
  if (s.testsFailed > 0) {
    lines.push('');
    lines.push(
      `   WARNING: Sample run had ${s.testsFailed} failed test(s) — timing and concurrency metrics may be skewed by failures:`,
    );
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
}

function formatMeasurement(lines: string[], s: Sample | null) {
  lines.push('');
  lines.push('2. Measured Concurrency Density & Skew');
  if (!s) {
    lines.push('   (skipped — --static-only mode)');
  } else {
    const nonGreen = s.testsFailed > 0 || s.exitCode !== 0;
    lines.push(
      `   Sample run:           ${s.testsPassed}/${s.testsTotal} passed (${s.testsFailed} failed) in ${s.wallSec}s at ${s.sampleWorkers}w (${s.workerIsolation})${nonGreen ? '  [NON-GREEN]' : ''}`,
    );
    formatFailures(lines, s);
    lines.push(
      `   Duration & skew:      p50=${s.p50Ms}ms  p95=${s.p95Ms}ms  max=${s.maxMs}ms  skew=${s.durationSkew}x`,
    );
    lines.push(
      `   Memory footprint:     peak PSS=${s.peakPssMiB} MiB  (~${s.estimatedMiBPerWorker} MiB/worker, peak procs=${s.peakProcs}, renderers=${s.peakRendererProcs})`,
    );
    lines.push(
      `   I/O vs CPU ratio:     ${s.ioWaitPct}% I/O wait (${s.testWallToCpuRatio}x test-wall/CPU; total CPU=${s.totalCpuSec}s: node=${s.coordinatorCpuSec}s, chromium=${s.chromiumCpuSec}s)`,
    );
    lines.push(
      `   Node coordinator:     CPU util=${s.nodeUtilPct}%  event-loop p95=${s.elP95Ms}ms  max=${s.elMaxMs}ms`,
    );
    if (s.assetCache) {
      lines.push(
        `   HTTP asset cache:     hits=${s.assetCache.hits} misses=${s.assetCache.misses} hitRate=${s.assetCache.hitRatePct}% saved=${Math.round(s.assetCache.bytesSaved / 1024)} KiB tunnels=${s.assetCache.tunnels}`,
      );
    }
    let nonGreenTag = '';
    if (s.testsFailed > 0) {
      nonGreenTag = `  [NON-GREEN: ${s.testsFailed} failed]`;
    } else if (s.exitCode !== 0) {
      nonGreenTag = `  [NON-GREEN: exit=${s.exitCode}]`;
    }
    lines.push(
      `   Concurrency density:  ${s.testsPerMin} tests/min  |  ${s.testsPerMinPerGiB} tests/min/GiB${nonGreenTag}`,
    );
  }
}

function formatProfileReport(report: ProfileReport | AutotuneReport) {
  if (report.mode === 'autotune') {
    return formatAutotune(report);
  }
  const { compatibility: c, sample: s, recommendations: r, writtenConfigPath } = report;
  const lines: string[] = [];
  const originMode = c.detectedOriginMode || r.detectedOriginMode || 'passthrough';
  formatCompatibility(lines, c, originMode);
  formatMeasurement(lines, s);

  lines.push('');
  lines.push('3. Runner & Fleet Sizing');
  const r2 = r.runnerSizing.runner2vcpu8gib;
  const r4 = r.runnerSizing.runner4vcpu16gib;
  lines.push(`   Recommended profile:  ${r.recommendedProfile}`);
  for (const reason of r.reasons) {
    lines.push(`     - ${reason}`);
  }
  lines.push(
    `   2-vCPU / 8 GiB CI:    up to ${r2.safeWorkers} workers, nodeHosts=${r2.nodeHosts}${r2.rendererLimit ? `, rendererLimit=${r2.rendererLimit}` : ''} (${formatRunnerBottleneck(r2, s)}; ~${r2.estimatedPeakMiB} MiB est. peak)`,
  );
  lines.push(
    `   4-vCPU / 16 GiB CI:   up to ${r4.safeWorkers} workers, nodeHosts=${r4.nodeHosts}${r4.rendererLimit ? `, rendererLimit=${r4.rendererLimit}` : ''} (${formatRunnerBottleneck(r4, s)}; ~${r4.estimatedPeakMiB} MiB est. peak)`,
  );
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

function profileDefaults(options: ProfileOptions) {
  const {
    autotune = false,
    sampleTests = 12,
    budget,
    cwd = process.cwd(),
    playwrightArgs = [],
    sampleWorkers = Math.min(4, Math.max(2, os.cpus().length)),
    staticOnly = false,
    writeConfigPath = null,
    millwrightBin = path.resolve(__dirname, '../bin/millwright.mjs'),
    env = process.env,
  } = options;
  return {
    autotune,
    sampleTests,
    budget,
    cwd,
    playwrightArgs,
    sampleWorkers,
    staticOnly,
    writeConfigPath,
    millwrightBin,
    env,
  };
}
// @provenance rule: rule_mw_workload_profiler_audit
async function runWorkloadProfile(options: ProfileOptions = {}): Promise<ProfileReport | AutotuneReport> {
  const {
    autotune,
    sampleTests,
    budget,
    cwd,
    playwrightArgs,
    sampleWorkers,
    staticOnly,
    writeConfigPath,
    millwrightBin,
    env,
  } = profileDefaults(options);
  if (autotune) {
    const { effectiveCpus, effectiveMemGiB } = budget || (await import('./cgroup.mjs')).detectResourceBudget();
    return runAutotune(
      {
        cwd,
        sampleTests,
        sampleWorkers,
        writeConfigPath,
        cpus: effectiveCpus,
        memoryMiB: Math.floor(effectiveMemGiB * 1024 * 0.65),
        playwrightArgs: stripConflictingSampleArgs(playwrightArgs),
      },
      (flags, args) =>
        runSampleMeasurement({
          cwd,
          flags,
          playwrightArgs: args,
          sampleWorkers,
          workerIsolation: 'virtual',
          millwrightBin,
          env,
          includeTestDetails: true,
        }),
    );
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
    mode: staticOnly ? ('static-only' as const) : ('full' as const),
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

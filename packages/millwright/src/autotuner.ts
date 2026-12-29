import type {
  AutotuneOptions,
  AutotuneReport,
  CandidateName,
  FileConfig,
  Measure,
  Probe,
} from './types/contracts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliOverrides, validateAndNormalizeConfig } from './configLoader.js';

function modes(cpus: number): { name: CandidateName; config: FileConfig; flags: string[] }[] {
  const rendererLimit = cpus >= 4 ? 8 : 4;
  const common = { assetCache: true, lazyPaint: true, browserRoots: 'auto' as const };
  const flags = ['--asset-cache', '--lazy-paint', '--browser-roots=auto'];
  return [
    { name: 'default', config: common, flags },
    { name: 'v8-code-cache', config: { ...common, v8CodeCache: true }, flags: [...flags, '--v8-code-cache'] },
    {
      name: 'packed-v8cc',
      config: {
        ...common,
        packV8cc: true,
        packRenderers: { enabled: true, originMode: 'rewrite', rendererLimit },
      },
      flags: [
        ...flags,
        '--pack-renderers',
        '--pack-v8cc',
        '--pack-origin-mode=rewrite',
        `--renderer-limit=${rendererLimit}`,
      ],
    },
    ...(cpus >= 4
      ? [
          {
            name: 'node-hosts=2' as const,
            config: { ...common, nodeHosts: 2 },
            flags: [...flags, '--node-hosts=2'],
          },
        ]
      : []),
  ];
}

function probeFailure(p: Probe, slice: string[]) {
  if (p.exitCode === 137) {
    return 'exit 137 (SIGKILL / possible OOM)';
  }
  if (p.oomKills) {
    return 'OOM kill during probe';
  }
  if (p.testsFailed) {
    return `${p.testsFailed}/${slice.length} tests failed (${p.failedTests[0]?.error || 'unknown'})`;
  }
  if (p.runErrors.length) {
    return p.runErrors[0];
  }
  if (p.exitCode || !p.reportParsed) {
    return `exit ${p.exitCode}: ${p.stderrSnippet || 'missing report'}`;
  }
  return null;
}

function rejection(p: Probe, slice: string[], memoryMiB: number) {
  const failure = probeFailure(p, slice);
  if (failure) {
    return failure;
  }
  if (p.testList.length !== slice.length || [...p.testList].sort().some((name, i) => name !== slice[i])) {
    return 'different test slice';
  }
  if (p.testsPassed !== slice.length) {
    return `${p.testsPassed}/${slice.length} passed`;
  }
  if (!(p.peakPssMiB > 0)) {
    return 'memory measurement unavailable';
  }
  if (p.peakPssMiB > memoryMiB) {
    return `memory exceeds ${memoryMiB} MiB`;
  }
  if (p.durationsMs.length !== slice.length || !p.wallSec) {
    return 'incomplete timings';
  }
  return null;
}

function quote(arg: string) {
  return /^[\w=./:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

async function discoverSample(playwrightArgs: string[], sampleTests: number, measure: Measure) {
  if (parseCliOverrides(playwrightArgs).passthrough.length !== playwrightArgs.length) {
    throw new Error('Autotune controls Millwright flags; pass only Playwright arguments');
  }
  if (
    playwrightArgs.some((a) => /^--(list|test-list|shard|repeat-each|retries|ui|debug|last-failed)(=|$)/.test(a))
  ) {
    throw new Error('Autotune controls test selection and retries; use file, project or grep filters');
  }
  const args = [...playwrightArgs, '--retries=0', '--repeat-each=1'];
  const listing = await measure([], [...args, '--list']);
  if (listing.exitCode || listing.runErrors.length || !listing.testList.length) {
    throw new Error(`Autotune discovery failed: ${listing.runErrors[0] || listing.stderrSnippet || 'no tests'}`);
  }
  const all = listing.testList.sort();
  const count = Math.min(sampleTests, all.length);
  const slice = Array.from(
    { length: count },
    (_, i) => all[Math.floor((i * (all.length - 1)) / Math.max(1, count - 1))],
  );
  if (slice.some((line) => /[\r\n]/.test(line))) {
    throw new Error('Cannot sample multiline test titles');
  }

  return { args, slice, count };
}

async function probeModes(options: AutotuneOptions, measure: Measure, args: string[], slice: string[]) {
  const { cpus, memoryMiB } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-autotune-'));
  const arms = modes(cpus).map((mode) => ({ ...mode, probes: [] as Probe[] }));
  try {
    const list = path.join(dir, 'tests.txt');
    fs.writeFileSync(list, slice.join('\n'));
    for (const order of [arms, [...arms].reverse()]) {
      for (const arm of order) {
        if (arm.probes.some((p) => rejection(p, slice, memoryMiB))) {
          continue;
        }
        arm.probes.push(await measure(arm.flags, [...args, `--test-list=${list}`]));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return arms;
}
// @provenance rule: rule_mw_autotune
async function runAutotune(options: AutotuneOptions, measure: Measure): Promise<AutotuneReport> {
  const { cwd, memoryMiB, sampleWorkers, sampleTests, playwrightArgs, writeConfigPath } = options;

  const { args, slice, count } = await discoverSample(playwrightArgs, sampleTests, measure);
  const arms = await probeModes(options, measure, args, slice);
  const candidates = arms.map(({ name, probes }) => {
    const wallSec = probes.reduce((sum, p) => sum + p.wallSec, 0);
    const passed = probes.reduce((sum, p) => sum + p.testsPassed, 0);
    const peakMiB = Math.max(...probes.map((p) => p.peakPssMiB));
    const p95Ms = Math.max(...probes.map((p) => p.durationsMs[Math.ceil(p.durationsMs.length * 0.95) - 1] ?? 0));
    const disqualified = probes.map((p) => rejection(p, slice, memoryMiB)).find(Boolean) ?? null;
    return {
      name,
      passed,
      total: count * probes.length,
      wallSec,
      testsPerMin: (passed * 60) / wallSec,
      p95Ms,
      peakMiB,
      disqualified,
    };
  });
  const { p95LimitMs, best } = rank(candidates);
  const mode = arms.find((a) => a.name === best?.name);
  const recommendedConfig = mode?.config ?? null;
  const flags = mode ? ['--no-config', ...mode.flags] : [];
  const command = mode
    ? ['millwright', ...flags, 'test', ...playwrightArgs, `--workers=${sampleWorkers}`].map(quote).join(' ')
    : null;
  let writtenConfigPath = null;
  if (recommendedConfig) {
    validateAndNormalizeConfig(recommendedConfig);
    if (writeConfigPath) {
      writtenConfigPath = path.resolve(cwd, writeConfigPath);
      fs.mkdirSync(path.dirname(writtenConfigPath), { recursive: true });
      fs.writeFileSync(writtenConfigPath, JSON.stringify(recommendedConfig, null, 2) + '\n');
    }
  }
  return {
    schemaVersion: 1,
    mode: 'autotune',
    slice,
    sampleWorkers,
    memoryMiB,
    p95LimitMs,
    candidates,
    winner: mode?.name ?? null,
    flags,
    command,
    recommendedConfig,
    writtenConfigPath,
  };
}

function rank(candidates: AutotuneReport['candidates']) {
  const eligible = candidates.filter((c) => !c.disqualified);
  const p95LimitMs = eligible.length ? 2 * Math.max(1, eligible[0].p95Ms) : null;
  for (const c of eligible) {
    if (p95LimitMs !== null && c.p95Ms > p95LimitMs) {
      c.disqualified = `p95 exceeds ${p95LimitMs}ms`;
    }
  }
  const best = eligible.filter((c) => !c.disqualified).sort((a, b) => b.testsPerMin - a.testsPerMin)[0];
  return { p95LimitMs, best };
}

function verdict(c: AutotuneReport['candidates'][number], winner: AutotuneReport['winner']) {
  if (c.disqualified) {
    return `disqualified: ${c.disqualified}`;
  }
  return c.name === winner ? 'fastest' : 'pass';
}

function formatAutotune(report: AutotuneReport) {
  const rows = [
    ['Candidate', 'Pass', 'Wall', 'Tests/min', 'p95', 'Peak MiB', 'Verdict'],
    ...report.candidates.map((c) => [
      c.name,
      `${c.passed}/${c.total}`,
      `${c.wallSec.toFixed(2)}s`,
      c.testsPerMin.toFixed(1),
      `${c.p95Ms}ms`,
      String(c.peakMiB),
      verdict(c, report.winner),
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return [
    `Autotune: ${report.slice.length} tests × 2 rounds, ${report.sampleWorkers} workers`,
    ...rows.map((row) =>
      row
        .map((v, i) => v.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    ),
    report.command || 'No qualifying configuration.',
    ...(report.recommendedConfig ? [JSON.stringify(report.recommendedConfig, null, 2)] : []),
    ...(report.writtenConfigPath ? [`Wrote ${report.writtenConfigPath}`] : []),
  ].join('\n');
}

export { runAutotune, formatAutotune };

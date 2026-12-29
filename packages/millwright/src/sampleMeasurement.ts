import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JSONReport, JSONReportSuite, JSONReportTestResult } from '@playwright/test/reporter';
import type { CacheStats } from './assetCache.js';
import type { Probe, WorkerIsolation } from './types/contracts.js';

interface MeasurementOptions {
  cwd: string;
  playwrightArgs: string[];
  sampleWorkers: number;
  millwrightBin: string;

  flags?: string[];
  includeTestDetails?: boolean;
  workerIsolation: WorkerIsolation;
  env?: NodeJS.ProcessEnv;
}

interface CoordinatorProbe {
  cpuSec: number;
  elP50Ms: number;
  elP95Ms: number;
  elP99Ms: number;
  elMaxMs: number;
  assetCacheStats?: CacheStats;
}

interface Sample {
  sampleWorkers: number;
  workerIsolation: WorkerIsolation;
  wallSec: number;
  testsTotal: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  failedTests: {
    title: string;
    file: string;
    status: string;
    error: string;
  }[];
  runErrors: string[];
  reportedConfigFile: string | null;
  reportedRootDir: string | null;
  reportedTestDirs: string[];
  reportedBaseUrls: string[];
  executedSpecFiles: string[];
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  durationSkew: number;
  slowestTests: {
    title: string;
    file: string;
    durationMs: number;
  }[];
  sumTestWallMs: number;
  peakPssMiB: number;
  peakProcs: number;
  peakRendererProcs: number;
  peakPssRoleMiB: {
    [k: string]: number;
  };
  estimatedMiBPerWorker: number;
  coordinatorCpuSec: number;
  chromiumCpuSec: number;
  totalCpuSec: number;
  totalCpuMs: number;
  testWallToCpuRatio: number;
  ioWaitPct: number;
  nodeUtilPct: number;
  elP50Ms: number;
  elP95Ms: number;
  elP99Ms: number;
  elMaxMs: number;
  testsPerMin: number;
  testsPerMinPerGiB: number;
  assetCache: {
    hits: number;
    misses: number;
    bypassed: number;
    tunnels: number;
    entries: number;
    cachedBytes: number;
    bytesSaved: number;
    hitRatePct: number;
  } | null;
  stderrSnippet: string | null;
  testList?: string[] | undefined;
  durationsMs?: number[] | undefined;
  oomKills?: number | undefined;
  exitCode: number;
  reportParsed: boolean;
}

type JSONReportTest = JSONReportSuite['specs'][number]['tests'][number];

type TestRecord = { title: string; file: string; durationMs: number; status: string };
type WithBaseUrl = { use?: { baseURL?: string } };
type Report = Omit<JSONReport, 'config'> & {
  config: WithBaseUrl & {
    configFile?: string;
    rootDir?: string;
    projects?: (JSONReport['config']['projects'][number] & WithBaseUrl)[];
  };
};

const CLK_TCK = 100;
const SAMPLE_INTERVAL_MS = 200;
const FIXED_BASELINE_MIB = 160;
const MIN_MIB_PER_WORKER = 15;

const PROCESS_ROLES = ['coordinator', 'worker-host', 'browser', 'renderer', 'gpu', 'utility', 'other'];

function classifyCmdline(cmd: string) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('millwright.mjs')) {
    return 'coordinator';
  }
  if (trimmed.includes('workerHostEntry.js')) {
    return 'worker-host';
  }
  if (trimmed.includes('type=renderer')) {
    return 'renderer';
  }
  if (trimmed.includes('type=gpu-process')) {
    return 'gpu';
  }
  if (trimmed.includes('type=utility') || trimmed.includes('type=zygote')) {
    return 'utility';
  }
  if (trimmed.includes('headless') || trimmed.includes('chrome')) {
    return 'browser';
  }
  return 'other';
}

class ProcessTreeTracker {
  private readonly pidInfo = new Map<number, { role: string | null; cpuSec: number }>();
  private readonly knownTreePids: Set<number>;
  private peakPssMiB = 0;
  private peakProcs = 0;
  private peakRendererProcs = 0;
  private readonly peakPssRoleMiB = Object.fromEntries(PROCESS_ROLES.map((role) => [role, 0]));
  private sampleCount = 0;
  constructor(private readonly rootPid: number) {
    this.knownTreePids = new Set([rootPid]);
  }
  private processTree(entries: string[]) {
    const children = new Map<number, number[]>();
    const statMap = new Map<number, { ppid: number; pgrp: number; cpuSec: number }>();

    for (const name of entries) {
      if (!/^\d+$/.test(name)) {
        continue;
      }
      const pid = Number(name);
      try {
        const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = st.lastIndexOf(')');
        if (rp < 0) {
          continue;
        }
        const fields = st.slice(rp + 2).split(' ');
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        const utime = Number(fields[11]);
        const stime = Number(fields[12]);
        const cpuSec = (utime + stime) / CLK_TCK;
        statMap.set(pid, { ppid, pgrp, cpuSec });
        if (!children.has(ppid)) {
          children.set(ppid, []);
        }
        children.get(ppid)!.push(pid);
      } catch {
        continue;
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
    for (const p of this.knownTreePids) {
      enqueue(p);
    }
    for (const [p, st] of statMap.entries()) {
      if (st.pgrp === this.rootPid) {
        enqueue(p);
      }
    }
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const c of children.get(cur) || []) {
        enqueue(c);
      }
    }
    return { aliveTree, statMap };
  }
  private processRole(pid: number, cpuSec: number) {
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
        if (detected !== null) {
          info.role = detected;
        }
      } catch {
        info.role = null;
      }
    }
    info.cpuSec = Math.max(cpuSec, info.cpuSec);
    return info.role || 'other';
  }
  private readPss(pid: number) {
    try {
      const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      const m = rollup.match(/^Pss:\s+(\d+)/m);
      return m ? Number(m[1]) : 0;
    } catch {
      return 0;
    }
  }
  sample() {
    this.sampleCount++;
    let entries;
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return;
    }
    const { aliveTree, statMap } = this.processTree(entries);
    let totalPssKb = 0;
    const liveRolePssKb = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));
    const liveRoleCounts = Object.fromEntries(PROCESS_ROLES.map((r) => [r, 0]));

    for (const pid of aliveTree) {
      const role = this.processRole(pid, statMap.get(pid)?.cpuSec ?? 0);
      liveRoleCounts[role]++;
      const pssKb = this.readPss(pid);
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
    if (aliveTree.size > this.peakProcs) {
      this.peakProcs = aliveTree.size;
    }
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
    const totalCpuSec = Number(
      Object.values(cpuByRoleSec)
        .reduce((a, b) => a + b, 0)
        .toFixed(2),
    );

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
  if (!sorted.length) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function stripAnsi(str: string) {
  return str.replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'), '');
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
  const fallback = status === 'timedOut' ? 'Test timed out' : 'Test failed';
  if (!result) {
    return fallback;
  }
  const raw = result.error;
  const text = raw?.message || result.errors?.[0]?.message || raw?.value || raw?.stack;
  return text ? firstErrorLine(text, fallback) : fallback;
}

function resolveReportedSpecFile(
  rawFile: string,
  {
    rootDir,
    projectTestDir,
    allTestDirs,
    cwd,
  }: { rootDir: string | null; projectTestDir: string | null; allTestDirs: string[]; cwd: string },
) {
  if (!rawFile || typeof rawFile !== 'string') {
    return null;
  }
  const candidates = [];
  if (path.isAbsolute(rawFile)) {
    candidates.push(rawFile);
  } else {
    if (projectTestDir) {
      candidates.push(path.resolve(projectTestDir, rawFile));
    }
    if (rootDir) {
      candidates.push(path.resolve(rootDir, rawFile));
    }
    for (const td of allTestDirs) {
      candidates.push(path.resolve(td, rawFile));
    }
    if (cwd) {
      candidates.push(path.resolve(cwd, rawFile));
    }
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function isReport(value: unknown): value is Report {
  return !!value && typeof value === 'object' && 'suites' in value && Array.isArray(value.suites);
}

function readReport(stdout: string) {
  if (typeof stdout !== 'string' || !stdout) {
    return null;
  }
  const end = stdout.lastIndexOf('}');
  const starts = [stdout.indexOf('{\n  "config":'), stdout.indexOf('{')];
  const candidates = [stdout, ...starts.filter((i) => i >= 0 && i < end).map((i) => stdout.slice(i, end + 1))];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isReport(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function reportPaths(json: Report) {
  const reportedConfigFile = typeof json.config?.configFile === 'string' ? json.config.configFile : null;
  const reportedRootDir = typeof json.config?.rootDir === 'string' ? json.config.rootDir : null;
  const testDirSet = new Set<string>();
  const baseUrlSet = new Set<string>();
  const projectTestDirById = new Map<string, string>();
  const projectTestDirByName = new Map<string, string>();

  function addUrl(use?: WithBaseUrl['use']) {
    if (typeof use?.baseURL === 'string' && use.baseURL) {
      baseUrlSet.add(use.baseURL);
    }
  }
  addUrl(json.config?.use);
  function registerProject(proj: JSONReport['config']['projects'][number] & WithBaseUrl) {
    if (!proj || typeof proj !== 'object') {
      return;
    }
    if (typeof proj.testDir === 'string' && proj.testDir) {
      testDirSet.add(proj.testDir);
      if (proj.id) {
        projectTestDirById.set(proj.id, proj.testDir);
      }
      if (proj.name) {
        projectTestDirByName.set(proj.name, proj.testDir);
      }
    }
    addUrl(proj.use);
  }
  if (Array.isArray(json.config?.projects)) {
    json.config.projects.forEach(registerProject);
  }
  const reportedTestDirs = Array.from(testDirSet);
  const reportedBaseUrls = Array.from(baseUrlSet);

  return {
    reportedConfigFile,
    reportedRootDir,
    reportedTestDirs,
    reportedBaseUrls,
    projectTestDirById,
    projectTestDirByName,
  };
}

function finalStatus(t: JSONReportTest, strict: boolean) {
  const results = Array.isArray(t.results) ? t.results : [];
  const finalRes = results[results.length - 1];
  const status =
    strict && (results.length !== 1 || !Number.isFinite(finalRes?.duration) || !finalRes?.status)
      ? 'failed'
      : finalRes?.status || t.status || 'unknown';
  return { status, finalRes };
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

  const json = readReport(rawStdout);
  if (!json) {
    return empty;
  }
  const {
    reportedConfigFile,
    reportedRootDir,
    reportedTestDirs,
    reportedBaseUrls,
    projectTestDirById,
    projectTestDirByName,
  } = reportPaths(json);
  const executedSpecSet = new Set<string>();

  let testsTotal = 0;
  let testsPassed = 0;
  let testsFailed = 0;
  let testsSkipped = 0;
  const testRecords: TestRecord[] = [];
  const testList: string[] = [];
  const failedTests: { title: string; file: string; status: string; error: string }[] = [];

  function recordTest(t: JSONReportTest, rawSpecFile: string, fullTitle: string, specTitle: string) {
    testList.push(`[${t.projectName || ''}] › ${rawSpecFile} › ${fullTitle}`);
    testsTotal++;
    const projTestDir = projectTestDirById.get(t.projectId) || projectTestDirByName.get(t.projectName) || null;
    const resolvedFile = resolveReportedSpecFile(rawSpecFile, {
      rootDir: reportedRootDir,
      projectTestDir: projTestDir,
      allTestDirs: reportedTestDirs,
      cwd,
    });
    if (resolvedFile) {
      executedSpecSet.add(resolvedFile);
    }
    const { status, finalRes } = finalStatus(t, strict);
    recordResult(status, finalRes, fullTitle, specTitle, rawSpecFile);
  }
  function recordResult(
    status: string,
    finalRes: JSONReportTestResult | undefined,
    fullTitle: string,
    specTitle: string,
    rawSpecFile: string,
  ) {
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
  function walk(suite: JSONReportSuite, parentTitles: string[], inheritedFile: string) {
    const suiteFile = suite.file || inheritedFile;
    const nextTitles = suite.title && suite.title !== suite.file ? [...parentTitles, suite.title] : parentTitles;

    for (const spec of suite.specs || []) {
      const rawSpecFile = spec.file || suiteFile;
      const specTitle = spec.title || '';
      const fullTitle = [...nextTitles, specTitle].filter(Boolean).join(' › ');

      for (const t of spec.tests || []) {
        recordTest(t, rawSpecFile, fullTitle, specTitle);
      }
    }
    for (const child of suite.suites || []) {
      walk(child, nextTitles, suiteFile);
    }
  }

  for (const s of json.suites) {
    walk(s, [], '');
  }

  const runErrors = Array.isArray(json.errors)
    ? json.errors.map((e) => firstErrorLine(e?.message || e?.value || e?.stack || '', 'Run error'))
    : [];

  const durationsMs = testRecords
    .filter((r) => r.status !== 'skipped')
    .map((r) => r.durationMs)
    .sort((a, b) => a - b);

  const sumTestWallMs = Math.round(durationsMs.reduce((a, b) => a + b, 0));
  const p50Ms = percentile(durationsMs, 0.5);
  const p95Ms = percentile(durationsMs, 0.95);
  const maxMs = durationsMs.length > 0 ? Math.round(durationsMs[durationsMs.length - 1]) : 0;
  const durationSkew = durationsMs.length > 0 ? Number((maxMs / Math.max(1, p50Ms)).toFixed(2)) : 1;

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

function oomKillCount() {
  try {
    const group = fs.readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*)$/m)?.[1] || '/';
    const events = fs.readFileSync(path.join('/sys/fs/cgroup', group, 'memory.events'), 'utf8');
    return Number(events.match(/^oom_kill (\d+)/m)?.[1] || 0);
  } catch {
    return 0;
  }
}

function sampleEnvironment(env: NodeJS.ProcessEnv) {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (
      k.startsWith('MILLWRIGHT_') ||
      k.startsWith('PLAYWRIGHT_JSON_OUTPUT_') ||
      k === 'TEST_WORKER_INDEX' ||
      k === 'TEST_PARALLEL_INDEX'
    ) {
      continue;
    }
    cleanEnv[k] = v;
  }
  return cleanEnv;
}

function isProbe(value: unknown): value is CoordinatorProbe {
  return !!value && typeof value === 'object' && 'cpuSec' in value && typeof value.cpuSec === 'number';
}

function readCoordinatorProbe(file: string) {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isProbe(raw) ? raw : null;
  } catch {
    return null;
  }
}

function removeProbe(tmpDir: string) {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    return;
  }
}

function resourceUsage(
  procStats: Pick<Sample, 'coordinatorCpuSec' | 'peakPssMiB' | 'chromiumCpuSec' | 'totalCpuSec'>,
  probeData: CoordinatorProbe | null,
  reportStats: Pick<Sample, 'testsTotal' | 'sumTestWallMs'>,
  sampleWorkers: number,
) {
  const coordinatorCpuSec =
    probeData && typeof probeData.cpuSec === 'number'
      ? Math.max(probeData.cpuSec, procStats.coordinatorCpuSec)
      : procStats.coordinatorCpuSec;
  const chromiumCpuSec = procStats.chromiumCpuSec;
  const totalCpuSec = Number(Math.max(procStats.totalCpuSec, coordinatorCpuSec + chromiumCpuSec).toFixed(2));
  const totalCpuMs = Math.round(totalCpuSec * 1000);

  const effectiveConcurrency = Math.max(1, Math.min(sampleWorkers, reportStats.testsTotal || sampleWorkers));
  const peakPssMiB = procStats.peakPssMiB;
  const estimatedMiBPerWorker =
    peakPssMiB > 0
      ? Math.max(MIN_MIB_PER_WORKER, Math.round((peakPssMiB - FIXED_BASELINE_MIB) / effectiveConcurrency))
      : 64;

  const testWallToCpuRatio = totalCpuMs > 0 ? Number((reportStats.sumTestWallMs / totalCpuMs).toFixed(2)) : 0;
  const ioWaitPct =
    reportStats.sumTestWallMs > 0
      ? Math.max(
          0,
          Math.min(100, Math.round(((reportStats.sumTestWallMs - totalCpuMs) / reportStats.sumTestWallMs) * 100)),
        )
      : 0;
  return {
    coordinatorCpuSec,
    chromiumCpuSec,
    totalCpuSec,
    totalCpuMs,
    peakPssMiB,
    estimatedMiBPerWorker,
    testWallToCpuRatio,
    ioWaitPct,
  };
}

function cacheMetrics(probe: CoordinatorProbe | null) {
  const cache = probe?.assetCacheStats;
  if (!cache) {
    return null;
  }
  const { hits = 0, misses = 0, bypassed = 0, tunnels = 0, entries = 0, cachedBytes = 0, bytesSaved = 0 } = cache;
  const total = hits + misses;
  return {
    hits,
    misses,
    bypassed,
    tunnels,
    entries,
    cachedBytes,
    bytesSaved,
    hitRatePct: total > 0 ? Math.round((hits / total) * 100) : 0,
  };
}

async function measureProcess(cwd: string, nodeArgs: string[], env: NodeJS.ProcessEnv, probeOutPath: string) {
  const t0 = process.hrtime.bigint();
  let stdout = '';
  let stderr = '';
  let exitCode = 1;
  let tracker: ProcessTreeTracker | null = null;
  let interval = null;

  const cleanEnv = sampleEnvironment(env);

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
    if (interval) {
      clearInterval(interval);
    }
    if (tracker) {
      tracker.sample();
    }
  }

  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const wallSec = Number(Math.max(0.01, wallMs / 1000).toFixed(2));

  const probeData = readCoordinatorProbe(probeOutPath);

  const procStats = tracker.finalize();

  return { stdout, stderr, exitCode, wallSec, procStats, probeData };
}

function eventLoopMetrics(probe: CoordinatorProbe | null) {
  const { elP50Ms = 0, elP95Ms = 0, elP99Ms = 0, elMaxMs = 0 } = probe ?? {};
  return { elP50Ms, elP95Ms, elP99Ms, elMaxMs };
}

async function runSampleMeasurement(
  options: MeasurementOptions & { includeTestDetails: true },
): Promise<Sample & Probe>;
async function runSampleMeasurement(options: MeasurementOptions): Promise<Sample>;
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
    '--require',
    probeScriptPath,
    millwrightBin,
    '--no-config',
    `--worker-isolation=${workerIsolation}`,
    ...flags,
    'test',
    ...samplePwArgs,
    `--workers=${sampleWorkers}`,
    '--reporter=json',
  ];

  const { stdout, stderr, exitCode, wallSec, procStats, probeData } = await measureProcess(
    cwd,
    nodeArgs,
    env,
    probeOutPath,
  ).finally(() => removeProbe(tmpDir));
  const reportStats = parsePlaywrightJsonReport(
    stdout,
    cwd,
    includeTestDetails && !samplePwArgs.includes('--list'),
  );

  const {
    coordinatorCpuSec,
    chromiumCpuSec,
    totalCpuSec,
    totalCpuMs,
    peakPssMiB,
    estimatedMiBPerWorker,
    testWallToCpuRatio,
    ioWaitPct,
  } = resourceUsage(procStats, probeData, reportStats, sampleWorkers);
  const nodeUtilPct = Number(Math.min(100, (coordinatorCpuSec / Math.max(0.05, wallSec)) * 100).toFixed(1));
  const testsPerMin = Number(((reportStats.testsTotal / wallSec) * 60).toFixed(1));
  const peakGiB = Math.max(0.05, peakPssMiB / 1024);
  const testsPerMinPerGiB = peakPssMiB > 0 ? Number((testsPerMin / peakGiB).toFixed(1)) : 0;
  const assetCache = cacheMetrics(probeData);

  return {
    exitCode,
    reportParsed: reportStats.parsed,
    ...(includeTestDetails
      ? {
          testList: reportStats.testList,
          durationsMs: reportStats.durationsMs,
          oomKills: Math.max(0, oomKillCount() - initialKills),
        }
      : {}),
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
    ...eventLoopMetrics(probeData),
    testsPerMin,
    testsPerMinPerGiB,
    assetCache,
    stderrSnippet: exitCode !== 0 && stderr ? stderr.trim().slice(-600) : null,
  };
}

export {
  runSampleMeasurement,
  stripConflictingSampleArgs,
  firstErrorLine,
  FIXED_BASELINE_MIB,
  MIN_MIB_PER_WORKER,
  type Sample,
};

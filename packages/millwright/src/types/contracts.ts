import type { Suite } from '@playwright/test/reporter';
import type { TestInfo } from '@playwright/test';
import type { BrowserContext, BrowserContextOptions, LaunchOptions, Page } from 'playwright';

export type Profile = 'compat' | 'balanced' | 'spa-heavy' | 'io-dense';
export type WorkerIsolation = 'virtual' | 'thread' | 'process';
export type OriginMode = 'passthrough' | 'rewrite';
export type SerializedPattern = string | { __re: string; flags?: string };
export type Pattern = SerializedPattern | RegExp;

export interface OriginPolicy {
  mode?: OriginMode;
  hostInvariantAssets?: boolean;
}

export interface PackConfig {
  enabled?: boolean;
  rendererLimit?: string;
  originMode?: OriginMode;
  hostInvariantAssets?: boolean;
  origins?: Record<string, OriginPolicy>;
  isolateTests?: SerializedPattern[];
}

export interface CoordinatorConfig {
  url?: string;
  runId?: string;
  runnerId?: string;
  authToken?: string;
  waitForReclaim?: boolean;
}

export type Flag =
  | 'strictIsolation'
  | 'adaptive'
  | 'schedVerify'
  | 'assetCache'
  | 'warmContexts'
  | 'fastHeadless'
  | 'lazyPaint'
  | 'v8CodeCache'
  | 'packV8cc';

export interface NormalizedConfig extends Partial<Record<Flag, boolean>> {
  profile?: Profile;
  workerIsolation?: WorkerIsolation;
  nodeHosts?: string;
  browserRoots?: string;
  timewarp?: string;
  packRenderers?: PackConfig;
  coordinator?: CoordinatorConfig;
}

export interface FileConfig extends Omit<
  NormalizedConfig,
  'nodeHosts' | 'browserRoots' | 'timewarp' | 'packRenderers'
> {
  nodeHosts?: number | 'auto';
  browserRoots?: number | 'auto';
  timewarp?: number | boolean;
  packRenderers?:
    | boolean
    | (Omit<PackConfig, 'rendererLimit' | 'isolateTests'> & {
        rendererLimit?: number;
        isolateTests?: Pattern[];
      });
}

export interface RuntimeOptions extends Record<Flag, boolean> {
  configPath: string | null;
  profile: string | null;
  workerIsolation: WorkerIsolation;
  nodeHosts: string;
  browserRootsArg: string;
  timewarp: string;
  packRenderers: boolean;
  rendererLimit: string;
  packOriginMode: OriginMode;
  packHostInvariantAssets: boolean;
  packConfig: Required<Omit<PackConfig, 'enabled' | 'rendererLimit'>>;
  coordinatorUrl: string;
  runId: string;
  runnerId: string;
  authToken: string;
  waitForReclaim: boolean;
  printBudget: boolean;
  passthrough: string[];
}

export interface CliOverrides extends Partial<
  Omit<RuntimeOptions, 'packConfig' | 'passthrough' | 'workerIsolation' | 'packOriginMode'>
> {
  configPath?: string;
  profile?: string;
  workerIsolation?: string;
  packOriginMode?: string;
  noConfig?: boolean;
}

export type SchedulerCommand =
  | { cmd: 'init'; workers: number }
  | { cmd: 'admit'; active?: number }
  | { cmd: 'dispatch'; slot: number; job: string; worker_index?: number }
  | { cmd: 'complete'; slot: number; duration_ms: number }
  | { cmd: 'sample' | 'stop' | 'stats' | 'quit' };

interface TargetReply {
  ok: true;
  target_workers: number;
}

export interface SchedulerReplies {
  init: TargetReply & { mem_ratio: number };
  admit: TargetReply & { allow: boolean; active: number; mem_ratio: number };
  dispatch: TargetReply;
  complete: { ok: true };
  sample: TargetReply & { mem_ratio: number; cpu_ratio: number; latency_ratio: number };
  stats: TargetReply & {
    active: number;
    dispatches: number;
    completions: number;
    shed_events: number;
    increase_events: number;
    violations: number;
  };
  stop: { ok: true };
  quit: { ok: true };
}

export type SchedulerReply =
  | SchedulerReplies[keyof SchedulerReplies]
  | { ok: false; violation: string }
  | { ok: false; error: string };

export interface ClaimRequest {
  runner_id: string;
  preferred_worker_hashes: string[];
  wait_for_reclaim: boolean;
}

export type ClaimReply =
  | { action: 'run'; group_key: string; lease_id: number; estimated_ms: number; attempts: number }
  | { action: 'wait'; retry_after_ms: number }
  | { action: 'stop'; reason: string }
  | { action: 'done' };

export interface Lease {
  leaseId: number;
  groupKey: string;
  startMs: number;
  failedCount: number;
  pendingLocalJobs: number;
  aborted?: boolean;
  completionState?: 'submitted' | CompletionResult['state'];
}

export interface AutotuneOptions {
  cwd: string;
  cpus: number;
  memoryMiB: number;
  sampleWorkers: number;
  sampleTests: number;
  playwrightArgs: string[];
  writeConfigPath: string | null;
}

export interface Probe {
  testList: string[];
  testsPassed: number;
  testsFailed: number;
  failedTests: { error: string }[];
  reportParsed: boolean;
  runErrors: string[];
  exitCode: number;
  stderrSnippet: string | null;
  wallSec: number;
  peakPssMiB: number;
  durationsMs: number[];
  oomKills?: number;
}

export type Measure = (flags: string[], args: string[]) => Promise<Probe>;
export type CandidateName = 'default' | 'v8-code-cache' | 'packed-v8cc' | 'node-hosts=2';
export interface AutotuneReport {
  schemaVersion: 1;
  mode: 'autotune';
  slice: string[];
  sampleWorkers: number;
  memoryMiB: number;
  p95LimitMs: number | null;
  candidates: {
    name: CandidateName;
    passed: number;
    total: number;
    wallSec: number;
    testsPerMin: number;
    p95Ms: number;
    peakMiB: number;
    disqualified: string | null;
  }[];
  winner: CandidateName | null;
  flags: string[];
  command: string | null;
  recommendedConfig: FileConfig | null;
  writtenConfigPath: string | null;
}

export type UpstreamProtocol = 'h1' | 'h2';
export interface UpstreamStats extends Record<UpstreamProtocol, number> {
  sockets: number;
  tls: number;
  reused: number;
  errors: Record<string, number>;
  statuses: Record<string, number>;
}

export interface TestGroup {
  projectId: string;
  workerHash: string;
  tests: { id?: string; title?: string; titlePath?: () => string[]; location?: { file: string } }[];
  requireFile?: string;
  __bwLease?: Lease;
}

export type ClaimResult =
  | Exclude<ClaimReply, { action: 'run' }>
  | { action: 'run'; group: TestGroup; lease: Lease };
export interface LeaseRequest {
  runner_id: string;
  lease_id: number;
  group_key: string;
}

export interface CompletionRequest extends LeaseRequest {
  duration_ms: number;
  failed_count: number;
}

export interface HeartbeatRequest {
  runner_id: string;
  lease_ids: number[];
}

export interface HeartbeatReply {
  ok: true;
  renewed: number;
  stop: boolean;
}

export type CompletionResult =
  | { state: 'acknowledged'; accepted: true; stop: boolean; reason?: string }
  | { state: 'rejected'; accepted: false; stop: boolean; reason?: string }
  | { state: 'indeterminate'; accepted: false; stop: false; reason: string };

export type Flights<K, V> = Map<K, Promise<V>>;
export interface BrowserPoolOptions {
  rootCount?: number;
  executablePath?: string;
  launchOptions?: LaunchOptions;
}

export interface WarmContext extends BrowserContext {
  __bwTimewarpApplied?: boolean;
  __bwWarmPage?: Page;
}

export interface WarmEntry {
  context: WarmContext;
  page: Page | null;
}

export interface PackedProfile {
  context: BrowserContext;
  options: BrowserContextOptions;
}

export interface AssetProxy {
  ensureStarted(): Promise<string>;
  launchPin(): string | undefined;
  close(): Promise<void>;
  registerSyntheticOrigin(syntheticHost: string, realHost: string): void;
  unregisterSyntheticOrigin(syntheticHost: string): void;
  getRouterDiagnostics(): { passthroughOriginMismatches?: Record<string, number> };
}

export interface RunnerParams {
  workerIndex: number;
  parallelIndex: number;
  artifactsDir?: string;
}

export type WorkerCommand =
  | { method: '__init__'; params: { processParams: { timeOrigin: number }; runnerParams: RunnerParams } }
  | { method: '__stop__' }
  | { method: '__response__'; params: DispatchResult }
  | { method: '__dispatch__'; params: { id: number; method: string; params: unknown } };
type DispatchResult = { id: number; result: unknown } | { id: number; error: { message: string; stack?: string } };
export type WorkerEvent =
  | { method: 'ready' }
  | { method: '__request__'; params: { id: number; method: string; params: unknown } }
  | { method: '__env_produced__'; params: [string, string | null][] }
  | { method: '__dispatch__'; params: DispatchResult | { method: string; params: unknown } };
export type HostControl =
  | { __mw: 'ctrl'; op: 'synReg'; syntheticHost: string; realHost: string; reqId: number }
  | { __mw: 'ctrl'; op: 'synUnreg'; syntheticHost: string }
  | { __mw: 'ctrl'; op: 'v8DirAdd' | 'v8DirDel'; dir: string };
export type HostCommand =
  | { __mw: 'ctrlAck'; reqId: number; ok: true }
  | { __mw: 'ctrlAck'; reqId: number; ok: false; error: string }
  | { __mw: 'shutdown' }
  | { __mw: 'vwSpawn'; vwId: number; entryScript: string; envDiff: Record<string, string | null> }
  | { __mw: 'vwKill'; vwId: number; signal: NodeJS.Signals }
  | { __mw: 'vwMsg'; vwId: number; msg: WorkerCommand };
export interface PackStats {
  packed: number;
  isolated: number;
  reasons: Record<string, number>;
}

export type ExitCode = number | string | null;
export type HostEvent =
  | HostControl
  | { __mw: 'hostReady'; pid: number }
  | { __mw: 'vwMsg'; vwId: number; msg: WorkerEvent }
  | { __mw: 'vwExit'; vwId: number; code: ExitCode; signal: NodeJS.Signals | null }
  | { __mw: 'shutdownAck'; stats: PackStats };
export interface WorkerMain {
  gracefullyClose(): Promise<void>;
  unhandledError(error: unknown): void;
  [method: string]: (params: unknown) => unknown;
}

export interface WorkerStore {
  workerIndex: number;
  parallelIndex: number;
  sharedBrowserRootCount: number;
  envOverlay: NodeJS.ProcessEnv;
  currentTestInfo: TestInfo | null;
  currentFileSuite?: Suite;
  isWorkerProcess: boolean;
  expectConfig: {
    testInfo: TestInfo | null;
    ignoreSnapshots: boolean;
    updateSnapshots: 'all' | 'changed' | 'missing' | 'none';
    filteredStackTrace(rawStack: string[]): { file: string; line: number; column: number; function?: string }[];
  } | null;
  cachedFileSuites: Map<string, Suite>;
  pwProps?: Record<string, unknown>;
  workerMain: WorkerMain | null;
  exited: boolean;
  sendToHost(message: WorkerEvent): void;
  crashWithExit(code: number | string): void;
}

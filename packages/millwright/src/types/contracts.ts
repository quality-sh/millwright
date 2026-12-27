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

export type Flag = 'strictIsolation' | 'adaptive' | 'schedVerify' | 'assetCache' |
  'warmContexts' | 'fastHeadless' | 'lazyPaint' | 'v8CodeCache' | 'packV8cc';

export interface NormalizedConfig extends Partial<Record<Flag, boolean>> {
  profile?: Profile;
  workerIsolation?: WorkerIsolation;
  nodeHosts?: string;
  browserRoots?: string;
  timewarp?: string;
  packRenderers?: PackConfig;
  coordinator?: CoordinatorConfig;
}

export interface FileConfig extends Omit<NormalizedConfig, 'nodeHosts' | 'browserRoots' | 'timewarp' | 'packRenderers'> {
  nodeHosts?: number | 'auto';
  browserRoots?: number | 'auto';
  timewarp?: number | boolean;
  packRenderers?: boolean | (Omit<PackConfig, 'rendererLimit' | 'isolateTests'> & {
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

// CLI values are still unvalidated, and absent flags must not mask file or env values.
export interface CliOverrides extends Partial<Omit<RuntimeOptions,
  'packConfig' | 'passthrough' | 'workerIsolation' | 'packOriginMode'>> {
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

export type SchedulerReply =
  | { ok: false; violation: string }
  | {
      ok: true;
      target_workers?: number;
      active?: number;
      allow?: boolean;
      mem_ratio?: number;
      cpu_ratio?: number;
      latency_ratio?: number;
      dispatches?: number;
      completions?: number;
      shed_events?: number;
      increase_events?: number;
      violations?: number;
    };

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

import type {
  ClaimReply,
  ClaimRequest,
  ClaimResult,
  CompletionRequest,
  CompletionResult,
  HeartbeatReply,
  HeartbeatRequest,
  Lease,
  LeaseRequest,
  TestGroup,
} from './types/contracts.js';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

function computeGroupKey(group: TestGroup, rootDir: string) {
  const projectId = String(group.projectId || '');
  const firstTest = group.tests && group.tests[0];
  const rawFile = firstTest?.location?.file || group.requireFile || '';
  const relFile =
    rawFile && rootDir ? path.relative(rootDir, rawFile).replace(/\\/g, '/') : String(rawFile).replace(/\\/g, '/');
  const testIds = (group.tests || [])
    .map((t) => (typeof t.titlePath === 'function' ? t.titlePath().join(' > ') : String(t.title || t.id || '')))
    .join(' | ');
  const digest = crypto
    .createHash('sha1')
    .update(`${projectId}\0${relFile}\0${testIds}`)
    .digest('hex')
    .slice(0, 12);
  return `${projectId}:${relFile}:${digest}`;
}

function isHeartbeat(value: unknown): value is HeartbeatReply {
  return !!value && typeof value === 'object' && 'stop' in value && typeof value.stop === 'boolean';
}

function isCompletion(value: unknown): value is { accepted: boolean; stop: boolean } {
  return isHeartbeat(value) && 'accepted' in value && typeof value.accepted === 'boolean';
}

function hasLease(value: object) {
  return (
    'lease_id' in value &&
    typeof value.lease_id === 'number' &&
    'group_key' in value &&
    typeof value.group_key === 'string'
  );
}

function isClaim(value: unknown): value is ClaimReply {
  if (!value || typeof value !== 'object' || !('action' in value)) {
    return false;
  }
  switch (value.action) {
    case 'run':
      return hasLease(value);
    case 'stop':
      return !('reason' in value) || typeof value.reason === 'string';
    case 'wait':
      return !('retry_after_ms' in value) || typeof value.retry_after_ms === 'number';
    case 'done':
      return true;
    default:
      return false;
  }
}

type SubmitCompletion = (
  url: string,
  method: 'POST',
  path: string,
  body: CompletionRequest,
  token: string,
) => Promise<unknown>;

function requestJson(
  baseUrl: string,
  method: 'POST',
  routePath: string,
  bodyObj: object,
  authToken: string,
  timeoutMs = 15000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const target = new URL(routePath, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    const transport = target.protocol === 'https:' ? https : http;
    const payload = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers: http.OutgoingHttpHeaders = {
      accept: 'application/json',
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    if (authToken) {
      headers.authorization = `Bearer ${authToken}`;
    }

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('error', reject);
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`[millwright-coord] HTTP ${res.statusCode} ${method} ${routePath}: ${text}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(
              new Error(
                `[millwright-coord] invalid JSON from ${routePath}: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`[millwright-coord] request timed out: ${method} ${routePath}`));
    });
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

class WorkStealClient {
  _coordUrl = process.env.MILLWRIGHT_COORDINATOR_URL || '';
  _baseRunId = process.env.MILLWRIGHT_RUN_ID || process.env.GITHUB_RUN_ID || 'default';
  _runId = this._baseRunId;
  _phaseSeq = 0;
  _runnerId = process.env.MILLWRIGHT_RUNNER_ID || `${os.hostname()}-${process.pid}`;
  _authToken = process.env.MILLWRIGHT_COORD_TOKEN || '';
  _waitForReclaim = process.env.MILLWRIGHT_WAIT_FOR_RECLAIM === '1';

  _groupByKey = new Map<string, TestGroup>();
  _activeLeases = new Map<number, Lease>();
  _drained = false;
  _stoppedByCoord = false;
  _inFlightClaims = 0;
  _heartbeatTimer: NodeJS.Timeout | null = null;
  _waitTimer: NodeJS.Timeout | null = null;
  claimedCount = 0;
  completedCount = 0;

  constructor(readonly _submitCompletion: SubmitCompletion = requestJson) {}

  isEnabled() {
    return Boolean(this._coordUrl);
  }

  isDrained() {
    return this._drained || this._stoppedByCoord;
  }

  hasInFlightClaims() {
    return this._inFlightClaims > 0 || this._waitTimer !== null;
  }

  async register(testGroups: TestGroup[], rootDir: string, maxFailures: number) {
    this._phaseSeq++;
    this._runId = this._phaseSeq === 1 ? this._baseRunId : `${this._baseRunId}:p${this._phaseSeq}`;
    this._groupByKey.clear();
    this._activeLeases.clear();
    this._drained = false;
    this._stoppedByCoord = false;
    this._inFlightClaims = 0;

    const specs = [];
    const seen = new Map<string, number>();
    for (const group of testGroups) {
      let key = computeGroupKey(group, rootDir);
      const dup = seen.get(key) || 0;
      seen.set(key, dup + 1);
      if (dup > 0) {
        key = `${key}#${dup}`;
      }
      this._groupByKey.set(key, group);
      specs.push({
        key,
        worker_hash: String(group.workerHash || ''),
        estimated_ms: Math.max(100, (group.tests?.length || 1) * 500),
      });
    }
    specs.sort((a, b) => {
      if (a.key === b.key) {
        return 0;
      }
      return a.key < b.key ? -1 : 1;
    });

    const encRun = encodeURIComponent(this._runId);
    await requestJson(
      this._coordUrl,
      'POST',
      `/v1/runs/${encRun}/register`,
      { groups: specs, max_failures: Number(maxFailures) || 0 },
      this._authToken,
    );
  }

  startHeartbeat(onStop: () => void) {
    if (this._heartbeatTimer) {
      return;
    }
    const intervalMs = Math.max(1000, Number(process.env.MILLWRIGHT_HEARTBEAT_MS || 5000));
    const heartbeat = async () => {
      if (this._activeLeases.size === 0 || this._stoppedByCoord) {
        return;
      }
      const leaseIds = Array.from(this._activeLeases.keys());
      try {
        const encRun = encodeURIComponent(this._runId);
        const res = await requestJson(
          this._coordUrl,
          'POST',
          `/v1/runs/${encRun}/heartbeat`,
          { runner_id: this._runnerId, lease_ids: leaseIds } satisfies HeartbeatRequest,
          this._authToken,
        );
        if (isHeartbeat(res) && res.stop && !this._stoppedByCoord) {
          this._stoppedByCoord = true;
          onStop?.();
        }
      } catch {
        return;
      }
    };
    this._heartbeatTimer = setInterval(() => {
      void heartbeat();
    }, intervalMs);
    this._heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._waitTimer) {
      clearTimeout(this._waitTimer);
      this._waitTimer = null;
    }
  }

  async claimNext(preferredWorkerHashes: string[]): Promise<ClaimResult> {
    if (this.isDrained()) {
      return { action: 'done' };
    }

    this._inFlightClaims++;
    try {
      const encRun = encodeURIComponent(this._runId);
      const res = await requestJson(
        this._coordUrl,
        'POST',
        `/v1/runs/${encRun}/claim`,
        {
          runner_id: this._runnerId,
          preferred_worker_hashes: preferredWorkerHashes || [],
          wait_for_reclaim: this._waitForReclaim,
        } satisfies ClaimRequest,
        this._authToken,
      );

      if (!isClaim(res)) {
        throw new Error('Invalid coordinator claim response');
      }
      if (res.action === 'run' && res.group_key) {
        const group = this._groupByKey.get(res.group_key);
        if (!group) {
          this._drained = true;
          await this.releaseLease({ leaseId: res.lease_id, groupKey: res.group_key });
          throw new Error(`[millwright-coord] Unknown local group: ${res.group_key}; check runner catalogs`);
        }
        const lease = {
          leaseId: res.lease_id,
          groupKey: res.group_key,
          startMs: Date.now(),
          pendingLocalJobs: 1,
          failedCount: 0,
        };
        group.__bwLease = lease;
        this._activeLeases.set(lease.leaseId, lease);
        this.claimedCount++;
        return { action: 'run', group, lease };
      }

      if (res.action === 'stop') {
        this._stoppedByCoord = true;
        return { action: 'stop', reason: res.reason || 'stopped' };
      }

      if (res.action === 'done') {
        this._drained = true;
        return { action: 'done' };
      }

      return { action: 'wait', retry_after_ms: Number(res.action === 'wait' && res.retry_after_ms) || 250 };
    } finally {
      this._inFlightClaims--;
    }
  }

  scheduleWaitRetry(delayMs: number, callback: () => void) {
    if (this._waitTimer || this.isDrained()) {
      return;
    }
    this._waitTimer = setTimeout(
      () => {
        this._waitTimer = null;
        callback();
      },
      Math.max(50, delayMs),
    );
    this._waitTimer.unref?.();
  }

  // @provenance rule: rule_mw_lease_release
  async releaseLease(lease: Pick<Lease, 'leaseId' | 'groupKey'>) {
    this._activeLeases.delete(lease.leaseId);
    await requestJson(
      this._coordUrl,
      'POST',
      `/v1/runs/${encodeURIComponent(this._runId)}/release`,
      {
        runner_id: this._runnerId,
        lease_id: lease.leaseId,
        group_key: lease.groupKey,
      } satisfies LeaseRequest,
      this._authToken,
    );
  }

  async releaseAll() {
    await Promise.all(Array.from(this._activeLeases.values(), (lease) => this.releaseLease(lease)));
  }

  // @provenance rule: rule_mw_lease_ack
  async finishLease(lease: Lease): Promise<CompletionResult> {
    lease.completionState = 'submitted';
    const durationMs = Math.max(1, Date.now() - lease.startMs);
    const encRun = encodeURIComponent(this._runId);
    try {
      const res = await this._submitCompletion(
        this._coordUrl,
        'POST',
        `/v1/runs/${encRun}/complete`,
        {
          runner_id: this._runnerId,
          lease_id: lease.leaseId,
          group_key: lease.groupKey,
          duration_ms: durationMs,
          failed_count: lease.failedCount || 0,
        },
        this._authToken,
      );
      if (!isCompletion(res)) {
        throw new Error('Invalid coordinator completion response');
      }
      if (res.stop) {
        this._stoppedByCoord = true;
      }
      lease.completionState = res.accepted ? 'acknowledged' : 'rejected';
      if (res.accepted) {
        this.completedCount++;
      }
      return res.accepted
        ? { ...res, accepted: true, stop: res.stop, state: 'acknowledged' }
        : { ...res, accepted: false, stop: res.stop, state: 'rejected' };
    } catch (error) {
      lease.completionState = 'indeterminate';
      return { state: lease.completionState, accepted: false, stop: false, reason: String(error) };
    } finally {
      this._activeLeases.delete(lease.leaseId);
    }
  }
}

const workStealClient = new WorkStealClient();

export { WorkStealClient, workStealClient, computeGroupKey };

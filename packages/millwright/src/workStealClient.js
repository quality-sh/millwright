'use strict';

/**
 * @typedef {{leaseId: number, groupKey: string, startMs: number, failedCount: number, pendingLocalJobs: number, aborted?: boolean, completionState?: string}} Lease
 * @typedef {{id?: string, title?: string, titlePath?: () => string[], location?: {file: string}}} GroupTest
 * @typedef {{projectId: string, workerHash: string, tests: GroupTest[], requireFile?: string, __bwLease?: Lease}} TestGroup
 */

// HTTP client connecting Playwright's live Dispatcher to Millwright's zero-dependency
// Rust dynamic cross-runner work-stealing coordinator (`millwright-sched serve`).

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

/**
 * @param {TestGroup} group
 * @param {string} rootDir
 */
function computeGroupKey(group, rootDir) {
  const projectId = String(group.projectId || '');
  const firstTest = group.tests && group.tests[0];
  const rawFile = firstTest?.location?.file || group.requireFile || '';
  const relFile = rawFile && rootDir
    ? path.relative(rootDir, rawFile).replace(/\\/g, '/')
    : String(rawFile).replace(/\\/g, '/');
  const testIds = (group.tests || [])
    .map((t) => (typeof t.titlePath === 'function' ? t.titlePath().join(' > ') : String(t.title || t.id || '')))
    .join(' | ');
  const digest = crypto.createHash('sha1').update(`${projectId}\0${relFile}\0${testIds}`).digest('hex').slice(0, 12);
  return `${projectId}:${relFile}:${digest}`;
}

/**
 * @param {string} baseUrl
 * @param {string} method
 * @param {string} routePath
 * @param {object} bodyObj
 * @param {string} authToken
 */
function requestJson(baseUrl, method, routePath, bodyObj, authToken, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const target = new URL(routePath, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    const transport = target.protocol === 'https:' ? https : http;
    const payload = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    /** @type {http.OutgoingHttpHeaders} */
    const headers = {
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
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('error', reject);
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`[millwright-coord] HTTP ${res.statusCode} ${method} ${routePath}: ${text}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(new Error(`[millwright-coord] invalid JSON from ${routePath}: ${err instanceof Error ? err.message : String(err)}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`[millwright-coord] request timed out: ${method} ${routePath}`));
    });
    req.on('error', reject);
    if (payload)
      req.write(payload);
    req.end();
  });
}

class WorkStealClient {
  constructor(submitCompletion = requestJson) {
    this._submitCompletion = submitCompletion;
    this._coordUrl = process.env.MILLWRIGHT_COORDINATOR_URL || '';
    this._baseRunId = process.env.MILLWRIGHT_RUN_ID || process.env.GITHUB_RUN_ID || 'default';
    this._runId = this._baseRunId;
    this._phaseSeq = 0;
    this._runnerId = process.env.MILLWRIGHT_RUNNER_ID || `${os.hostname()}-${process.pid}`;
    this._authToken = process.env.MILLWRIGHT_COORD_TOKEN || '';
    this._waitForReclaim = process.env.MILLWRIGHT_WAIT_FOR_RECLAIM === '1';

    /** @type {Map<string, TestGroup>} */
    this._groupByKey = new Map();
    /** @type {Map<number, Lease>} */
    this._activeLeases = new Map(); // leaseId -> leaseMeta
    this._drained = false;
    this._stoppedByCoord = false;
    this._inFlightClaims = 0;
    this._heartbeatTimer = null;
    this._waitTimer = null;
    this.claimedCount = 0;
    this.completedCount = 0;
  }

  isEnabled() {
    return Boolean(this._coordUrl);
  }

  isDrained() {
    return this._drained || this._stoppedByCoord;
  }

  hasInFlightClaims() {
    return this._inFlightClaims > 0 || this._waitTimer !== null;
  }

  /**
   * @param {TestGroup[]} testGroups
   * @param {string} rootDir
   * @param {number} maxFailures
   */
  async register(testGroups, rootDir, maxFailures) {
    this._phaseSeq++;
    this._runId = this._phaseSeq === 1 ? this._baseRunId : `${this._baseRunId}:p${this._phaseSeq}`;
    this._groupByKey.clear();
    this._activeLeases.clear();
    this._drained = false;
    this._stoppedByCoord = false;
    this._inFlightClaims = 0;

    // Sort deterministically so every runner registers the exact same catalog
    const specs = [];
    const seen = new Map();
    for (const group of testGroups) {
      let key = computeGroupKey(group, rootDir);
      const dup = seen.get(key) || 0;
      seen.set(key, dup + 1);
      if (dup > 0)
        key = `${key}#${dup}`;
      this._groupByKey.set(key, group);
      specs.push({
        key,
        worker_hash: String(group.workerHash || ''),
        estimated_ms: Math.max(100, (group.tests?.length || 1) * 500),
      });
    }
    specs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const encRun = encodeURIComponent(this._runId);
    await requestJson(
      this._coordUrl,
      'POST',
      `/v1/runs/${encRun}/register`,
      { groups: specs, max_failures: Number(maxFailures) || 0 },
      this._authToken,
    );
  }

  /** @param {() => void} onStop */
  startHeartbeat(onStop) {
    if (this._heartbeatTimer)
      return;
    const intervalMs = Math.max(1000, Number(process.env.MILLWRIGHT_HEARTBEAT_MS || 5000));
    this._heartbeatTimer = setInterval(async () => {
      if (this._activeLeases.size === 0 || this._stoppedByCoord)
        return;
      const leaseIds = Array.from(this._activeLeases.keys());
      try {
        const encRun = encodeURIComponent(this._runId);
        const res = await requestJson(
          this._coordUrl,
          'POST',
          `/v1/runs/${encRun}/heartbeat`,
          { runner_id: this._runnerId, lease_ids: leaseIds },
          this._authToken,
        );
        if (res.stop && !this._stoppedByCoord) {
          this._stoppedByCoord = true;
          onStop?.();
        }
      } catch {
        // Transient network hiccup; next heartbeat retries
      }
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

  /** @param {string[]} preferredWorkerHashes */
  async claimNext(preferredWorkerHashes) {
    if (this.isDrained())
      return { action: 'done' };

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
        },
        this._authToken,
      );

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

      return { action: 'wait', retry_after_ms: Number(res.retry_after_ms) || 250 };
    } finally {
      this._inFlightClaims--;
    }
  }

  /**
   * @param {number} delayMs
   * @param {() => void} callback
   */
  scheduleWaitRetry(delayMs, callback) {
    if (this._waitTimer || this.isDrained())
      return;
    this._waitTimer = setTimeout(() => {
      this._waitTimer = null;
      callback();
    }, Math.max(50, delayMs));
    this._waitTimer.unref?.();
  }

  /** @param {{leaseId: number, groupKey: string}} lease */
  // @provenance rule: rule_mw_lease_release
  async releaseLease(lease) {
    this._activeLeases.delete(lease.leaseId);
    await requestJson(this._coordUrl, 'POST', `/v1/runs/${encodeURIComponent(this._runId)}/release`, {
      runner_id: this._runnerId, lease_id: lease.leaseId, group_key: lease.groupKey,
    }, this._authToken);
  }

  async releaseAll() {
    await Promise.all(Array.from(this._activeLeases.values(), lease => this.releaseLease(lease)));
  }

  /** @param {Lease} lease */
  // @provenance rule: rule_mw_lease_ack
  async finishLease(lease) {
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
      if (typeof res?.accepted !== 'boolean' || typeof res.stop !== 'boolean')
        throw new Error('Invalid coordinator completion response');
      if (res.stop) this._stoppedByCoord = true;
      lease.completionState = res.accepted ? 'acknowledged' : 'rejected';
      if (res.accepted) this.completedCount++;
      return { ...res, state: lease.completionState };
    } catch (error) {
      lease.completionState = 'indeterminate';
      return { state: lease.completionState, accepted: false, stop: false, reason: String(error) };
    } finally {
      this._activeLeases.delete(lease.leaseId);
    }
  }
}

const workStealClient = new WorkStealClient();

module.exports = {
  WorkStealClient,
  workStealClient,
  computeGroupKey,
};

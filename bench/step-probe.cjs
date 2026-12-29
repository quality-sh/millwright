const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

// Coordinator only. Step times come from Playwright's worker timestamps, not
// the time at which the coordinator happens to receive an IPC message.
module.exports = class StepProbe {
  onBegin(config) {
    this.tests = [];
    if (process.env.BENCH_PROBE !== 'true') return;
    if (config.workers === 6 && process.env.MILLWRIGHT_V8_IN_PLACE !== undefined && process.env.BENCH_CLI_SRC) {
      const pool = require(path.join(process.env.BENCH_CLI_SRC, 'v8CodeCachePool.js')).v8CodeCachePool;
      this.resets = require('./reset-probe.cjs')(pool);
    }
    this.loop = monitorEventLoopDelay({ resolution: 10 });
    this.loop.enable();
    this.start = performance.eventLoopUtilization();
  }

  onTestEnd(test, result) {
    const hooks = result.steps.filter(step => step.category === 'hook');
    const before = hooks.filter(step => step.title === 'Before Hooks');
    const after = hooks.filter(step => step.title === 'After Hooks');
    const start = before.length === 1 ? +before[0].startTime : null;
    const end = after.length === 1 && after[0].duration >= 0
      ? +after[0].startTime + after[0].duration : null;
    this.tests.push({
      id: test.id,
      workerIndex: result.workerIndex,
      parallelIndex: result.parallelIndex,
      retry: result.retry,
      status: result.status,
      start, end,
      duration: result.duration,
      steps: this.loop && result.steps.map(({ category, title, duration, location }) => ({ category, title, duration, location })),
    });
  }

  onEnd() {
    if (!this.loop) {
      fs.writeFileSync(process.env.BENCH_STEPS, JSON.stringify({ tests: this.tests }));
      return;
    }
    this.loop.disable();
    const cpu = process.cpuUsage();
    // A paired run loads its pools from the selected ref, not the reporter checkout.
    const src = process.env.BENCH_CLI_SRC || path.resolve(__dirname, '../packages/millwright/src');
    const cached = file => (require.cache[path.resolve(src, '../dist', file)] ?? require.cache[path.join(src, file)])?.exports;
    const slots = cached('v8CodeCachePool.js')?.v8CodeCachePool;
    fs.writeFileSync(process.env.BENCH_STEPS, JSON.stringify({
      assetCache: process.env.MILLWRIGHT_ASSET_CACHE === undefined ? null : process.env.MILLWRIGHT_ASSET_CACHE === '1',
      slotReuse: slots ? { hits: slots.hits, misses: slots.misses } : null,
      resets: this.resets,
      pack: cached('packedRendererPool.js')?.packedRendererPool.getStats(),
      cpus: os.availableParallelism(),
      processCpuSec: (cpu.user + cpu.system) / 1e6,
      loopBusy: performance.eventLoopUtilization(this.start).utilization,
      loopP95Ms: this.loop.percentile(95) / 1e6,
      tests: this.tests,
    }));
  }

  printsToStdio() { return false; }
};

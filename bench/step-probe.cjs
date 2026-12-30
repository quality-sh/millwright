const fs = require('node:fs');
const os = require('node:os');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

module.exports = class StepProbe {
  onBegin() {
    this.tests = [];
    if (process.env.BENCH_PROBE !== 'true') return;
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
    fs.writeFileSync(process.env.BENCH_STEPS, JSON.stringify({
      cpus: os.availableParallelism(),
      processCpuSec: (cpu.user + cpu.system) / 1e6,
      loopBusy: performance.eventLoopUtilization(this.start).utilization,
      loopP95Ms: this.loop.percentile(95) / 1e6,
      tests: this.tests,
    }));
  }

  printsToStdio() { return false; }
};

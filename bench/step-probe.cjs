const fs = require('node:fs');
const os = require('node:os');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

// Coordinator only. Step times come from Playwright's worker timestamps, not
// the time at which the coordinator happens to receive an IPC message.
module.exports = class StepProbe {
  onBegin() {
    this.loop = monitorEventLoopDelay({ resolution: 10 });
    this.loop.enable();
    this.start = performance.eventLoopUtilization();
    this.tests = [];
  }

  onTestEnd(test, result) {
    this.tests.push({
      id: test.id,
      duration: result.duration,
      steps: result.steps.map(({ category, title, duration }) => ({ category, title, duration })),
    });
  }

  onEnd() {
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

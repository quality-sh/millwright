const {PerformanceObserver, constants} = require('node:perf_hooks');
let count = 0, ms = 0;
function record(entries) {
  for (const entry of entries) {
    if (entry.detail.kind !== constants.NODE_PERFORMANCE_GC_MINOR) continue;
    count++;
    ms += entry.duration;
  }
}
const observer = new PerformanceObserver(list => record(list.getEntries()));
observer.observe({entryTypes: ['gc']});
process.on('exit', () => {
  record(observer.takeRecords());
  console.error(`[minor-gc] pid=${process.pid} count=${count} durationMs=${ms.toFixed(2)}`);
});

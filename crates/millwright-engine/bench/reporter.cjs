const fs = require('node:fs');
module.exports = class Reporter {
  events = [];
  passed = 0;
  onTestEnd(test, result) {
    const start = result.startTime.getTime();
    this.events.push([start, 1], [start + result.duration, -1]);
    if (result.status === 'passed') this.passed++;
    else console.error(test.title, result.status, result.error?.message?.slice(0, 600));
  }
  onEnd({status}) {
    let peakOverlap = 0, active = 0;
    for (const [,change] of this.events.sort(([a,x],[b,y]) => a-b || x-y)) {
      active += change;
      peakOverlap = Math.max(peakOverlap,active);
    }
    fs.writeFileSync(process.env.MW_RESULT, JSON.stringify({status,peakOverlap,passed:this.passed}));
  }
};

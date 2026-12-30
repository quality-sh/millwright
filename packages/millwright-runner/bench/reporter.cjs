const { appendFileSync } = require('node:fs');
function emit(event) {
  appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
}
function attemptKey(test, result) {
  return JSON.stringify([test.id ?? test.outputDir, test.repeatEachIndex, result.retry]);
}
module.exports = class Reporter {
  onBegin(config, suite) {
    emit({ total: suite.allTests().length, workers: config.workers });
  }
  onTestBegin(test, result) {
    emit({
      attemptKey: attemptKey(test, result),
      slot: result.parallelIndex,
      begin: Date.now(),
      retry: result.retry,
    });
  }
  onStepEnd(test, result, step) {
    if (step.title === 'Before Hooks' && step.category === 'hook' && !step.error) {
      emit({
        attemptKey: attemptKey(test, result),
        slot: result.parallelIndex,
        bodyStart: +step.startTime + step.duration,
      });
    }
  }
  onStepBegin(test, result, step) {
    if (step.title === 'After Hooks' && step.category === 'hook') {
      emit({ attemptKey: attemptKey(test, result), slot: result.parallelIndex, bodyEnd: +step.startTime });
    }
  }
  onTestEnd(test, result) {
    const { status, duration, retry, parallelIndex: slot, bodyStart, bodyEnd } = result;
    emit({
      attemptKey: attemptKey(test, result),
      slot,
      status,
      duration,
      retry,
      start: +result.startTime,
      bodyStart,
      bodyEnd,
    });
    if (status !== 'passed') {
      console.error(test.title, status, result.errors?.[0]?.message?.slice(0, 400));
    }
  }
  onEnd({ status }) {
    emit({ verdict: status });
  }
};

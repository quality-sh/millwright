const { appendFileSync } = require('node:fs');
function emit(event) {
  appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
}
function attemptKey(test, result) {
  return JSON.stringify([test.id ?? test.outputDir, test.repeatEachIndex, result.retry]);
}
function diagnostic(error) {
  if (!error) { return; }
  const frames = String(error.stack).match(/[\w.-]+\.(?:ts|js|cjs):\d+:\d+/g);
  const text = String(error.message ?? error.value ?? '');
  const kinds = ['ECONNREFUSED', 'ECONNRESET', 'Timeout', 'timeout', 'fixture', 'Cannot read',
    'browser closed', 'net::ERR', 'Expected', 'not a function', 'Target closed', 'Page crashed',
    'Connection closed', 'Browser disconnected', 'Protocol error', 'Executable doesn', 'socket hang up',
    'Test ended', 'Test failed', 'ENOENT', 'EMFILE', 'has been disposed', 'was closed', 'has been closed'];
  const operation = text.match(/\b(?:browserContext|browserType|browser|page|locator|apiRequestContext|cdpSession)\.(?:newPage|newContext|connect|goto|waitForResponse|waitForEvent|click|fill|close|send|newCDPSession|addCookies|clearCookies|get|post|delete|evaluate|route)\b/)?.[0];
  const timeout = text.match(/timeout(?: of)? (\d+)ms/i);
  const kind = text.includes('Target page, context or browser has been closed') ? 'target closed'
    : kinds.find(k => text.includes(k)) ?? 'other';
  return { kind, operation, timeout_ms: timeout ? Number(timeout[1]) : undefined, frames: frames?.slice(0, 5) };
}
module.exports = class Reporter {
  onError(error) {
    emit({ diagnostic: diagnostic(error) });
  }
  onBegin(config, suite) {
    const tests = suite.allTests();
    const keys = ['joint','single'].includes(process.env.MW_SUITE) ? tests.map(test => attemptKey(test, { retry: 0 })) : undefined;
    emit({ total: tests.length, workers: config.workers, keys });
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
      title: test.title,
      diagnostic: diagnostic(result.errors?.[0]),
      status,
      duration,
      retry,
      start: +result.startTime,
      bodyStart,
      bodyEnd,
    });
  }
  onEnd({ status }) {
    emit({ verdict: status });
  }
};

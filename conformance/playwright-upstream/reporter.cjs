const { appendFileSync } = require('node:fs');
const { stripVTControlCharacters } = require('node:util');
const emit = (...event) => appendFileSync(process.env.MW_EVENTS, JSON.stringify(event) + '\n');
const message = error => stripVTControlCharacters(error?.message || error?.value || '').slice(0, 4000);

module.exports = class {
  onBegin(config, suite) {
    const tests = suite.allTests();
    emit('suite', tests.map(t => t.id), Object.fromEntries(tests.map(t => [t.id, t.titlePath().slice(3).join(' › ')])));
  }
  onTestBegin(test) {
    emit('start', test.id);
    this.timer = setTimeout(() => {
      emit('deadline', test.id);
      process.kill(-process.pid, 'SIGKILL');
    }, 120000);
  }
  onTestEnd(test, result) {
    clearTimeout(this.timer);
    const output = stripVTControlCharacters([...result.stdout, ...result.stderr].join('')).slice(0, 6000);
    emit('end', test.id, result.status, message(result.error), output);
  }
  onError(error) {
    emit('error', message(error));
  }
  onEnd(result) {
    emit('finish', result.status);
  }
};

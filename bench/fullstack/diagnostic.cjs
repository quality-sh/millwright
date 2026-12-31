const { appendFileSync } = require('node:fs');
const { stripVTControlCharacters } = require('node:util');
const emit = event => appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
const identity = test => `${test.location.file.split('/e2e-playwright/').pop()}:${test.title}`;

function failedStep(steps = []) {
  for (const step of steps) {
    const nested = failedStep(step.steps);
    if (nested || step.error) return nested ?? step;
  }
}

function failure(test, result) {
  const step = failedStep(result.steps);
  const message = stripVTControlCharacters(result.error?.message ?? step?.error?.message ?? '');
  const location = [result.error?.location, step?.location].find(l => l?.file === test.location.file);
  const category = ['expect', 'pw:api', 'fixture', 'hook', 'test.step'].includes(step?.category)
    ? step.category : 'other';
  const matcher = message.match(/\b(toHaveCount|toBeVisible|toBeHidden|toBeDisabled|toHaveText|toContainText|toBeEnabled)\b/)?.[1];
  const details = { category, line: location?.line, matcher };
  if (matcher === 'toHaveCount') {
    for (const [, name, count] of message.matchAll(/^(Expected|Received)(?: count)?:[ \t]+(\d{1,6})\s*$/gmi)) {
      details[name.toLowerCase()] = Number(count);
    }
  }
  return details;
}

module.exports = class {
  onBegin(config, suite) {
    emit({ catalog: suite.allTests().map(identity), workers: config.workers });
  }
  onError() {
    emit({ fatal: true });
  }
  onTestEnd(test, result) {
    const { duration, retry, status } = result;
    emit({ title: identity(test), start: +result.startTime, duration, retry, status,
      failure: status === 'failed' || status === 'timedOut' ? failure(test, result) : undefined });
  }
  onEnd({ status }) {
    emit({ verdict: status });
  }
};

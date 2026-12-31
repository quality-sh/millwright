const { appendFileSync } = require('node:fs');
const { stripVTControlCharacters } = require('node:util');
const emit = event => appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
const identity = test => `${test.location.file.split('/e2e-playwright/').pop()}:${test.title}`;

function* failures(steps = []) {
  for (const step of steps.toReversed()) {
    yield* failures(step.steps);
    if (step.error) yield step;
  }
}

function cleanup(step) {
  for (let current = step; current; current = current.parent) {
    if (current.category === 'hook' && ['After Hooks', 'Worker Cleanup'].includes(current.title)) return true;
  }
  return false;
}

function failure(test, result) {
  const errors = [...failures(result.steps)];
  const step = errors.find(s => s.error.message && s.error.message === result.error?.message)
    ?? errors.find(s => !cleanup(s)) ?? errors[0];
  const message = stripVTControlCharacters([result.error?.message, step?.error.message].join('\n'));
  const locations = [result.error?.location];
  for (let current = step; current; current = current.parent) locations.push(current.location);
  const location = locations.find(l => l?.file === test.location.file && Number.isInteger(l.line));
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
    const cleanupSteps = result.steps?.filter(step => step.category === 'hook' &&
      ['After Hooks', 'Worker Cleanup'].includes(step.title)) ?? [];
    const last = cleanupSteps.at(-1);
    const measured = last && Number.isFinite(+last.startTime) && Number.isFinite(last.duration) && last.duration >= 0;
    const end = measured ? +last.startTime + last.duration : +result.startTime + duration;
    emit({ title: identity(test), start: +result.startTime, end, estimatedEnd: measured ? undefined : true,
      duration, retry, status,
      failure: status === 'failed' || status === 'timedOut' ? failure(test, result) : undefined });
  }
  onEnd({ status }) {
    emit({ verdict: status });
  }
};

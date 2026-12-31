const { appendFileSync } = require('node:fs');
const Reporter = require(`${process.env.GITHUB_WORKSPACE}/packages/millwright-runner/bench/reporter.cjs`);
const emit = event => appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
const identity = test => `${test.location.file.split('/e2e-playwright/').pop()}:${test.title}`;
function redact(text) {
  const password = process.env.GRAFANA_ADMIN_PASSWORD;
  return password ? text?.replaceAll(password, '***') : text;
}
function diagnostic(error) {
  return error && { message: redact(error.message), stack: redact(error.stack) };
}
function summary(error) {
  const line = redact(error?.message)?.split('\n', 1)[0];
  return line?.length > 240 ? `${line.slice(0, 80)}…${line.slice(-159)}` : line;
}

module.exports = class extends Reporter {
  onBegin(config, suite) {
    emit({ catalog: suite.allTests().map(identity), workers: config.workers });
  }
  onError(error) {
    console.error(redact(error?.stack || error?.message || String(error)));
    emit({ fatal: true });
    super.onError(diagnostic(error));
  }
  onTestEnd(test, result) {
    const after = result.steps?.find(step => step.category === 'hook' && step.title === 'After Hooks');
    const end = after && +after.startTime + after.duration;
    const details = result.status === 'passed' || result.status === 'skipped' ? undefined : {
      error: summary(result.error ?? result.errors?.[0]),
      secondary: result.errors?.slice(1, 4).map(summary),
      errors: result.errors?.length || Number(!!result.error),
    };
    super.onTestEnd({ id: test.id, outputDir: test.outputDir, repeatEachIndex: test.repeatEachIndex,
                      title: identity(test) }, { ...result, errors: result.errors?.map(diagnostic) },
                    { ...details, end });
  }
};

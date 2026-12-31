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
    const details = result.status === 'passed' || result.status === 'skipped' ? undefined : {
      error: redact((result.error ?? result.errors?.[0])?.message)?.split('\n', 1)[0]?.slice(0, 240),
      errors: result.errors?.length || Number(!!result.error),
    };
    super.onTestEnd({ id: test.id, outputDir: test.outputDir, repeatEachIndex: test.repeatEachIndex,
                      title: identity(test) }, { ...result, errors: result.errors?.map(diagnostic) }, details);
  }
};

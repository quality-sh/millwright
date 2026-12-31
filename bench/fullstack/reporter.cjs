const { appendFileSync } = require('node:fs');
const Reporter = require(`${process.env.GITHUB_WORKSPACE}/packages/millwright-runner/bench/reporter.cjs`);
const emit = event => appendFileSync(process.env.MW_RESULT + '.events', JSON.stringify(event) + '\n');
const identity = test => `${test.location.file.split('/e2e-playwright/').pop()}:${test.title}`;

module.exports = class extends Reporter {
  onBegin(config, suite) {
    emit({ catalog: suite.allTests().map(identity), workers: config.workers });
  }
  onError(error) {
    console.error(error.stack || error.message || String(error));
    emit({ fatal: true });
    super.onError(error);
  }
  onTestEnd(test, result) {
    const details = result.status === 'passed' || result.status === 'skipped' ? undefined : {
      error: (result.error ?? result.errors?.[0])?.message?.split('\n', 1)[0]?.slice(0, 240),
      errors: result.errors?.length ?? Number(!!result.error),
    };
    super.onTestEnd({ id: test.id, outputDir: test.outputDir, repeatEachIndex: test.repeatEachIndex,
                      title: identity(test) }, result, details);
  }
};

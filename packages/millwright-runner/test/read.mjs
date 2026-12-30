export function read(text) {
  const report = JSON.parse(text);
  function collect({ specs, suites = [] }) {
    return specs
      .flatMap((spec) =>
        spec.tests.flatMap((test) =>
          test.results.map((r) => ({
            ...r,
            title: spec.title,
            project: { name: test.projectName },
            tags: spec.tags.map((tag) => '@' + tag),
            errors: r.errors.map(({ message }, i) => ({
              message:
                i === 0
                  ? r.error?.message.replace(/^\w*Error: /, '')
                  : message.split('\n')[0].replace(/^\w*Error: /, ''),
            })),
          })),
        ),
      )
      .concat(suites.flatMap(collect));
  }
  return { ...report, results: report.suites.flatMap(collect).sort((a, b) => a.attemptId - b.attemptId) };
}

import type { Identity } from './dsl.ts';
import type { Plan } from './plan.ts';
import type { Outcome } from './host.ts';

type Result = Identity & Outcome;
interface Reporter {
  onBegin?: (plan: Plan, suite: { allTests: () => unknown[] }) => void;
  onTestBegin?: (test: Identity, result: Identity) => void;
  onTestEnd?: (test: Result, result: Result) => void;
  onEnd?: (result: { status: string }) => Promise<void> | void;
}
function escape(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;')
    .replaceAll('>', '&gt;');
}
function xml(result: Result) {
  let detail = '';
  if (result.status === 'skipped') {
    detail = '<skipped/>';
  } else if (result.status !== result.expectedStatus) {
    detail = `<failure>${escape(result.errors.map((e) => e.message).join('\n'))}</failure>`;
  }
  return `<testcase name="${escape(result.title)}">${detail}</testcase>`;
}
function suites(results: Result[]) {
  const files = Map.groupBy(results, (r) => r.file);
  return [...files].map(([file, rows]) => ({
    file,
    specs: [...Map.groupBy(rows, (r) => r.title)].map(([title, attempts]) => ({
      title,
      tests: [{ results: attempts }],
    })),
  }));
}
export async function report(plan: Plan) {
  const results: Result[] = [];
  const name = plan.reporter;
  const custom: Reporter = name.startsWith('/') ? new (await import(name)).default() : {};
  custom.onBegin?.(plan, { allTests: () => plan.groups.flatMap((g) => g.tests) });
  return {
    begin(id: Identity) {
      custom.onTestBegin?.(id, id);
    },
    end(id: Identity, outcome: Outcome) {
      const result = { ...id, ...outcome };
      results.push(result);
      custom.onTestEnd?.(result, result);
      if (name === 'dot') {
        process.stdout.write(result.status === result.expectedStatus ? '.' : 'F');
      }
      if (name === 'list' || name === 'line') {
        console.log(`${result.status} ${id.title}`, ...result.errors.map((e) => e.message));
      }
    },
    async finish(failures: number) {
      const status = failures ? 'failed' : 'passed';
      await custom.onEnd?.({ status });
      const peakOverlap = results.reduce((max, row) => Math.max(max, row.peakOverlap), 0);
      if (name === 'json') {
        console.log(JSON.stringify({ status, peakOverlap, results, suites: suites(results) }));
      }
      if (name === 'junit') {
        console.log(`<testsuite>${results.map(xml).join('')}</testsuite>`);
      }
      if (name === 'dot') {
        console.log();
      }
    },
  };
}

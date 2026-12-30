import { mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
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
    specs: [...Map.groupBy(rows, (r) => JSON.stringify([r.titlePath, r.repeatEachIndex]))].map(
      ([, attempts]) => ({ title: attempts[0].title, tests: [{ results: attempts }] }),
    ),
  }));
}
export async function report(plan: Plan) {
  const reporters = await Promise.all(plan.reporter.map(([name, options]) => create(plan, name, options)));
  return {
    begin(id: Identity) {
      for (const r of reporters) {
        r.begin(id);
      }
    },
    end(id: Identity, outcome: Outcome) {
      for (const r of reporters) {
        r.end(id, outcome);
      }
    },
    async finish(failures: number) {
      for (const r of reporters) {
        await r.finish(failures);
      }
    },
  };
}
async function publish(text: string, options?: object) {
  if (options && 'outputFile' in options && typeof options.outputFile === 'string') {
    await mkdir(dirname(options.outputFile), { recursive: true });
    await writeFile(options.outputFile, text);
  } else {
    console.log(text);
  }
}
async function html(results: Result[], options?: object) {
  const folder =
    options && 'outputFolder' in options && typeof options.outputFolder === 'string'
      ? options.outputFolder
      : 'playwright-report';
  await mkdir(folder, { recursive: true });
  const rows = results.map(
    (r) =>
      `<li>${escape(r.titlePath.join(' › '))}: ${r.status}<pre>${escape(r.errors.map((e) => e.message).join('\n'))}</pre></li>`,
  );
  await writeFile(
    join(folder, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>Millwright results</title><ol>${rows.join('')}</ol>`,
  );
}
async function create(plan: Plan, name: string, options?: object) {
  const results: Result[] = [];

  const module = name.startsWith('/') ? await import(name) : undefined;
  const custom: Reporter = module ? new (module.default?.default ?? module.default)(options) : {};
  custom.onBegin?.(plan, { allTests: () => plan.groups.flatMap((g) => g.tests) });
  return {
    begin(id: Identity) {
      custom.onTestBegin?.(id, id);
    },
    end(id: Identity, outcome: Outcome) {
      const result = { ...id, ...outcome, error: outcome.errors[0] };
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
      if (name === 'html') {
        await html(results, options);
      }
      if (name === 'json') {
        await publish(JSON.stringify({ status, peakOverlap, results, suites: suites(results) }), options);
      }
      if (name === 'junit') {
        await publish(`<testsuite>${results.map(xml).join('')}</testsuite>`, options);
      }
      if (name === 'dot') {
        console.log();
      }
    },
  };
}

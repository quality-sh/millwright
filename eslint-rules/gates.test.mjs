import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

const eslint = new ESLint();
const imports = 'import { Effect as E, Schema as S } from "effect";\n';

function gate(rule, invalid, valid, filePath = 'packages/millwright-effect/src/page.ts') {
  test(rule, async () => {
    for (const [source, expected] of [
      [invalid, 1],
      [valid, 0],
    ]) {
      const [result] = await eslint.lintText(imports + source, { filePath });
      assert.equal(result.fatalErrorCount, 0, JSON.stringify(result.messages));
      const reports = result.messages.filter((message) => message.ruleId === rule);
      assert.equal(reports.length, expected, source);
      for (const report of reports) assert.equal(report.severity, 2);
    }
  });
}

const branches = (count) => `function check(x: number) {
  ${Array.from({ length: count }, (_, i) => `if (x === ${i}) { return true; }`).join('\n')}
  return false;
}`;
gate('complexity', branches(12), branches(11), 'packages/millwright/src/cachePolicy.ts');
gate(
  'architecture/no-double-assertion-through-unknown',
  'const x = 1 as unknown as string',
  'const x = String(1)',
);
gate(
  'architecture/no-test-contract-replacements',
  'interface BrowserPort {}',
  'interface Fixture {}',
  'packages/millwright-effect/test/api.ts',
);
gate(
  'architecture/no-unknown-effect-channels',
  'type A = E.Effect<number, unknown>',
  'type A = E.Effect<number, Error>',
);
gate(
  'effect/no-direct-throw-in-gen',
  'E.fn("action")(function* () { throw Error(); })',
  'E.gen(function* () { yield* E.fail(Error()); })',
);
gate(
  'effect/no-sync-schema-decode-in-gen',
  'E.fnUntraced(function* () { S.decodeSync(S.String)("a"); })',
  'E.gen(function* () { yield* S.decodeUnknownEffect(S.String)("a"); })',
);
gate('effect/no-throwing-operation-in-sync', 'E.sync(() => S.decodeUnknownSync(S.String)(1))', 'E.sync(() => 1)');
gate(
  'effect/require-promise-rejection-handler',
  'E.promise(() => Promise.reject(1))',
  'E.promise(() => Promise.reject(1).catch(() => 0))',
);

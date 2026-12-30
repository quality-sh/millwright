# Playwright upstream runner matrix

Run from this directory on Linux, Node 22.22.0, in a checkout with no hidden path components. The candidate matches absolute paths with minimatch and skips dot directories.

```sh
taskset -c 2,3 bash setup.sh
taskset -c 2,3 node --test score.test.mjs
taskset -c 2,3 node run.mjs basic test-serial retry fixture-errors fixtures hooks expect loader timeout deps
taskset -c 2,3 node score.mjs results
```

Omit the stems for all files. Use `xvfb-run -a` for headed cases. Use a fresh working directory per shard; `SHARD` is zero-based and `SHARDS` defaults to 1. The workflow uses 20 shards. To reproduce a complete report:

```sh
gh run download "$RUN" --pattern 'pw-*' --dir /tmp/mw-pw-upstream-baseline
cp -n /tmp/mw-pw-upstream-baseline/pw-*/* /tmp/mw-pw-upstream-baseline/
taskset -c 2,3 node score.mjs /tmp/mw-pw-upstream-baseline "https://github.com/quality-sh/millwright/actions/runs/$RUN" > BASELINE.md
```

## Boundary

`setup.sh` shallow-fetches the [pinned release](manifest.json), builds the official workspace, and installs 1.62.1 in the upstream stable outer runner's isolated dependency directory without changing its lockfile. The oracle is the release workspace's `packages/playwright-test/cli.js`. The candidate is a byte-checked copy of `packages/millwright-runner/src` with its own locked dependencies. The copy keeps installation inside this harness. Setup checks the actual Chromium version. The harness verifies HEAD, the test-tree diff and untracked files before running and after each side.

Both sides run the official config, `playwright-test` project, one outer worker, no retries. Every top-level `*.spec.ts` participates unless its exact stem appears in the manifest. `runTSC` invokes `npx tsc`, which exercises declarations rather than the candidate. The common child fixture clears `NODE_OPTIONS` but invokes `node` by name. `bin/node` records only calls to the exact fixture CLI path, then uses `exec` to preserve signals, working directories, environment, streams and exit codes. On the candidate side it replaces that entrypoint and removes the `test` subcommand. Other subcommands go to the candidate as-is. No summary, report, error or flag is translated. Delegated `--debug`, `--ui`, `--watch`, `--pause`, `merge-reports` and `show-report` launches cannot earn candidate credit.

## Reading the results

Full upstream covers the entire eligible inventory. Core E2E uses the same pass rule and excludes only `reporter-html`, `reporter-blob`, `watch`, `playwright.ct-*`, `pause-at-end`, `babel`, `decorators`, and reporter cases whose recorded title starts with `merged › ` (the `useIntermediateMergeReport` variant). The scorer checks that the two sides select the same Core identities. All category, incident, gap and file tables use the full inventory. For a local subset, both scores cover only the measured files.

The reporter writes a suite inventory, per-case events, and bounded failure evidence to JSONL. Upstream test IDs are joined within each file. Only literal outer passes with observed side-specific launches count. Skips, unexercised passes and failures stay in the total. A pass measures exactly the upstream assertions; a weak exit-code assertion does not prove a feature works. Errors are failed outer cases, including assertions on child failures. The 30 s outer timeout allows upstream slow modifiers, with a 120 s watchdog and 15 minute file cap per side. Interrupted cases count as crashes unless a deadline stopped them. The active case at a deadline counts as timed out; cases never started count as not run and remain in the parity denominator if the oracle passed. File incidents are listed separately. Missing inventories, empty collection and differing case sets invalidate a full report.

In [run 52669438585](https://github.com/quality-sh/millwright/actions/runs/52669438585), the candidate hit the `reporter-html` deadline with 64 cases unstarted. The original Actions summary grouped these with crashes. The checked-in baseline separates them using the same raw events. Two stock cases failed: `playwright` launched WebKit on the Chromium-only image, and `reporter-blob` expected the stable and tested versions to differ. Neither contributes to the parity denominator.

Gap counts exhaust the oracle-only passes. The scorer first uses visible diagnostics, then falls back to the feature under test. In particular the official fixture parses text summaries and reads `PW_TEST_REPORTER=json` output. A missing summary can mask successful inner execution across many features. Inspect the corresponding `end` event and `suite` title map before attributing a failure to runner semantics.

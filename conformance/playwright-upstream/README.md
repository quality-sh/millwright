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
gh run download "$RUN" --pattern 'pw-*' --dir /tmp/mw-pw-upstream-baseline --merge
taskset -c 2,3 node score.mjs /tmp/mw-pw-upstream-baseline "https://github.com/quality-sh/millwright/actions/runs/$RUN" > BASELINE.md
```

## Boundary

`setup.sh` shallow-fetches the [pinned release](manifest.json), builds the official workspace, and installs 1.62.1 in the upstream stable outer runner's isolated dependency directory without changing its lockfile. The oracle is the release workspace's `packages/playwright-test/cli.js`. The candidate is a byte-checked copy of `packages/millwright-runner/src` with its own locked dependencies. The copy keeps installation inside this harness. Setup checks the actual Chromium version. The harness verifies HEAD, the test-tree diff and untracked files before running and after each side.

Both sides run the official config, `playwright-test` project, one outer worker, no retries. Every top-level `*.spec.ts` participates unless its exact stem appears in the manifest. `runTSC` invokes `npx tsc`, which exercises declarations rather than the candidate. The common child fixture clears `NODE_OPTIONS` but invokes `node` by name. `bin/node` records only calls to the exact fixture CLI path, then uses `exec` to preserve signals, working directories, environment, streams and exit codes. On the candidate side it replaces that entrypoint and removes the `test` subcommand. Other subcommands go to the candidate as-is. No summary, report, error or flag is translated. Nested `--debug` and `--ui` delegation cannot earn candidate credit.

## Reading the results

The reporter writes a suite inventory, per-case events, and bounded failure evidence to JSONL. Upstream test IDs are joined within each file. Only literal outer passes with observed side-specific launches count. Skips, unexercised passes and failures stay in the total. A pass measures exactly the upstream assertions; a weak exit-code assertion does not prove a feature works. Errors are failed outer cases, including assertions on child failures. The 30 s outer timeout allows upstream slow modifiers, with a 120 s watchdog and 15 minute file cap per side. Crashes include interrupted or unreported cases after collection; the active case at a deadline counts as timed out. File incidents are listed separately. Missing inventories, empty collection and differing case sets invalidate a full report.

Gap counts exhaust the oracle-only passes. The scorer first uses visible diagnostics, then falls back to the feature under test. In particular the official fixture parses text summaries and reads `PW_TEST_REPORTER=json` output. A missing summary can mask successful inner execution across many features. Inspect the corresponding `end` event and `suite` title map before attributing a failure to runner semantics.

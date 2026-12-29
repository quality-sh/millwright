# Millwright runner

Use Node 22.22 with native type stripping, Playwright 1.62.1 and its matching
Chromium. Run `npm ci` in this package. Put `millwright-sched` on `PATH` or
set `MILLWRIGHT_SCHED` to the binary. From the project under test:

```sh
taskset -c 2,3 node "$RUNNER/src/runner.ts" -c playwright.config.ts \
  --workers=4 --reporter=json example.spec.ts
```

`RUNNER` is the absolute path to this package. Without file arguments, the
runner searches `testDir`. Use `--fully-parallel` to split independent tests
into jobs. Serial suites retry as a unit. JSON includes `peakOverlap` measured
inside test bodies, after fixture setup. The main thread owns the scheduler,
reporters and retries; one shared execution thread hosts the async slots.

- `--adaptive` applies the Rust AIMD target to admission. Fixed-width runs
  still send dispatch and completion events to the Rust monitor.
- For work stealing, point `MILLWRIGHT_COORDINATOR_URL` at `millwright coord`
  (`millwright-sched serve`). Use a shared unique `MILLWRIGHT_RUN_ID`, distinct
  `MILLWRIGHT_RUNNER_ID` values and matching catalogs. Set `MILLWRIGHT_COORD_TOKEN`
  for authenticated coordinators.
- `MW_CDP_SHIM` selects the shim executable; `MW_REAL_CHROME` selects Chromium.
  `MW_ASSET_PROXY` selects the asset proxy executable and requires
  `MW_SUT_ORIGIN`. `--strict-isolation` rejects `ignoreHTTPSErrors` and client
  certificates on built-in contexts and requests.
- `--update-snapshots` writes named baselines next to the spec. Snapshot
  comparisons are byte-exact; inline ARIA comparisons normalize indentation.
- `--ui` and `--debug` delegate to stock `npx playwright test`.

## Checks

From this package, run `npm run build`, `npm run lint`, and `npm test`.
`taskset -c 2,3 node test/conformance.mjs` runs the unchanged PW cases and
their trace checker. The `--additional` and `--filtered` modes exercise
additional Millwright witnesses without starting a local application server.
Each invocation keeps its logs in a new `evidence/` directory.

## Boundaries

The ESM cache key isolates the spec, not its transitive imports. CommonJS
resolution is supported, but Node caches CommonJS bodies by filename.
Overlapping tests share the execution thread's environment. A thread exit
interrupts all its in-flight attempts. The public Chromium server retains
Playwright's own WebSocket discovery and origin behavior. Use an isolated
runner host. The runner handles a single configuration, browser launch
profile and reporter per run; it does not implement Playwright's project graph.

For density measurements, follow the repository's two-VM benchmark rules.
Require a separate full-stack application host and an 8 GiB, zero-swap
`BENCH_CGROUP` on the runner. Verify `peakOverlap` against each requested
width and record memory, OOM and process evidence before accepting results.

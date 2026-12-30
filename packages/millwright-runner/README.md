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
  `MW_SUT_ORIGIN`. `--strict-isolation` rejects `ignoreHTTPSErrors`, client
  certificates and user-supplied certificate bypass flags on browser and
  request entry points.
- `--update-snapshots` writes named baselines next to the spec. Snapshot
  comparisons are byte-exact for text and buffers. Screenshots compare stable
  frames with pixel tolerances. ARIA supports ordered subsets and regex names.
- `--ui`, `--debug`, `--watch` and `--pause` delegate to `npx playwright test`.
  `merge-reports` and `show-report` delegate to the corresponding stock command.
  Use stock Playwright for the HTML, blob and GitHub reporters.
- JSON exposes attempts once under `suites[].specs[].tests[].results`, including
  nested suites. `attemptId` orders attempts across projects. Output capture keeps
  complete chunks up to 1 MiB per attempt; live callbacks still receive all chunks.
- `webServer` accepts a command with `port` or `url`, or an array of such entries.
  Reused services are left running. The runner owns the process groups it starts.

## Checks

From this package, run `npm run build`, `npm run lint`, and `npm test`.
Run `python3 -B -m unittest discover -s test -p '*_test.py'` for the benchmark harness.
`taskset -c 2,3 node test/conformance.mjs` runs the unchanged PW cases and
their trace checker. The `--additional` and `--filtered` modes exercise
additional Millwright witnesses without starting a local application server.
Each invocation keeps its logs in a new `evidence/` directory.

## Boundaries

Each virtual worker has its own ESM import keys and CommonJS cache for local
helpers. Installed dependencies and the JavaScript runtime are shared. Test
environment changes, asynchronous errors and `process.exit()` calls follow the
active attempt. A native host crash still interrupts in-flight attempts.
The runner supports project dependencies, teardown projects, multiple launch
profiles and reporter arrays. The Chromium gateway binds to loopback, hides
endpoint discovery and rejects foreign WebSocket origins.

Packed mode requires a matching `baseURL` and `MW_SUT_ORIGIN`. Pages navigate
through synthetic hosts and report the application URL to the test. Traced
tests and tests with saved origin storage use dedicated contexts. Other tests
share contexts by options and clear origin storage before reusing a slot.

For density measurements, follow the repository's two-VM benchmark rules.
Require a separate full-stack application host and an 8 GiB, zero-swap
`BENCH_CGROUP` on the runner. Verify `peakOverlap` against each requested
width and record memory, OOM and process evidence before accepting results.

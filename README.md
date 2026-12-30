# Millwright

Millwright runs Playwright tests in virtual workers and pools Chromium processes across compatible launches. The package ships the CLI, worker and runner as compiled ESM. It uses Playwright’s public browser APIs and stock Chromium. Neither dependency needs source patches.

## Install and run

Use Node **22.22.0 or newer** and `@playwright/test` **>=1.62.0 <1.67.0**. CI checks 1.62.1 and 1.66.1 and tracks `next` separately.

```sh
npm install -D millwright @playwright/test@1.66.1
npx playwright install chromium
npx millwright test --workers=4
npx millwright test --worker-isolation=process
```

Keep your Playwright configuration and imports. The default runner discovers tests in a worker thread, isolates test state and creates fresh contexts. Process mode delegates to the installed Playwright CLI. Use it for unsupported Playwright options or suites that need process isolation. `show-report`, `merge-reports`, `--ui`, `--debug`, `--watch` and `--pause` also delegate to Playwright. `--` ends option parsing.

## Native acceleration

The CLI looks for binaries in `MW_BIN`, the platform’s `@millwright/sched-*` package, `PATH`, then the repository’s release build. Ordinary tests work without the optional binaries. Windows ships the scheduler only.

- `--adaptive` uses the Rust scheduler for admission control. `millwright coord --bind=127.0.0.1:8080` starts a coordinator; pass `--coordinator http://host:8080` to participating runners. Use `MILLWRIGHT_RUN_ID` to distinguish runs.
- Default headless Linux Chromium can use the CDP shim for CBOR and lazy paint. `--no-lazy-paint` disables frame control. Headed runs, custom executables and browser channels retain Playwright’s browser selection. `--fast-headless` separately disables image decoding.
- The asset proxy uses `MW_SUT_ORIGIN` or a single HTTP(S) `baseURL`. `--no-asset-cache` disables caching.
- `--pack-renderers` shares renderers across synthetic origins for trusted suites with a matching `baseURL`. It requires the shim and proxy. Use `--strict-isolation` to reject insecure browser options. `MW_ROOTS` and `MW_RENDERER_LIMIT` override automatic sizing.
- Playwright 1.66 retry rules use the highest count matching the latest failure. `retryStrategy: 'deferred'` queues retries behind first attempts.

## Build and verify from source

```sh
npm ci
npm run build
npm run build:rust
npx playwright install chromium-headless-shell
node packages/millwright/bin/millwright.mjs --help
npm run test:conformance
node --test packages/millwright/cli.test.mjs
node packages/millwright/smoke.mjs
node conformance/grid.mjs
```

The smoke test installs an npm tarball outside the repository. The Linux grid check verifies Chromium’s CBOR and frame-control arguments and samples pixels from four fresh pages. For performance measurements use the [two-VM workflow](.github/workflows/zero-patch-two-vm-bench.yml) and the [benchmark invariants](AGENTS.md).

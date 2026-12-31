# Millwright

Millwright runs Playwright and Selenium browser tests at high concurrency.
You do not need to patch Playwright, Chromium, or Selenium.

## Quick start

Use Node.js 22.22.0 or later. Keep your Playwright imports and configuration.

```sh
npm install -D millwright @playwright/test
npx playwright install chromium

npx millwright test
```

See [the package manifest](packages/millwright/package.json) for the Playwright peer range and [CI](.github/workflows/ci-and-bench.yml) for the versions under test.

## Architecture

| Component | Function |
|---|---|
| `millwright` | Runs virtual Playwright workers in one Node.js process. Reuses Chromium processes and gives each test a fresh browser context. |
| `millwright-engine` | `mw-cdp-shim` uses CBOR and lets Chromium schedule frames by default. `mw-asset-proxy` caches assets. `millwright-sched` controls local work and runs the `coord` service. |
| `millwright-webdriver` | Provides a drop-in Rust replacement for ChromeDriver for Selenium tests. |

## Compatibility and performance

The [Playwright runner results](conformance/playwright-upstream/BASELINE.md) cover the test CLI, fixtures, hooks and reports. Compatibility is partial. The [engine comparison](conformance/engine-oracles/BASELINE.md) checks Chromium page behavior with experimental lazy paint and measures HTTP caching separately. The [WebDriver comparison](conformance/webdriver-wpt/RUST_BASELINE.md) covers Classic commands.

The [full-stack runs](https://github.com/quality-sh/millwright/actions/workflows/oss-fullstack-bench.yml) use Grafana and OpenCart on a separate VM. The runner, drivers and browsers share 8 GiB of memory with no swap. Check the measured overlap against the requested worker count. A test failure, an out-of-memory kill or insufficient overlap gives zero valid tests per minute.

## CLI options

| Option | Effect |
|---|---|
| `--pack-renderers` | Shares renderers across synthetic origins. Use only for trusted suites with a matching `baseURL`, the shim, and the proxy. |
| `--strict-isolation` | Rejects insecure browser options. |
| `--worker-isolation=process` | Runs tests in separate worker processes with the installed Playwright CLI. |
| `--adaptive` | Lets the Rust scheduler adjust the number of active workers. |
| `--coordinator <url>` | Gets work from a shared coordinator. Start the service with `npx millwright coord --bind=127.0.0.1:8080`. |
| `--no-lazy-paint` | Keeps Chromium's frame scheduling even if the environment requests experimental lazy paint. |
| `--no-asset-cache` | Disables the asset cache. |
| `--fast-headless` | Disables image decoding in headless Chromium. |

Millwright sends `--ui`, `--debug`, `--watch`, `--pause`, `show-report`, and `merge-reports` directly to Playwright.

## Build and verify from source

```sh
npm ci
npm run build
npm run build:rust
npx playwright install chromium-headless-shell
npm run test:conformance
node --test packages/millwright/cli.test.mjs
cargo test --release
```

Read the [benchmark rules](AGENTS.md) before you run the [two-VM workflow](.github/workflows/oss-fullstack-bench.yml).

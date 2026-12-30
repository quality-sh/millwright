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
| `millwright-engine` | `mw-cdp-shim` uses CBOR and lazy paint. `mw-asset-proxy` caches assets under RFC 9111. `millwright-sched` controls local work and runs the `coord` service. |
| `millwright-webdriver` | Provides a drop-in Rust replacement for ChromeDriver for Selenium tests. |

## Verified results

### Grafana OSS 11.4.0: strict two-VM benchmark

[Run #52709164721](https://github.com/quality-sh/millwright/actions/runs/52709164721) used separate VMs for Grafana and the test runner.
The runner had 4 vCPUs, 8 GiB of RAM, and no swap.

Each row reached `W` concurrent tests. A test failure or an out-of-memory (OOM) kill sets valid throughput to zero.

| W | Runner | Valid tests/min | Cgroup peak RAM (bytes) | OOM kills |
|---:|---|---:|---:|---:|
| 16 | Stock Playwright | 31.37 | 7,162,200,064 | 0 |
| 16 | Zero-patch isolated | 47.55 | 4,172,025,856 | 0 |
| 16 | Zero-patch packed | 49.02 | 3,035,619,328 | 0 |
| 32 | Stock Playwright | 0 | 8,589,934,592 | 3 |
| 32 | Zero-patch isolated | 49.32 | 7,434,981,376 | 0 |
| 32 | Zero-patch packed | **57.27** | 4,405,800,960 | 0 |

At `W = 64` and `W = 128`, both zero-patch modes avoided OOM kills, but navigation timeouts on 4 vCPUs cut valid throughput to zero.
Packed mode used 4.9–6.1 GiB.

In a separate check, all three runners passed **3/3** tests in the unmodified Grafana login suite.

### Conformance oracles

| Component | Reference | Result |
|---|---|---|
| `mw-cdp-shim` | [Playwright `tests/page/` and library tests](conformance/engine-oracles/BASELINE.md) | Matched 2,687/2,687 stock passes (**100%**). |
| `millwright-webdriver` | [W3C WebDriver Classic WPT](conformance/webdriver-wpt/RUST_BASELINE.md) | Matched 3,653/3,654 ChromeDriver passes (**99.97%**). Rust passed 3,824 tests; ChromeDriver passed 3,654. Property tests found 0 differences in 10,803 steps. |
| `mw-asset-proxy` | [RFC 9111 `cache-tests`](conformance/engine-oracles/BASELINE.md) | Found 0 unsafe cache leaks. |

## CLI options

| Option | Effect |
|---|---|
| `--pack-renderers` | Shares renderers across synthetic origins. Use only for trusted suites with a matching `baseURL`, the shim, and the proxy. |
| `--strict-isolation` | Rejects insecure browser options. |
| `--worker-isolation=process` | Runs tests in separate worker processes with the installed Playwright CLI. |
| `--adaptive` | Lets the Rust scheduler adjust the number of active workers. |
| `--coordinator <url>` | Gets work from a shared coordinator. Start the service with `npx millwright coord --bind=127.0.0.1:8080`. |
| `--no-lazy-paint` | Disables frame control in the CDP shim. |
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

Read the [benchmark rules](AGENTS.md) before you run the [two-VM workflow](.github/workflows/zero-patch-two-vm-bench.yml).

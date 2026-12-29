# WebDriver Classic protocol gate

The [WPT WebDriver suite](https://github.com/web-platform-tests/wpt/tree/2c2e79b60e1c9448fe1bd76a8e851215fe6d038f/webdriver)
tests the W3C wire contract with a common client, raw HTTP, assertions and
fixtures across implementations such as ChromeDriver, GeckoDriver and
SafariDriver. ChromeDriver is a useful comparison, not the specification.
This gate runs the unmodified Python Classic tests, including `external`
extensions (3,954 cases in 63 directories). It excludes BiDi and the
browser-side `idlharness.window.js`. Passing every collected case doesn't
prove correctness for untested requirements.

Selenium's [Python](https://github.com/SeleniumHQ/selenium/blob/trunk/py/test/selenium/webdriver/common/driver_element_finding_tests.py)
and [JS](https://github.com/SeleniumHQ/selenium/blob/trunk/javascript/selenium-webdriver/test/element_finding_test.js)
suites also test binding-specific behavior such as ID locator conversion
and builder/wait APIs. `client.py` and `client.mjs` are independent remote
client smoke tests using both upstream releases at 4.36.0. They exercise
session lifecycle, navigation, locators, typing, clicking, DOM changes
and script results. They do not contribute WPT passes.

## Run

Use a disposable Linux CI host with `uv`, Git and a headless browser.
Run from this directory. `uv run run.py --hosts` fetches the pinned sparse
checkout and prints the entries to append to the browser host's `/etc/hosts`.
Trust `.wpt/tools/certs/cacert.pem` in that browser profile (see
`.github/workflows/webdriver-wpt.yml`). The browser must reach this runner's
loopback HTTP ports 8000/8001 and HTTPS ports 8443/8444; forward them for
remote machines. Keep the same DNS and trust configuration for both arms.

```sh
uv run run.py --webdriver-url http://127.0.0.1:4444
uv run run.py --server-cmd '../../target/release/millwright-webdriver' --url http://127.0.0.1:4444
```

`--server-cmd` launches an argv string with `PORT` set, then stops the
process group. If it exits, the runner records the restart in `restarts.json`
and starts a fresh server before the next case, without retrying any case.
Include any required server flags in the string. WPT's HTTP
transport requires a root endpoint. `--capabilities` accepts a JSON object
of launch options. Use `--shard 0/10` through `9/10` on separate hosts
with `PYTHONHASHSEED=0` to reproduce CI ordering and fixture reuse.
Use a fresh `--out` directory per run. A single run exits nonzero on pytest
failure. CI sets `WPT_REPORT_ONLY=1` to defer the verdict until comparison.

## Audit a run

```sh
gh run download RUN_ID --dir artifacts
python3 score.py artifacts 10
```

Each shard contains `config.json`, `log`, `pytest.xml` and `cases.json`.
The latter counts each node once, even if both its assertion and teardown
fail. Setup/teardown failures are errors, not evidence that the command
itself failed. A skip earns no pass. `score.py` rejects partial, duplicated
or mismatched inventories and writes `artifacts/gaps.txt`. A red parity
step means at least one ChromeDriver pass was lost or the data is incomplete.
Parity is the fraction of ChromeDriver-passing IDs also passed by the
candidate. Raw pass rates use all 3,954 IDs. Candidate-only passes cannot
cancel a loss. Use JUnit traces to separate fixture blockers from command
defects before prioritizing work.

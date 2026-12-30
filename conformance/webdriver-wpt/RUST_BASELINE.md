# Rust WebDriver Classic

## BiDi isolation and concurrent commands: 3,655/3,655 (100.00%)

The [push run](https://github.com/quality-sh/millwright/actions/runs/52745279830)
and [manual dispatch](https://github.com/quality-sh/millwright/actions/runs/52745299844)
each passed 21/21 jobs, including the new Rust and Selenium BiDi step.
Both arms completed the same 3,954 Classic case IDs, with no errors or skips.

| Run | ChromeDriver pass/fail | Rust pass/fail | Oracle passes retained |
|---|---:|---:|---:|
| Push | 3,655/299 | 3,825/129 | 3,655/3,655 |
| Dispatch | 3,654/300 | 3,825/129 | 3,654/3,654 |

Scoring both artifact sets produced empty `gaps.txt` files. Compared by ID
with run 52731657641, both Rust runs retained **all 3,655 prior oracle passes**
and the exact same 3,825 Rust passes. ChromeDriver gained `test_get_confirm_text`
in both runs. It lost `test_interspersed_wheel_pointermove` on push, and
`test_accept_confirm` and `test_spin_event_loop` on dispatch.

`dd9d37b280b4329ee17af880b047f4c8d5a1170a` rejects BiDi in packed mode.
The pool's first CI shard runs the Rust regression suite and Selenium BiDi.
The socket tests use a simulated CDP transport and real loopback WebSockets.
One test holds `Page.getFrameTree` open, injects 700 console events, checks
that the connection still answers commands and delivers a later event,
then deletes the session and checks that the socket task releases its slot.

### Local verification

The locked release built on CPUs 4 and 5. The default Rust suite passed
107 tests; all 119 passed with the 12 Chromium tests enabled. Clippy with
warnings denied, `cargo fmt --check` and `scripts/check-zero-patch.py` passed.
Selenium Python 4.36.0 passed Classic 5/5, `enterprise.py` 22/22 and `bidi.py`
4/4. With ChromeDriver and Chrome Headless Shell `151.0.7922.34`, seed 151
of `diff_pbt.py --count 60` recorded zero divergences in 1,820 standard and
1,789 packed steps on CPUs 4 and 5.

## BiDi upgrade: 3,655 of 3,655 oracle passes retained (100.00%)

[Classic run 52731657641](https://github.com/quality-sh/millwright/actions/runs/52731657641)
tested `dd134b6647bf995c9541a244f4fb966ee18d685d` on `exp/rust-wd-bidi`.
All 20 shards and the exact-parity job passed. Both arms ran the same 3,954
Classic cases at WPT `2c2e79b60e1c9448fe1bd76a8e851215fe6d038f` with
ChromeDriver and Chrome Headless Shell `151.0.7922.34`.

| Classic | Pass | Fail | Error | Skip |
|---|---:|---:|---:|---:|
| ChromeDriver | 3,655 | 299 | 0 | 0 |
| Rust | 3,825 | 129 | 0 | 0 |

Both passed 3,655 cases. Rust alone passed 170, ChromeDriver alone passed
zero, and neither passed 129. Scoring the downloaded artifacts produced
an empty `gaps.txt`. The gate measures retention of ChromeDriver passes.

Compared by ID with run 52651219679, Rust retained **3,654/3,654** previous
oracle passes and all 3,824 previous Rust passes. Its only gain was
`classic/new_session/websocket_url.py::test_bidi_upgrade`. ChromeDriver
gained `test_interspersed_wheel_pointermove` and `test_spin_event_loop`
and lost `test_get_confirm_text`. The score above uses only the new run.

```sh
gh run download 52731657641 -D /tmp/mw-rust-wpt-100
python3 conformance/webdriver-wpt/score.py /tmp/mw-rust-wpt-100 10
```

### Local verification

On CPUs 4 and 5, the locked release built and all 105 Rust tests passed
with ignored browser tests enabled. Clippy with warnings denied, formatting
and the zero-patch check passed. Seed 151 of `diff_pbt.py --count 60` had
zero divergences in 1,820 standard and 1,789 packed steps.

Selenium 4.36.0 passed Python Classic 5/5, `enterprise.py` 22/22 and
`bidi.py` 4/4. The latter exercises Selenium's console callback and context
tree, socket authorization, cross-session isolation, deletion during a
pending script, context commands, remote values and subscribed events.
This is local coverage of a core BiDi subset. The official run tests Classic.

The pinned Selenium JS suite passed 7/7 using the previous enterprise
adapter and its Node proxy. With the current `bench/adapter.mjs` it passed
6/7: the HTTPS fixture installs its self-signed certificate in Node's trust
store, which the Rust upstream client does not use. Both official Selenium
client smoke steps passed.

## Classic prompt handling and frame readiness

[Enterprise run 52651219679](https://github.com/quality-sh/millwright/actions/runs/52651219679)
tested `0e458ce7e9f898e2d55abd0a4c388d228c0048ff` on `exp/rust-wd-enterprise`.
All 20 shards completed the same 3,954 cases per arm at WPT
`2c2e79b60e1c9448fe1bd76a8e851215fe6d038f` with ChromeDriver and Chrome
Headless Shell `151.0.7922.34`. No shard recorded a restart or watchdog timeout.

| Classic | Pass | Fail | Error | Skip |
|---|---:|---:|---:|---:|
| ChromeDriver | 3,654 | 300 | 0 | 0 |
| Rust | 3,824 | 130 | 0 | 0 |

Rust retained **3,653 of 3,654 ChromeDriver passes (99.97%)**. Rust alone
passed 171 cases and neither driver passed 129. The exact-parity job failed
on one ChromeDriver-only pass: `classic/new_session/websocket_url.py::test_bidi_upgrade`.

Compared by ID with run 52647922549, Rust gained the `accept and notify`,
`dismiss and notify` and `ignore` variants of the Classic `beforeunload` test
and lost no passes. ChromeDriver regained `classic/send_alert_text/send.py::test_send_alert_text[]`,
which accounts for the change in denominator.

```sh
gh run download 52651219679 -D /tmp/mw-rust-wpt-enterprise-v3
python3 conformance/webdriver-wpt/score.py /tmp/mw-rust-wpt-enterprise-v3 10
```

The scorer writes the unmatched ID to `gaps.txt` and exits with status 1.

### Packed input after session teardown

At `548d3475`, seed 151 timed out in packed sequence 53 on the second
`Input.dispatchTouchEvent`. The trigger was in the preceding session. With
`--renderer-limit=1`, the following two-session reproducer failed on the
first pair for each input. Each session starts with the fixture navigation.

1. Switch to frame 0 (`same`), open an `alert`, then delete the session
   with the alert still open.
2. In a fresh session, run `button, click:0` or `touch`. The click returned
   HTTP 200 but left the title empty instead of `clicked`. The touch request
   exceeded the 15-second HTTP deadline.

Chromium [blocks input for the renderer process](https://github.com/chromium/chromium/blob/151.0.7922.34/content/browser/renderer_host/render_frame_host_impl.cc#L7341-L7350)
while a JavaScript dialog is open. Its unblock callback holds a weak reference
to the frame. Destroying the iframe first can leave the shared renderer
blocked. Packed teardown now awaits `Page.handleJavaScriptDialog` on the
owning CDP session before `Target.closeTarget`, including fallback cleanup.
The deterministic Rust test covers a child dialog in a non-current window
and checks that another session's dialog is left alone. Both reduced cases
passed with one renderer after the fix.

### Local checks

The release built and all 92 Rust tests passed, including ignored browser
tests and the simulated early frame context. Formatting and Clippy with
warnings denied passed. Selenium 4.36.0 passed 7/7 JavaScript and 5/5 Python
tests. All 22 enterprise tests passed, including local HTTP proxy routing,
CDP ping/pong, and Classic navigation across 15 prompt policies.

The differential check uses ChromeDriver and Chrome Headless Shell
`151.0.7922.34` and CPUs 4 and 5. Both drivers return `{}` for
`new Date(0)`. There is no exception for Date in the comparison.
Each cell below is a separate `diff_pbt.py --count 60` run. Packed mode
uses `--pack-renderers "$DRIVER"` with the default renderer limit.

| Seed | Standard steps | Packed steps |
|---|---:|---:|
| 151 | 1,820 | 1,789 |
| 152 | 1,820 | 1,798 |
| 153 | 1,783 | 1,793 |
| Total | 5,423 | 5,380 |

All six completed runs (360 sequences, 10,803 steps) had zero timeouts and
zero divergences. In a separate concurrent run sharing the same two CPUs,
standard seed 152 and packed seed 153 differed on `back`. ChromeDriver
returned the fixture instead of the initial document. A ChromeDriver-only
concurrency probe also observed this result. Both seeds passed individually.

## Historical enterprise isolation run: 3,649 of 3,653 oracle passes retained (99.89%)

[Enterprise isolation run 52647922549](https://github.com/quality-sh/millwright/actions/runs/52647922549)
tested `734cde4b6527c8814cb9843d71cd7c093b02b289` on `exp/rust-wd-enterprise`.
The matrix uses ten shards per arm at WPT `2c2e79b60e1c9448fe1bd76a8e851215fe6d038f`
with ChromeDriver and Chrome Headless Shell `151.0.7922.34`. The WPT client
sends its own headers. The runner no longer patches `HTTPConnection.request`.

All 20 shards passed. Both arms completed the same 3,954 cases with no errors,
skips, restarts or watchdog timeouts. **The parity job failed** on four IDs.

| Classic | Pass | Fail | Error | Skip |
|---|---:|---:|---:|---:|
| ChromeDriver | 3,653 | 301 | 0 | 0 |
| Rust | 3,821 | 133 | 0 | 0 |

Both passed 3,649 cases (99.89% of ChromeDriver passes). Rust alone passed
172, ChromeDriver alone passed 4, and neither passed 129.

Compared by case ID with [52625839900](https://github.com/quality-sh/millwright/actions/runs/52625839900),
Rust gained nine passes and lost three (net +6). The gains cover five cookie
commands in a removed frame, a modified array iterator, wheel and pointer
interleaving, window closure on pointer down, and double-click reset. ChromeDriver
lost `classic/send_alert_text/send.py::test_send_alert_text[]` between runs.

The three Rust regressions are the `accept and notify`, `dismiss and notify`
and `ignore` variants of
`classic/new_session/unhandled_prompt_behavior.py::test_beforeunload_prompts_always_automatically_accepted`.
The pinned tests require successful navigation and no remaining alert regardless
of the requested handler. The driver instead reports `unexpected alert open`
for notification policies and leaves an ignored prompt open. The fourth
ChromeDriver-only pass is the existing `classic/new_session/websocket_url.py::test_bidi_upgrade`.
The scoped CDP socket does not implement BiDi.

```sh
gh run download 52647922549 -D /tmp/mw-rust-wpt-enterprise-v2
python3 conformance/webdriver-wpt/score.py /tmp/mw-rust-wpt-enterprise-v2 10
```

The scorer writes `gaps.txt` and returns 1 for the four unmatched IDs.

### Local checks

The release built with the locked dependency graph. All 90 workspace tests
passed with ignored browser cases enabled. Formatting and Clippy with warnings
denied passed. Both unmodified Selenium 4.36.0 clients passed (JS 7/7, Python
5/5), as did `options.mjs` and the 21 tests in `enterprise.py`.

The enterprise suite needs a writable `DOWNLOAD_ROOT` matching the driver's
`--download-root`, plus `openssl` for the temporary self-signed TLS fixture.

```sh
export DOWNLOAD_ROOT=$(mktemp -d)
PORT=4444 target/release/millwright-webdriver --download-root="$DOWNLOAD_ROOT"
```

From `conformance/webdriver-wpt`, with the driver and matching ChromeDriver
started under `taskset -c 4,5`, `CHROME_BIN` and `ORACLE_BIN` pointing to the
same Headless Shell, and `DRIVER` the absolute path to the release binary:

```sh
uv run --no-project --with selenium==4.36.0 python enterprise.py http://127.0.0.1:4444
taskset -c 4,5 uv run --no-project --with selenium==4.36.0 python diff_pbt.py --seed 151 --count 60
taskset -c 4,5 uv run --no-project --with selenium==4.36.0 python diff_pbt.py --seed 151 --count 60 --pack-renderers "$DRIVER"
```

Seed 151 completed 60 per-context sequences (1,820 steps) and 60 packed
sequences (1,789 steps) pinned to CPUs 4 and 5. Each run recorded 46 Date
serialization differences and no other differences in the generated steps.

The differential check compares HTTP status, WebDriver errors, selected command
results and DOM/cookie observations after each step. It counts one explicit
serialization difference separately: ChromeDriver returns `{}` for `new Date(0)`;
Rust calls the inherited `toJSON` and returns `1970-01-01T00:00:00.000Z`.
Packed sequences use the single-origin fixture. Cross-site frames run in the
per-context sequences.

## Historical enterprise run: 3,652 of 3,654 oracle passes retained (99.95%)

[Enterprise run 52625839900](https://github.com/quality-sh/millwright/actions/runs/52625839900)
tested `471e00bcb811baa62a7a287ea1e6d6799ce1fbc0` on `exp/rust-wd-enterprise`.
All 20 shards succeeded. Both arms ran the same 3,954 Classic cases at WPT
`2c2e79b60e1c9448fe1bd76a8e851215fe6d038f` with Headless Shell 151.0.7922.34.
Neither arm had a restart, watchdog stop, error or skip. The exact-parity
gate failed on the two IDs below. No results were combined across runs.

| Measure | [Before](https://github.com/quality-sh/millwright/actions/runs/52469176124) | [Enterprise](https://github.com/quality-sh/millwright/actions/runs/52625839900) |
|---|---:|---:|
| ChromeDriver 151.0.7922.34 | 3,654 / 3,954 | 3,654 / 3,954 |
| Rust release | 3,546 / 3,954 (89.68%) | 3,815 / 3,954 (96.48%) |
| Both pass / ChromeDriver passes | 3,393 / 3,654 (92.86%) | 3,652 / 3,654 (99.95%) |
| ChromeDriver only | 261 | 2 |
| Rust only | 153 | 163 |
| Neither | 147 | 137 |

The ChromeDriver pass IDs were identical. Rust retained all 3,393 shared
passes and recovered 259 of 261 losses, including the Forward `beforeunload`
regression. The original ten groups below account for 190 recoveries:
63 cross-origin frames, 31 navigation prompts, 24 recursive references,
19 cookies, 10 pen/touch, 9 click scrolling, 9 collections, 9 permissions,
8 Send Keys and 8 frame validation. Rust recovered 69 of the other 71.

### Two ChromeDriver-only passes in the historical run

- `classic/new_session/websocket_url.py::test_bidi_upgrade`: no BiDi `webSocketUrl`.
  At that revision, the session exposed the initial page CDP endpoint.
- `classic/release_actions/sequence_tentative.py::test_release_mouse_sequence_resets_dblclick_state[without release actions]`:
  Rust emits an extra `dblclick` across consecutive action sequences.

### Historical verification and reproduction

The pinned WPT client omits the JSON media type. That revision of `run.py` supplied
`Content-Type: application/json` on WebDriver POSTs missing that header on
both arms. The upstream tests, request bodies and response scoring are
unchanged. The initial [transport failure](https://github.com/quality-sh/millwright/actions/runs/52622267120)
returned HTTP 415 from the hardened server and is excluded from the table.

```sh
gh run download 52625839900 -D results
python3 conformance/webdriver-wpt/score.py results 10
```

The scorer writes `results/gaps.txt` and exits 1 for the two unmatched IDs.
Local release verification passed the 80 Rust workspace tests including
ignored browser cases, formatting, Clippy with warnings denied, Selenium
4.36.0 JS (7/7), Python (5/5), `enterprise.py` (8/8) and `options.mjs`.
The additional clients verified mobile screen size, pixel ratio, touch,
user agent, language, CDP evaluation, download contents, cross-site input,
child history, popup references, cookies, serialization and Forward.

With matching driver and shell binaries, launch both servers under
`taskset -c 4,5` and run from `conformance/webdriver-wpt`:

```sh
ORACLE_BIN="$CHROME_BIN" taskset -c 4,5 uv run --no-project --with selenium==4.36.0 \
  python -B diff_pbt.py --oracle http://127.0.0.1:19515 \
  --rust http://127.0.0.1:19452 --seed 151 --count 60
```

All 60 sequences (1,175 steps) matched HTTP status, W3C error code and
observed DOM/cookie state. The shrinker isolated a random `cd_frame_id_`
attribute that ChromeDriver adds on frame switch. Snapshots remove that
attribute from a clone of the DOM, leaving the live document intact.

## Historical burndown: 3,393 of 3,654 oracle passes retained (92.86%)

[Actions 52469176124](https://github.com/quality-sh/millwright/actions/runs/52469176124)
tested `7bb3d997b45b1b0588c8bf1d6f91b553ada290f1` on `exp/rust-wd-wpt-burndown`.
All 20 shard jobs succeeded, including the Selenium client steps on both arms.
The exact-parity gate failed: **261 ChromeDriver passes remain unmatched**.
The server used its default isolated contexts. Packed mode and V8 cache
consumption were tested separately in the local Rust suite.

| Measure | [Baseline](https://github.com/quality-sh/millwright/actions/runs/52461011050) | [After](https://github.com/quality-sh/millwright/actions/runs/52469176124) |
|---|---:|---:|
| ChromeDriver 151.0.7922.34 | 3,654 / 3,954 | 3,654 / 3,954 |
| Rust release | 2,299 / 3,954 (58.14%) | 3,546 / 3,954 (89.68%) |
| Both pass / ChromeDriver passes | 2,244 / 3,654 (61.41%) | 3,393 / 3,654 (92.86%) |
| ChromeDriver only | 1,410 | 261 |
| Rust only | 55 | 153 |
| Neither | 245 | 147 |
| Rust watchdog stops | 6 | 0 |

The ChromeDriver pass IDs were identical across runs. Rust gained 1,150
of the original 1,410 losses and lost one previous shared pass, for a net
gain of **1,149**. In `classic/forward/user_prompts.py::test_default[beforeunload-None]`,
the URL still ended in `beforeunload.html` instead of `default.html`.
Neither arm restarted or hit the watchdog in the final run.

## Recovery by original blocker

Each row follows the original disjoint case IDs, regardless of which change
made the test pass. These are not total pass counts for the affected modules.

| Original failure | Recovered / lost |
|---|---:|
| Actions validation, including the six oversized durations | 268 / 268 |
| Capability validation and merging | 158 / 158 |
| Shadow-root retrieval and lookup | 146 / 146 |
| WebAuthn commands | 111 / 111 |
| Window closure fixture | 79 / 79 |
| Unknown versus stale element | 77 / 77 |
| Print Page | 40 / 40 |
| Special-key metadata | 37 / 37 |
| Computed label and role | 35 / 35 |
| Script reference types | 30 / 30 |
| **Ten groups** | **981 / 981** |
| Other original losses | 169 / 429 |

The [first rerun](https://github.com/quality-sh/millwright/actions/runs/52468410631)
retained 3,374 / 3,653. The final run followed corrections to Numpad Enter,
Semicolon and pointer coordinates. No results were combined across runs.

## Ten largest remaining groups

These disjoint groups account for 190 of the 261 losses. Classify by the
first matching row, using Rust `pytest.xml` messages and the IDs in `gaps.txt`.
The counts describe observations, not guaranteed gains.

| Cases | Failure group | Evidence |
|---:|---|---|
| 63 | Cross-origin frame access | Chromium reports `Blocked a frame` when reading a different origin's window |
| 31 | Navigation and `beforeunload` | IDs containing `beforeunload`; wrong URL or dialog state |
| 24 | Recursive serialization | `Maximum call stack size exceeded`, chiefly window/frame references |
| 19 | Cookie validation and retrieval | 16 `add_cookie` failures and 3 `get_named_cookie` results missing `sameSite` |
| 10 | Pen and touch event dispatch | `pointer_pen.py` and `pointer_touch.py`, including mouse events instead of pen/touch |
| 9 | Click scrolling | `test_partially_visible_does_not_scroll` changes the scroll position |
| 9 | Collection serialization | `collections.py` and `test_collection_*`, including DOM token and file lists |
| 9 | Permissions extension | `external/permissions` returns HTTP 404 instead of 400 |
| 8 | Element Send Keys | File upload focus, append and strict visibility; insertion point and transparent input |
| 8 | Switch to Frame | Invalid ID types, null input, shadow IDs and out-of-range numbers |

## Reproduction

Use WPT `2c2e79b60e1c9448fe1bd76a8e851215fe6d038f`, Classic only.
All 20 jobs logged Headless Shell 151.0.7922.34 SHA-256
`e11fc9ce65c96313476f7ee9844b6fb6a9220fb048693cfe9eee00acf4170a9f`.
Download into an empty directory. The scorer checks the inventory on both
arms and exits 1 for any lost oracle pass.

```sh
gh run download 52469176124 -D results
python3 conformance/webdriver-wpt/score.py results 10
```

## Final run by module

|Classic (pass/fail/error/skip)|ChromeDriver|Rust|Oracle passes lost|
|---|---:|---:|---:|
|accept_alert|9/0/0/0|8/1/0/0|1|
|add_cookie|46/1/0/0|30/17/0/0|16|
|back|47/3/0/0|32/18/0/0|15|
|close_window|31/0/0/0|31/0/0/0|0|
|delete_all_cookies|20/1/0/0|20/1/0/0|0|
|delete_cookie|21/1/0/0|21/1/0/0|0|
|delete_session|3/0/0/0|3/0/0/0|0|
|dismiss_alert|9/0/0/0|9/0/0/0|0|
|element_clear|128/4/0/0|124/8/0/0|7|
|element_click|117/5/0/0|90/32/0/0|30|
|element_send_keys|84/7/0/0|80/11/0/0|9|
|execute_async_script|164/10/0/0|155/19/0/0|19|
|execute_script|171/20/0/0|165/26/0/0|24|
|external|121/30/0/0|124/27/0/0|9|
|find_element|65/5/0/0|66/4/0/0|1|
|find_element_from_element|65/3/0/0|65/3/0/0|2|
|find_element_from_shadow_root|68/7/0/0|71/4/0/0|1|
|find_elements|62/2/0/0|62/2/0/0|1|
|find_elements_from_element|65/3/0/0|65/3/0/0|2|
|find_elements_from_shadow_root|68/7/0/0|71/4/0/0|1|
|forward|44/3/0/0|33/14/0/0|11|
|fullscreen_window|14/16/0/0|14/16/0/0|0|
|get_active_element|27/1/0/0|26/2/0/0|2|
|get_alert_text|7/0/0/0|7/0/0/0|0|
|get_all_cookies|14/8/0/0|14/8/0/0|0|
|get_computed_label|34/6/0/0|34/6/0/0|3|
|get_computed_role|33/3/0/0|33/3/0/0|3|
|get_current_url|29/1/0/0|27/3/0/0|2|
|get_element_attribute|52/2/0/0|52/2/0/0|2|
|get_element_css_value|30/2/0/0|31/1/0/0|1|
|get_element_property|53/2/0/0|50/5/0/0|5|
|get_element_rect|31/2/0/0|31/2/0/0|2|
|get_element_shadow_root|30/3/0/0|32/1/0/0|1|
|get_element_tag_name|35/9/0/0|39/5/0/0|3|
|get_element_text|39/3/0/0|36/6/0/0|5|
|get_named_cookie|25/1/0/0|22/4/0/0|3|
|get_page_source|20/1/0/0|21/0/0/0|0|
|get_timeouts|2/1/0/0|2/1/0/0|0|
|get_title|32/0/0/0|31/1/0/0|1|
|get_window_handle|22/0/0/0|22/0/0/0|0|
|get_window_handles|28/0/0/0|27/1/0/0|1|
|get_window_rect|21/0/0/0|21/0/0/0|0|
|interface|1/0/0/0|1/0/0/0|0|
|is_element_enabled|107/2/0/0|106/3/0/0|3|
|is_element_selected|34/2/0/0|34/2/0/0|2|
|maximize_window|19/12/0/0|19/12/0/0|0|
|minimize_window|28/2/0/0|28/2/0/0|0|
|navigate_to|36/1/0/0|34/3/0/0|2|
|new_session|360/9/0/0|358/11/0/0|7|
|new_window|40/2/0/0|34/8/0/0|6|
|perform_actions|679/68/0/0|687/60/0/0|31|
|print|54/0/0/0|54/0/0/0|0|
|refresh|33/1/0/0|27/7/0/0|6|
|release_actions|8/2/0/0|6/3/1/0|2|
|send_alert_text|19/0/0/0|16/3/0/0|3|
|set_timeouts|59/2/0/0|58/3/0/0|1|
|set_window_rect|80/11/0/0|85/6/0/0|3|
|status|1/1/0/0|1/1/0/0|0|
|switch_to_frame|36/2/0/0|28/10/0/0|10|
|switch_to_parent_frame|9/0/0/0|8/1/0/0|1|
|switch_to_window|10/0/0/0|10/0/0/0|0|
|take_element_screenshot|32/8/0/0|32/8/0/0|1|
|take_screenshot|23/2/0/0|23/2/0/0|0|
|Total|3654/300/0/0|3546/407/1/0|261|

## Historical baseline: 2,244 of 3,654 oracle passes retained

[Actions 52461011050](https://github.com/quality-sh/millwright/actions/runs/52461011050)
tested `0bec1fd548ec80c2b0806963583d886adcc5cc15` on `exp/rust-wd-wpt-scorecard`.
All 20 shard jobs and both Selenium client checks on each arm succeeded.
The parity gate failed because Rust lost 1,410 ChromeDriver passes.

| Measure | Result |
|---|---:|
| ChromeDriver 151.0.7922.34 | 3,654 / 3,954 (92.413%) |
| Rust millwright-webdriver, release | 2,299 / 3,954 (58.144%) |
| Oracle parity (both pass / oracle passes) | 2,244 / 3,654 (61.412%) |
| Only ChromeDriver passed | 1,410 |
| Only Rust passed | 55 |
| Neither passed | 245 |

### What ran

The harness from `8a59e9c` ran all Classic tests at WPT
`2c2e79b60e1c9448fe1bd76a8e851215fe6d038f` (63 modules, no BiDi).
Both arms used the Chrome for Testing Linux x64 Headless Shell 151.0.7922.34.
All 20 jobs logged SHA-256 `e11fc9ce65c96313476f7ee9844b6fb6a9220fb048693cfe9eee00acf4170a9f`.
This oracle differs from the full Chrome run in BASELINE.md.

The Moodle base `f6e7bed` includes Django `1fe52fc`. We applied the Galaxy
`528da65` beforeunload and screenshot race fixes with their regression tests.
Before measuring, we set `Cache-Control: no-cache` and
`Content-Type: application/json; charset=utf-8` on both success and error
JSON responses. There was no pre-header Rust measurement.

[First attempt](https://github.com/quality-sh/millwright/actions/runs/52451049425):
six Rust jobs exceeded 75 minutes. The complete run used the same Rust code
with a 60-second wall-clock watchdog per case on both arms. Six Rust cases
sent duration `9007199254740992` (four pauses, pointer move and wheel scroll).
Rust attempted to wait instead of rejecting the input. Each termination
counted against Rust; the harness restarted the server for the next case.
ChromeDriver had no restarts. No first-attempt results were mixed in.

### Ten largest original blockers

These are disjoint counts of **observed blockers**, not measured gains after
fixes. Each lost node ID was joined to its Rust JUnit failure or error and
checked against the watchdog log. Some changes require several commands;
passing a fixture can expose another failure in the test body.

| Rank | Change | Lost passes | Evidence in Rust artifacts |
|---:|---|---:|---|
| 1 | Validate Actions sources, subtypes, properties and numeric bounds before dispatch | 268 | `perform_actions/invalid.py`: 262 HTTP 200 instead of 400, plus six watchdog stops |
| 2 | Validate capabilities and reject malformed session merges | 158 | `new_session`: 200 instead of 400 in `invalid_capabilities.py` (152), `merge.py` (5), `no_capabilities.py` (1) |
| 3 | Implement shadow-root retrieval and scoped single/multiple lookup | 146 | `unknown command` in the three modules ending in `shadow_root` |
| 4 | Implement virtual authenticators and credential commands | 111 | `external/webauthn`: unknown command, including 66 setup errors |
| 5 | Synchronize window closure with handle enumeration | 79 | Fixture reported `Unable to close` during setup or teardown. Check handle removal before returning from close. |
| 6 | Distinguish unknown element IDs from detached known elements | 77 | Expected `no such element`, received `stale element reference` across 18 modules |
| 7 | Implement Print Page with input validation | 40 | `print`: unknown command, including 15 expected HTTP 400 responses |
| 8 | Map WebDriver special keys to native keydown metadata | 37 | `key_events.py::test_special_key_sends_keydown` event mismatches |
| 9 | Implement computed accessible label and role queries | 35 | `unknown command` in `get_computed_label` and `get_computed_role` |
| 10 | Reject non-string script reference IDs before deserialization | 30 | `test_invalid_argument_for_reference_with_invalid_type`: 15 sync and 15 async returned 200 instead of 400 |

The first five groups cover 762 losses. Recovering all of them with no
regressions would give 3,006 / 3,654 (82.266%) parity. All ten cover 981
losses, or 3,225 / 3,654 (88.259%) under the same assumption. The remaining
429 losses are outside these signatures. Rerun after each change to measure gains.

### Original run by module

Download `gh run download 52461011050 -D results` into an empty directory,
then run `python3 conformance/webdriver-wpt/score.py results 10`. The scorer
rejects missing, overlapping or mismatched IDs and exits 1 for lost passes.
`pool-*` is Rust. Counts are **pass / test failure / fixture error / skip**;
a setup or teardown error takes precedence over a test-body result.

|Classic (pass/fail/error/skip)|ChromeDriver|Rust|Oracle passes lost|
|---|---:|---:|---:|
|accept_alert|9/0/0/0|6/1/2/0|3|
|add_cookie|46/1/0/0|29/16/2/0|17|
|back|47/3/0/0|27/21/2/0|20|
|close_window|31/0/0/0|22/8/1/0|9|
|delete_all_cookies|20/1/0/0|20/0/1/0|0|
|delete_cookie|21/1/0/0|20/0/2/0|1|
|delete_session|3/0/0/0|3/0/0/0|0|
|dismiss_alert|9/0/0/0|7/0/2/0|2|
|element_clear|128/4/0/0|116/14/2/0|14|
|element_click|117/5/0/0|82/38/2/0|37|
|element_send_keys|84/7/0/0|72/17/2/0|15|
|execute_async_script|164/10/0/0|112/60/2/0|61|
|execute_script|171/20/0/0|120/69/2/0|68|
|external|121/30/0/0|1/65/85/0|120|
|find_element|65/5/0/0|63/5/2/0|3|
|find_element_from_element|65/3/0/0|59/7/2/0|6|
|find_element_from_shadow_root|68/7/0/0|0/73/2/0|68|
|find_elements|62/2/0/0|59/3/2/0|3|
|find_elements_from_element|65/3/0/0|59/7/2/0|6|
|find_elements_from_shadow_root|68/7/0/0|0/73/2/0|68|
|forward|44/3/0/0|29/16/2/0|15|
|fullscreen_window|14/16/0/0|12/16/2/0|2|
|get_active_element|27/1/0/0|24/2/2/0|3|
|get_alert_text|7/0/0/0|5/0/2/0|2|
|get_all_cookies|14/8/0/0|13/7/2/0|1|
|get_computed_label|34/6/0/0|12/27/1/0|22|
|get_computed_role|33/3/0/0|12/23/1/0|21|
|get_current_url|29/1/0/0|26/2/2/0|3|
|get_element_attribute|52/2/0/0|44/8/2/0|8|
|get_element_css_value|30/2/0/0|23/7/2/0|7|
|get_element_property|53/2/0/0|41/12/2/0|12|
|get_element_rect|31/2/0/0|23/8/2/0|8|
|get_element_shadow_root|30/3/0/0|12/19/2/0|18|
|get_element_tag_name|35/9/0/0|31/11/2/0|9|
|get_element_text|39/3/0/0|28/12/2/0|11|
|get_named_cookie|25/1/0/0|21/3/2/0|4|
|get_page_source|20/1/0/0|19/0/2/0|1|
|get_timeouts|2/1/0/0|2/1/0/0|0|
|get_title|32/0/0/0|29/1/2/0|3|
|get_window_handle|22/0/0/0|2/18/2/0|20|
|get_window_handles|28/0/0/0|25/1/2/0|3|
|get_window_rect|21/0/0/0|20/0/1/0|1|
|interface|1/0/0/0|1/0/0/0|0|
|is_element_enabled|107/2/0/0|98/9/2/0|9|
|is_element_selected|34/2/0/0|26/8/2/0|8|
|maximize_window|19/12/0/0|17/12/2/0|2|
|minimize_window|28/2/0/0|26/2/2/0|2|
|navigate_to|36/1/0/0|26/9/2/0|10|
|new_session|360/9/0/0|178/190/1/0|186|
|new_window|40/2/0/0|32/8/2/0|8|
|perform_actions|679/68/0/0|314/416/17/0|368|
|print|54/0/0/0|12/40/2/0|42|
|refresh|33/1/0/0|22/10/2/0|11|
|release_actions|8/2/0/0|6/2/2/0|3|
|send_alert_text|19/0/0/0|14/3/2/0|5|
|set_timeouts|59/2/0/0|35/26/0/0|24|
|set_window_rect|80/11/0/0|83/6/2/0|5|
|status|1/1/0/0|1/1/0/0|0|
|switch_to_frame|36/2/0/0|21/13/4/0|15|
|switch_to_parent_frame|9/0/0/0|4/3/2/0|5|
|switch_to_window|10/0/0/0|8/2/0/0|2|
|take_element_screenshot|32/8/0/0|24/14/2/0|8|
|take_screenshot|23/2/0/0|21/2/2/0|2|
|Total|3654/300/0/0|2299/1447/208/0|1410|

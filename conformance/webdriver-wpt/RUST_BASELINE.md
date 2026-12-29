# Rust WebDriver Classic baseline: 2,244 of 3,654 oracle passes retained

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

## What ran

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

## Ten largest identified blockers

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

## All 63 modules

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

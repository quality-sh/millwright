# Classic baseline: 82 of 3,664 ChromeDriver passes retained (2.238%)

[Actions 52375525664](https://github.com/quality-sh/millwright/actions/runs/52375525664)
ran harness `a2c7e5e3b1250cb90df80eb516cf43122dcdbdf9` on pooled TypeScript
`2da7d6a9871d9071ec91eee9aa4714bdadccd990` against Chrome for Testing
and ChromeDriver 151.0.7922.34. The pool used Playwright 1.62.1's Chromium
headless shell; ChromeDriver used full Chrome headless. Both passed Python
and JS Selenium checks. No server restarts. Only the parity gate failed.

Raw scores: 3,664/3,954 (92.666%) vs 83/3,954 (2.099%). One candidate-only
pass leaves 3,582 lost oracle passes. **Columns are pass / assertion or
test-body failure / fixture error / skip.** A zero does not imply an absent
command. The counts below are observed on this run, not universal browser
scores. See [reproduction and scoring](README.md).

## Fix order

1. Return `Cache-Control: no-cache` instead of `no-store` on success and
   error responses. This assertion blocked 1,113 lost oracle cases.
2. Implement native prompt handling and `unhandledPromptBehavior`.
   919 lost cases were in `user_prompts.py`; 780 lost cases timed out in
   dialog creation. Add multiple windows: 205 lost cases errored in
   setup involving `new_window()`, including history tests.
3. Tighten capability negotiation, payload validation and status/error
   mapping. 332 lost cases returned 200 where WPT required 400.
4. Complete Actions (source validation, ticks, pointer origins, wheel and
   release), script serialization, element lifetime and interaction semantics.
   Reassess after shared fixes: module counts overlap these causes.
5. Add shadow-root retrieval and scoped lookup, print, element screenshots,
   window geometry and extension endpoints. Track BiDi separately.

## All 63 modules

|Classic (pass/fail/error/skip)|ChromeDriver|Pool|Oracle passes lost|
|---|---:|---:|---:|
|accept_alert|9/0/0/0|0/7/2/0|9|
|add_cookie|46/1/0/0|0/45/2/0|46|
|back|47/3/0/0|0/0/50/0|47|
|close_window|31/0/0/0|0/30/1/0|31|
|delete_all_cookies|20/1/0/0|0/19/2/0|20|
|delete_cookie|21/1/0/0|0/20/2/0|21|
|delete_session|3/0/0/0|0/3/0/0|3|
|dismiss_alert|9/0/0/0|0/7/2/0|9|
|element_clear|125/7/0/0|8/122/2/0|117|
|element_click|117/5/0/0|4/116/2/0|114|
|element_send_keys|84/7/0/0|5/84/2/0|79|
|execute_async_script|164/10/0/0|0/172/2/0|164|
|execute_script|171/20/0/0|0/189/2/0|171|
|external|121/30/0/0|0/66/85/0|121|
|find_element|65/5/0/0|0/68/2/0|65|
|find_element_from_element|65/3/0/0|0/66/2/0|65|
|find_element_from_shadow_root|68/7/0/0|0/73/2/0|68|
|find_elements|62/2/0/0|0/62/2/0|62|
|find_elements_from_element|65/3/0/0|0/66/2/0|65|
|find_elements_from_shadow_root|68/7/0/0|0/73/2/0|68|
|forward|44/3/0/0|0/0/47/0|44|
|fullscreen_window|30/0/0/0|0/28/2/0|30|
|get_active_element|27/1/0/0|0/26/2/0|27|
|get_alert_text|7/0/0/0|0/5/2/0|7|
|get_all_cookies|14/8/0/0|0/20/2/0|14|
|get_computed_label|31/9/0/0|0/39/1/0|31|
|get_computed_role|30/6/0/0|0/35/1/0|30|
|get_current_url|29/1/0/0|0/28/2/0|29|
|get_element_attribute|52/2/0/0|0/52/2/0|52|
|get_element_css_value|30/2/0/0|0/30/2/0|30|
|get_element_property|53/2/0/0|0/53/2/0|53|
|get_element_rect|31/2/0/0|0/31/2/0|31|
|get_element_shadow_root|30/3/0/0|0/31/2/0|30|
|get_element_tag_name|35/9/0/0|0/42/2/0|35|
|get_element_text|39/3/0/0|0/40/2/0|39|
|get_named_cookie|25/1/0/0|0/24/2/0|25|
|get_page_source|20/1/0/0|0/19/2/0|20|
|get_timeouts|2/1/0/0|0/3/0/0|2|
|get_title|32/0/0/0|0/30/2/0|32|
|get_window_handle|22/0/0/0|0/20/2/0|22|
|get_window_handles|28/0/0/0|0/26/2/0|28|
|get_window_rect|21/0/0/0|0/19/2/0|21|
|interface|1/0/0/0|1/0/0/0|0|
|is_element_enabled|107/2/0/0|0/107/2/0|107|
|is_element_selected|34/2/0/0|0/34/2/0|34|
|maximize_window|19/12/0/0|0/29/2/0|19|
|minimize_window|29/1/0/0|0/28/2/0|29|
|navigate_to|36/1/0/0|0/34/3/0|36|
|new_session|360/9/0/0|14/355/0/0|346|
|new_window|40/2/0/0|0/40/2/0|40|
|perform_actions|680/67/0/0|48/660/39/0|632|
|print|54/0/0/0|0/52/2/0|54|
|refresh|33/1/0/0|0/32/2/0|33|
|release_actions|8/2/0/0|1/5/4/0|7|
|send_alert_text|19/0/0/0|0/0/19/0|19|
|set_timeouts|59/2/0/0|0/61/0/0|59|
|set_window_rect|81/10/0/0|0/89/2/0|81|
|status|1/1/0/0|1/1/0/0|0|
|switch_to_frame|36/2/0/0|1/33/4/0|35|
|switch_to_parent_frame|9/0/0/0|0/7/2/0|9|
|switch_to_window|10/0/0/0|0/10/0/0|10|
|take_element_screenshot|32/8/0/0|0/38/2/0|32|
|take_screenshot|23/2/0/0|0/23/2/0|23|
|Total|3664/290/0/0|83/3527/344/0|3582|

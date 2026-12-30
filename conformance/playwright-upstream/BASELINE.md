# Playwright upstream baseline — Sprint 1

## Before vs. Sprint 1

[Before: 622008c](https://github.com/quality-sh/millwright/actions/runs/52669438585) → [Sprint 1: e06b4f7381818b2fee9f54447f717580fb7407da](https://github.com/quality-sh/millwright/actions/runs/52686562777). Both runs used 20 shards and the same scorer. Shared passes rose by 423, or 25.50 percentage points. The pinned 10-file local pilot rose from 29/293 (9.90%) to 183/293 (62.46%).

| Category | Oracle passes | Before | Sprint 1 | Net passes |
|---|---:|---:|---:|---:|
| **Total** | **1,659** | **68 (4.10%)** | **491 (29.60%)** | **+423** |
| Browser integration | 168 | 1 (0.60%) | 25 (14.88%) | +24 |
| CLI and discovery | 136 | 5 (3.68%) | 63 (46.32%) | +58 |
| Config and projects | 83 | 3 (3.61%) | 27 (32.53%) | +24 |
| Core execution | 61 | 2 (3.28%) | 27 (44.26%) | +25 |
| Expect | 74 | 28 (37.84%) | 60 (81.08%) | +32 |
| Fixtures | 82 | 3 (3.66%) | 37 (45.12%) | +34 |
| Hooks and setup | 88 | 5 (5.68%) | 30 (34.09%) | +25 |
| Reporters and stdio | 507 | 4 (0.79%) | 61 (12.03%) | +57 |
| Retries and serial | 36 | 0 (0.00%) | 26 (72.22%) | +26 |
| Sharding and workers | 36 | 1 (2.78%) | 14 (38.89%) | +13 |
| Snapshots | 157 | 6 (3.82%) | 11 (7.01%) | +5 |
| Test API | 70 | 1 (1.43%) | 6 (8.57%) | +5 |
| Timeouts and teardown | 32 | 0 (0.00%) | 11 (34.38%) | +11 |
| TS, ESM and CJS | 129 | 9 (6.98%) | 93 (72.09%) | +84 |

## Sprint 2 priorities

The first ten entries in the ranked list below are the largest remaining clusters. Of the 181 “no tests found” gaps, 161 include `merge-reports` in candidate output. The runner treats that command as a test filter. Start with blob production and report merging before changing file discovery. The `reporter-html` deadline left 93 cases unstarted, up from 64. They remain in the denominator.

Missing-summary gaps fell from 548 to 15, module resolution or transform from 149 to 72, and CLI argument rejection from 48 to 14. `reporter-json` passed 15/15; `reporter-junit` passed 17/57. These clusters use the first matching diagnostic and can change as earlier failures are fixed.

## Sprint 1 evidence

[Actions run](https://github.com/quality-sh/millwright/actions/runs/52686562777) · Playwright 1.62.1 (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`) · Chromium 151.0.7922.34 · Node 22

78 of 78 eligible files measured; 21 excluded by [manifest](manifest.json). Paired counts are oracle/candidate. Parity = shared passes / oracle passes. See [method](README.md) for status definitions.

## By category

| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Total | 1693 | 1659 | 491 | 491 | 29.60% | 0 | 1168 | 2/1019 | 0/55 | 0/0 | 0/93 | 9/9 | 23/26 |
| Browser integration | 170 | 168 | 25 | 25 | 14.88% | 0 | 143 | 1/139 | 0/5 | 0/0 | 0/0 | 0/0 | 1/1 |
| CLI and discovery | 136 | 136 | 63 | 63 | 46.32% | 0 | 73 | 0/46 | 0/26 | 0/0 | 0/0 | 0/0 | 0/1 |
| Config and projects | 86 | 83 | 27 | 27 | 32.53% | 0 | 56 | 0/56 | 0/0 | 0/0 | 0/0 | 0/0 | 3/3 |
| Core execution | 62 | 61 | 27 | 27 | 44.26% | 0 | 34 | 0/30 | 0/4 | 0/0 | 0/0 | 1/1 | 0/0 |
| Expect | 89 | 74 | 60 | 60 | 81.08% | 0 | 14 | 0/11 | 0/3 | 0/0 | 0/0 | 0/0 | 15/15 |
| Fixtures | 82 | 82 | 37 | 37 | 45.12% | 0 | 45 | 0/44 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| Hooks and setup | 89 | 88 | 30 | 30 | 34.09% | 0 | 58 | 0/56 | 0/2 | 0/0 | 0/0 | 0/0 | 1/1 |
| Reporters and stdio | 516 | 507 | 61 | 61 | 12.03% | 0 | 446 | 1/343 | 0/11 | 0/0 | 0/93 | 8/8 | 0/0 |
| Retries and serial | 36 | 36 | 26 | 26 | 72.22% | 0 | 10 | 0/10 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| Sharding and workers | 36 | 36 | 14 | 14 | 38.89% | 0 | 22 | 0/22 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| Snapshots | 159 | 157 | 11 | 11 | 7.01% | 0 | 146 | 0/145 | 0/1 | 0/0 | 0/0 | 0/0 | 2/2 |
| Test API | 71 | 70 | 6 | 6 | 8.57% | 0 | 64 | 0/62 | 0/2 | 0/0 | 0/0 | 0/0 | 1/1 |
| Timeouts and teardown | 32 | 32 | 11 | 11 | 34.38% | 0 | 21 | 0/19 | 0/0 | 0/0 | 0/0 | 0/0 | 0/2 |
| TS, ESM and CJS | 129 | 129 | 93 | 93 | 72.09% | 0 | 36 | 0/36 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |

## Ranked gap clusters

First matching diagnostic or feature family; hypotheses, not confirmed independent defects.

1. Test discovery: no tests found: 181
2. Reporters and stdio: 173
3. Browser integration: 137
4. Execution: notRun: 93
5. Snapshots: 84
6. Module resolution or transform: 72
7. Test API: 58
8. Execution: timedOut: 55
9. Hooks and setup: 49
10. Config and projects: 45
11. Fixtures: 44
12. CLI and discovery: 29
13. TS, ESM and CJS: 25
14. Core execution: 23
15. Sharding and workers: 21
16. Timeouts and teardown: 19
17. Missing CLI summary or zero count: 15
18. CLI argument rejection: 14
19. Expect: 11
20. Retries and serial: 10
21. Unavailable API or callable: 5
22. Execution: unexercised: 4
23. JSON reporter contract: 1

## Outer runner incidents

- reporter-html candidate: file deadline

## By file (stem before .spec.ts)

| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| access-data | 4 | 4 | 2 | 2 | 50.00% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| aria-snapshot-file | 20 | 20 | 1 | 1 | 5.00% | 0 | 19 | 0/19 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| babel | 9 | 9 | 4 | 4 | 44.44% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| basic | 28 | 28 | 21 | 21 | 75.00% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| cache | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| command-line-filter | 10 | 10 | 5 | 5 | 50.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| config | 38 | 35 | 8 | 8 | 22.86% | 0 | 27 | 0/27 | 0/0 | 0/0 | 0/0 | 0/0 | 3/3 |
| decorators | 1 | 1 | 0 | 0 | 0.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| deps | 26 | 26 | 16 | 16 | 61.54% | 0 | 10 | 0/10 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| esm | 32 | 32 | 25 | 25 | 78.13% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| exit-code | 14 | 14 | 10 | 10 | 71.43% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| expect | 43 | 31 | 24 | 24 | 77.42% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 12/12 |
| expect-configure | 10 | 10 | 10 | 10 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| expect-poll | 16 | 15 | 13 | 13 | 86.67% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| expect-soft | 4 | 3 | 3 | 3 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| expect-to-pass | 16 | 15 | 10 | 10 | 66.67% | 0 | 5 | 0/2 | 0/3 | 0/0 | 0/0 | 0/0 | 1/1 |
| fixture-errors | 36 | 36 | 13 | 13 | 36.11% | 0 | 23 | 0/23 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| fixtures | 33 | 33 | 22 | 22 | 66.67% | 0 | 11 | 0/10 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| gitignore | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| global-setup | 16 | 15 | 6 | 6 | 40.00% | 0 | 9 | 0/9 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| golden | 54 | 53 | 2 | 2 | 3.77% | 0 | 51 | 0/51 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| hooks | 34 | 34 | 17 | 17 | 50.00% | 0 | 17 | 0/16 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| list-mode | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| loader | 55 | 55 | 40 | 40 | 72.73% | 0 | 15 | 0/15 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| match-grep | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| max-failures | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| only-changed | 13 | 13 | 9 | 9 | 69.23% | 0 | 4 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/1 |
| override-timeout | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| pause-at-end | 5 | 5 | 0 | 0 | 0.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright | 38 | 36 | 14 | 14 | 38.89% | 0 | 22 | 1/22 | 0/1 | 0/0 | 0/0 | 0/0 | 1/1 |
| playwright.artifacts | 13 | 13 | 0 | 0 | 0.00% | 0 | 13 | 0/13 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.config | 6 | 6 | 2 | 2 | 33.33% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.connect | 5 | 5 | 0 | 0 | 0.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.ct-build | 17 | 17 | 0 | 0 | 0.00% | 0 | 17 | 0/17 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.ct-react | 21 | 21 | 0 | 0 | 0.00% | 0 | 21 | 0/21 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.fetch | 4 | 4 | 3 | 3 | 75.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.reuse | 13 | 13 | 5 | 5 | 38.46% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.reuse.browser | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.trace | 52 | 52 | 1 | 1 | 1.92% | 0 | 51 | 0/51 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.unhandled | 4 | 4 | 0 | 0 | 0.00% | 0 | 4 | 0/0 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 |
| repeat-each | 2 | 2 | 1 | 1 | 50.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter | 39 | 38 | 3 | 3 | 7.89% | 0 | 35 | 0/35 | 0/0 | 0/0 | 0/0 | 1/1 | 0/0 |
| reporter-attachment | 16 | 16 | 2 | 2 | 12.50% | 0 | 14 | 0/14 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-base | 42 | 42 | 13 | 13 | 30.95% | 0 | 29 | 0/29 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-blob | 46 | 45 | 2 | 2 | 4.44% | 0 | 43 | 1/44 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-dot | 12 | 12 | 0 | 0 | 0.00% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-github | 12 | 12 | 0 | 0 | 0.00% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-html | 196 | 192 | 1 | 1 | 0.52% | 0 | 191 | 0/93 | 0/5 | 0/0 | 0/93 | 4/4 | 0/0 |
| reporter-json | 15 | 15 | 15 | 15 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-junit | 60 | 57 | 17 | 17 | 29.82% | 0 | 40 | 0/40 | 0/0 | 0/0 | 0/0 | 3/3 | 0/0 |
| reporter-line | 27 | 27 | 3 | 3 | 11.11% | 0 | 24 | 0/21 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-list | 31 | 31 | 0 | 0 | 0.00% | 0 | 31 | 0/28 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-onend | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-preprocess | 11 | 11 | 0 | 0 | 0.00% | 0 | 11 | 0/11 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| resolver | 32 | 32 | 24 | 24 | 75.00% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| retry | 14 | 14 | 9 | 9 | 64.29% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| runner | 30 | 29 | 4 | 4 | 13.79% | 0 | 25 | 0/21 | 0/4 | 0/0 | 0/0 | 1/1 | 0/0 |
| shard | 14 | 14 | 2 | 2 | 14.29% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| snapshot-path-template | 4 | 4 | 0 | 0 | 0.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| stdio | 6 | 6 | 3 | 3 | 50.00% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-extend | 7 | 7 | 1 | 1 | 14.29% | 0 | 6 | 0/6 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-grep | 5 | 5 | 1 | 1 | 20.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-ignore | 18 | 18 | 12 | 12 | 66.67% | 0 | 6 | 0/6 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-info | 4 | 4 | 1 | 1 | 25.00% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-list | 11 | 11 | 9 | 9 | 81.82% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-modifiers | 25 | 24 | 3 | 3 | 12.50% | 0 | 21 | 0/21 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| test-output-dir | 16 | 16 | 1 | 1 | 6.25% | 0 | 15 | 0/15 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-parallel | 9 | 9 | 5 | 5 | 55.56% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-serial | 12 | 12 | 12 | 12 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-step | 42 | 42 | 2 | 2 | 4.76% | 0 | 40 | 0/38 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-tag | 8 | 8 | 3 | 3 | 37.50% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-use | 6 | 6 | 1 | 1 | 16.67% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| timeout | 24 | 24 | 9 | 9 | 37.50% | 0 | 15 | 0/13 | 0/0 | 0/0 | 0/0 | 0/0 | 0/2 |
| to-have-screenshot | 66 | 65 | 7 | 7 | 10.77% | 0 | 58 | 0/58 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| update-aria-snapshot | 15 | 15 | 1 | 1 | 6.67% | 0 | 14 | 0/13 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| watch | 30 | 30 | 0 | 0 | 0.00% | 0 | 30 | 0/4 | 0/26 | 0/0 | 0/0 | 0/0 | 0/0 |
| web-server | 39 | 39 | 7 | 7 | 17.95% | 0 | 32 | 0/31 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| worker-index | 13 | 13 | 7 | 7 | 53.85% | 0 | 6 | 0/6 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |

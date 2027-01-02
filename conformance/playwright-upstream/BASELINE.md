# Playwright upstream runner results

## Recovery baseline

[Run 52958339012](https://github.com/quality-sh/millwright/actions/runs/52958339012) tested `de6d25e` with Playwright 1.62.1 and Chromium 151.0.7922.34. All 78 eligible files completed across 20 shards. Of 1,693 cases, stock passed 1,660. Millwright matched 742 of those passes (44.70%). The Core E2E subset matched 737 of 1,241 stock passes (59.39%).

[Run 52997224132](https://github.com/quality-sh/millwright/actions/runs/52997224132) tested `b87db3b` against the same inventory. Millwright retained all 742 passes and matched 752 of 1,659 stock passes. The ten additional cases cover fixture defaults, configuration, selectors, and fixture extensions.

[Run 53123681604](https://github.com/quality-sh/millwright/actions/runs/53123681604) tested `c33faf7` across all 78 files. Millwright matched 931 of 1,659 stock passes (56.12%) and 926 of 1,240 Core E2E passes (74.68%).

[Run 53158412343](https://github.com/quality-sh/millwright/actions/runs/53158412343) tested `764ec98` (#33, snapshot & screenshot parity) across all 78 files. Millwright matched 993 of 1,659 stock passes (59.86%) and 988 of 1,240 Core E2E passes (79.68%), retaining all 932 prior protected passes with zero regressions.

[Run 53210084954](https://github.com/quality-sh/millwright/actions/runs/53210084954) tested `853bbec` (#34, core reporter parity) across all 78 files. Millwright matched 1,047 of 1,660 stock passes (63.07%) and 1,042 of 1,241 Core E2E passes (83.96%), retaining all 994 prior protected passes with zero regressions.

[Run 53214602552](https://github.com/quality-sh/millwright/actions/runs/53214602552) tested `24ad1b8` (#35, ARIA snapshot file & inline update parity) across all 78 files. Millwright matched 1,075 of 1,659 stock passes (64.80%) and 1,070 of 1,240 Core E2E passes (86.29%), retaining all 1,047 prior protected passes with zero regressions.

The [regression gate](baseline.json) protects all 1,076 exercised Millwright passes by identity. A new pass cannot offset a loss. See the [method](README.md) for selection, delegated launches and scoring, and the [workflow](../../.github/workflows/playwright-upstream-conformance.yml) for the checks on later changes.

## Sprint 3 evidence

[20-shard run #52750979242](https://github.com/quality-sh/millwright/actions/runs/52750979242) measured `17c797990cc8df10112254c9050660c3a5f37519` (5,495 lines). The subsequent P1-A/P1-B hardening commit restores terminal output for non-printing reporters and validates trace ZIP entries. It passed local checks at 5,498 lines (`wc -l packages/millwright-runner/src/*`); the matrix scores below are for `17c7979`.

| Scope | [Sprint 2](https://github.com/quality-sh/millwright/actions/runs/52698132003) | Sprint 3 | Change in shared passes |
|---|---:|---:|---:|
| Core E2E | 575/1239 (46.41%) | 721/1240 (58.15%) | +146 |
| Full upstream | 579/1658 (34.92%) | 725/1659 (43.70%) | +146 |
| Local 10-file pilot | 190/293 (64.85%) | 212/293 (72.35%) | +22 |

All 78 eligible files completed without outer runner incidents. Both sides recorded zero crashes and zero not-run cases. One candidate-only pass in Config and projects does not count toward parity. Core gained 11.74 percentage points and has 519 gaps, including 13 candidate timeouts. At the measured denominator, 65% requires 85 more shared passes.

The comparison uses the same [scorer](score.mjs), [manifest](manifest.json) and upstream revision as Sprint 2. Each fraction counts shared passes over exercised oracle passes. The pilot measures ten files separately. The category totals include the full inventory, including cases outside Core E2E.

The runner now collects screenshots before page closure and decides retention after hooks. The pure-Node ZIP merger in [src/zip.ts](../../packages/millwright-runner/src/zip.ts) uses `node:zlib` to combine context traces with test steps. Server readiness can capture environment values from stdout and stderr. Suite hooks get separate deadlines, and step reporters receive locations and skip annotations.

| Full upstream category | Sprint 2 | Sprint 3 | Change in shared passes |
|---|---:|---:|---:|
| Browser integration | 39/168 (23.21%) | 88/168 (52.38%) | +49 |
| CLI and discovery | 70/136 (51.47%) | 73/136 (53.68%) | +3 |
| Config and projects | 41/83 (49.40%) | 52/83 (62.65%) | +11 |
| Core execution | 27/61 (44.26%) | 28/61 (45.90%) | +1 |
| Expect | 66/74 (89.19%) | 66/74 (89.19%) | 0 |
| Fixtures | 37/81 (45.68%) | 49/82 (59.76%) | +12 |
| Hooks and setup | 40/88 (45.45%) | 71/88 (80.68%) | +31 |
| Reporters and stdio | 61/507 (12.03%) | 62/507 (12.23%) | +1 |
| Retries and serial | 27/36 (75.00%) | 27/36 (75.00%) | 0 |
| Sharding and workers | 24/36 (66.67%) | 24/36 (66.67%) | 0 |
| Snapshots | 36/157 (22.93%) | 38/157 (24.20%) | +2 |
| Test API | 11/70 (15.71%) | 41/70 (58.57%) | +30 |
| Timeouts and teardown | 13/32 (40.63%) | 18/32 (56.25%) | +5 |
| TS, ESM and CJS | 87/129 (67.44%) | 88/129 (68.22%) | +1 |

`playwright.artifacts` rose from 0/13 to 13/13, `playwright.trace` from 7/52 to 39/52, and `web-server` from 18/39 to 37/39. Both remaining server cases import the upstream runner's web server plugin. Trace gaps include source selection, interrupted tests and errors in `beforeAll`.

The largest remaining Core gaps by file are `to-have-screenshot` (45), `golden` (40), `runner` (25), `test-step` (20), `aria-snapshot-file` (19), `loader` (18) and `reporter-list` (18).

Local checks on CPUs 2 and 3: 107/107 runner tests with no skips, 3/3 Python harness tests, 4/4 scorer tests, 15/15 Playwright obligations with rejected mutants, 4/4 virtual-isolation cases, 2/2 security cases and 11/11 Effect tests. The build, strict TypeScript, ESLint, zero-patch and Provenance checks passed. The earlier pilot replaces the interrupted `expect` oracle and its paired candidate with a rerun of that file. The official matrix required no replacement.

## History through Sprint 2

| Measurement | [Baseline](https://github.com/quality-sh/millwright/actions/runs/52669438585) | [Sprint 1](https://github.com/quality-sh/millwright/actions/runs/52686562777) | [Sprint 2](https://github.com/quality-sh/millwright/actions/runs/52698132003) |
|---|---:|---:|---:|
| Full upstream | 68/1659 (4.10%) | 491/1659 (29.60%) | 579/1658 (34.92%) |
| Core E2E | 68/1240 (5.48%) | 484/1240 (39.03%) | 575/1239 (46.41%) |
| Local 10-file pilot | 29/293 (9.90%) | 183/293 (62.46%) | 190/293 (64.85%) |

Each cell is shared passes / oracle passes. Both historical Core scores use the same Sprint 2 filter on the original inventories and event logs. Historical launch classifications are unchanged. In Sprint 2 the harness also marks delegated watch, pause, merge and show-report launches as unexercised. The [local pilot](README.md) covers ten files only; it is separate from the 20-shard run.

The full inventory stayed at 1,693 cases. The oracle recorded one fewer exercised pass: two config cases exchanged pass/unexercised status, and `fixtures › should teardown fixtures after timeout` became unexercised. The candidate-only pass does not count toward parity.

Sprint 2 gained 88 shared passes overall and 91 in Core E2E. The largest category gain was snapshots (+25). TS, ESM and CJS lost six shared passes; three pilot cases relied on the removed JSX implementation. Browser integration remains partial: `playwright.unhandled` passed 4/4, `playwright.trace` passed 7/52 and `playwright.artifacts` passed 0/13.

## Historical change by category through Sprint 2 (full upstream)

| Category | Baseline | Sprint 1 | Sprint 2 | Shared pass change since Sprint 1 |
|---|---:|---:|---:|---:|
| Total | 68/1659 (4.10%) | 491/1659 (29.60%) | 579/1658 (34.92%) | +88 |
| Browser integration | 1/168 (0.60%) | 25/168 (14.88%) | 39/168 (23.21%) | +14 |
| CLI and discovery | 5/136 (3.68%) | 63/136 (46.32%) | 70/136 (51.47%) | +7 |
| Config and projects | 3/83 (3.61%) | 27/83 (32.53%) | 41/83 (49.40%) | +14 |
| Core execution | 2/61 (3.28%) | 27/61 (44.26%) | 27/61 (44.26%) | +0 |
| Expect | 28/74 (37.84%) | 60/74 (81.08%) | 66/74 (89.19%) | +6 |
| Fixtures | 3/82 (3.66%) | 37/82 (45.12%) | 37/81 (45.68%) | +0 |
| Hooks and setup | 5/88 (5.68%) | 30/88 (34.09%) | 40/88 (45.45%) | +10 |
| Reporters and stdio | 4/507 (0.79%) | 61/507 (12.03%) | 61/507 (12.03%) | +0 |
| Retries and serial | 0/36 (0.00%) | 26/36 (72.22%) | 27/36 (75.00%) | +1 |
| Sharding and workers | 1/36 (2.78%) | 14/36 (38.89%) | 24/36 (66.67%) | +10 |
| Snapshots | 6/157 (3.82%) | 11/157 (7.01%) | 36/157 (22.93%) | +25 |
| Test API | 1/70 (1.43%) | 6/70 (8.57%) | 11/70 (15.71%) | +5 |
| Timeouts and teardown | 0/32 (0.00%) | 11/32 (34.38%) | 13/32 (40.63%) | +2 |
| TS, ESM and CJS | 9/129 (6.98%) | 93/129 (72.09%) | 87/129 (67.44%) | -6 |

## Sprint 2 evidence

Runner commit `5e83c3e79422062149510d2e73284443c474def6` · 4,684 lines in `packages/millwright-runner/src/`.

Local checks: 66/66 Node tests, 3/3 Python harness tests, 4/4 scorer tests, 15/15 Playwright obligations with rejected trace mutants, 4/4 virtual-isolation cases and 2/2 security cases. TypeScript and ESLint passed. The source and test scan found no non-Provenance comments, lint suppressions or Playwright patch indicators.

The [regressions](../../packages/millwright-runner/test/report.test.mjs) cover timeout isolation and hook closure, worker teardown output, single reporter finalization, reporter exceptions, worker environment inheritance, bounded output capture, body-only attachments, discovery and setup errors, custom TypeScript reporters, CJS changed-file selection, unrun outcomes, XML controls, step frames, custom file locations, tags, retry counters and encoded writes. The output test checks the per-attempt retention limit. It does not measure heap usage at 64 or 128 workers.

[Actions run](https://github.com/quality-sh/millwright/actions/runs/52698132003) · Playwright 1.62.1 (`26a9e470a7b3c7822084b09fb7f13902c5f37b51`) · Chromium 151.0.7922.34 · Node 22

78 of 78 eligible files measured; 21 excluded by [manifest](manifest.json). Paired counts are oracle/candidate. Parity = shared passes / oracle passes. See [method](README.md) for status definitions.

## Sprint 2 parity scorecard

| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Full upstream | 1693 | 1658 | 580 | 579 | 34.92% | 1 | 1079 | 2/1033 | 0/41 | 0/0 | 0/0 | 9/9 | 24/30 |
| Core E2E | 1265 | 1239 | 576 | 575 | 46.41% | 1 | 664 | 1/647 | 0/15 | 0/0 | 0/0 | 1/1 | 24/26 |

Core excludes reporter-html, reporter-blob, watch, playwright.ct-*, pause-at-end, babel, decorators and the merged › reporter variants (useIntermediateMergeReport). All remain in Full upstream. Delegated launches earn no candidate credit.

## By category

| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Total | 1693 | 1658 | 580 | 579 | 34.92% | 1 | 1079 | 2/1033 | 0/41 | 0/0 | 0/0 | 9/9 | 24/30 |
| Browser integration | 170 | 168 | 39 | 39 | 23.21% | 0 | 129 | 1/129 | 0/1 | 0/0 | 0/0 | 0/0 | 1/1 |
| CLI and discovery | 136 | 136 | 70 | 70 | 51.47% | 0 | 66 | 0/39 | 0/26 | 0/0 | 0/0 | 0/0 | 0/1 |
| Config and projects | 86 | 83 | 41 | 41 | 49.40% | 0 | 42 | 0/42 | 0/0 | 0/0 | 0/0 | 0/0 | 3/3 |
| Core execution | 62 | 61 | 27 | 27 | 44.26% | 0 | 34 | 0/31 | 0/3 | 0/0 | 0/0 | 1/1 | 0/0 |
| Expect | 89 | 74 | 66 | 66 | 89.19% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 15/15 |
| Fixtures | 82 | 81 | 38 | 37 | 45.68% | 1 | 44 | 0/43 | 0/1 | 0/0 | 0/0 | 0/0 | 1/0 |
| Hooks and setup | 89 | 88 | 40 | 40 | 45.45% | 0 | 48 | 0/47 | 0/1 | 0/0 | 0/0 | 0/0 | 1/1 |
| Reporters and stdio | 516 | 507 | 61 | 61 | 12.03% | 0 | 446 | 1/437 | 0/6 | 0/0 | 0/0 | 8/8 | 0/4 |
| Retries and serial | 36 | 36 | 27 | 27 | 75.00% | 0 | 9 | 0/9 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| Sharding and workers | 36 | 36 | 24 | 24 | 66.67% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| Snapshots | 159 | 157 | 36 | 36 | 22.93% | 0 | 121 | 0/120 | 0/1 | 0/0 | 0/0 | 0/0 | 2/2 |
| Test API | 71 | 70 | 11 | 11 | 15.71% | 0 | 59 | 0/57 | 0/2 | 0/0 | 0/0 | 0/0 | 1/1 |
| Timeouts and teardown | 32 | 32 | 13 | 13 | 40.63% | 0 | 19 | 0/17 | 0/0 | 0/0 | 0/0 | 0/0 | 0/2 |
| TS, ESM and CJS | 129 | 129 | 87 | 87 | 67.44% | 0 | 42 | 0/42 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |

## Ranked gap clusters

First matching diagnostic or feature family; hypotheses, not confirmed independent defects.

1. Reporters and stdio: 408
2. Browser integration: 125
3. Snapshots: 109
4. Test API: 55
5. Missing CLI summary or zero count: 46
6. Fixtures: 43
7. Execution: timedOut: 41
8. Hooks and setup: 41
9. Config and projects: 37
10. TS, ESM and CJS: 26
11. Core execution: 23
12. CLI and discovery: 21
13. Test discovery: no tests found: 19
14. Timeouts and teardown: 17
15. CLI argument rejection: 14
16. Module resolution or transform: 12
17. Sharding and workers: 11
18. Retries and serial: 9
19. Execution: unexercised: 8
20. Expect: 8
21. Unavailable API or callable: 5
22. JSON reporter contract: 1

## Outer runner incidents

None.

## By file (stem before .spec.ts)

| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| access-data | 4 | 4 | 2 | 2 | 50.00% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| aria-snapshot-file | 20 | 20 | 1 | 1 | 5.00% | 0 | 19 | 0/19 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| babel | 9 | 9 | 4 | 4 | 44.44% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| basic | 28 | 28 | 21 | 21 | 75.00% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| cache | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| command-line-filter | 10 | 10 | 5 | 5 | 50.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| config | 38 | 35 | 11 | 11 | 31.43% | 0 | 24 | 0/24 | 0/0 | 0/0 | 0/0 | 0/0 | 3/3 |
| decorators | 1 | 1 | 0 | 0 | 0.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| deps | 26 | 26 | 19 | 19 | 73.08% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| esm | 32 | 32 | 23 | 23 | 71.88% | 0 | 9 | 0/9 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| exit-code | 14 | 14 | 10 | 10 | 71.43% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| expect | 43 | 31 | 26 | 26 | 83.87% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 12/12 |
| expect-configure | 10 | 10 | 10 | 10 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| expect-poll | 16 | 15 | 13 | 13 | 86.67% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| expect-soft | 4 | 3 | 3 | 3 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| expect-to-pass | 16 | 15 | 14 | 14 | 93.33% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| fixture-errors | 36 | 36 | 13 | 13 | 36.11% | 0 | 23 | 0/23 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| fixtures | 33 | 32 | 22 | 21 | 65.63% | 1 | 11 | 0/10 | 0/1 | 0/0 | 0/0 | 0/0 | 1/0 |
| gitignore | 8 | 8 | 7 | 7 | 87.50% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| global-setup | 16 | 15 | 1 | 1 | 6.67% | 0 | 14 | 0/14 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| golden | 54 | 53 | 12 | 12 | 22.64% | 0 | 41 | 0/41 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| hooks | 34 | 34 | 21 | 21 | 61.76% | 0 | 13 | 0/12 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| list-mode | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| loader | 55 | 55 | 36 | 36 | 65.45% | 0 | 19 | 0/19 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| match-grep | 8 | 8 | 4 | 4 | 50.00% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| max-failures | 8 | 8 | 5 | 5 | 62.50% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| only-changed | 13 | 13 | 9 | 9 | 69.23% | 0 | 4 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/1 |
| override-timeout | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| pause-at-end | 5 | 5 | 0 | 0 | 0.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright | 38 | 36 | 19 | 19 | 52.78% | 0 | 17 | 1/17 | 0/1 | 0/0 | 0/0 | 0/0 | 1/1 |
| playwright.artifacts | 13 | 13 | 0 | 0 | 0.00% | 0 | 13 | 0/13 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.config | 6 | 6 | 2 | 2 | 33.33% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.connect | 5 | 5 | 0 | 0 | 0.00% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.ct-build | 17 | 17 | 0 | 0 | 0.00% | 0 | 17 | 0/17 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.ct-react | 21 | 21 | 0 | 0 | 0.00% | 0 | 21 | 0/21 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.fetch | 4 | 4 | 2 | 2 | 50.00% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.reuse | 13 | 13 | 5 | 5 | 38.46% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.reuse.browser | 3 | 3 | 2 | 2 | 66.67% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.trace | 52 | 52 | 7 | 7 | 13.46% | 0 | 45 | 0/45 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| playwright.unhandled | 4 | 4 | 4 | 4 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| repeat-each | 2 | 2 | 1 | 1 | 50.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter | 39 | 38 | 6 | 6 | 15.79% | 0 | 32 | 0/32 | 0/0 | 0/0 | 0/0 | 1/1 | 0/0 |
| reporter-attachment | 16 | 16 | 2 | 2 | 12.50% | 0 | 14 | 0/14 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-base | 42 | 42 | 13 | 13 | 30.95% | 0 | 29 | 0/29 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-blob | 46 | 45 | 0 | 0 | 0.00% | 0 | 45 | 1/44 | 0/0 | 0/0 | 0/0 | 0/0 | 0/2 |
| reporter-dot | 12 | 12 | 0 | 0 | 0.00% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-github | 12 | 12 | 0 | 0 | 0.00% | 0 | 12 | 0/12 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-html | 196 | 192 | 0 | 0 | 0.00% | 0 | 192 | 0/190 | 0/0 | 0/0 | 0/0 | 4/4 | 0/2 |
| reporter-json | 15 | 15 | 14 | 14 | 93.33% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-junit | 60 | 57 | 18 | 18 | 31.58% | 0 | 39 | 0/39 | 0/0 | 0/0 | 0/0 | 3/3 | 0/0 |
| reporter-line | 27 | 27 | 3 | 3 | 11.11% | 0 | 24 | 0/21 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-list | 31 | 31 | 0 | 0 | 0.00% | 0 | 31 | 0/28 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-onend | 3 | 3 | 1 | 1 | 33.33% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| reporter-preprocess | 11 | 11 | 0 | 0 | 0.00% | 0 | 11 | 0/11 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| resolver | 32 | 32 | 24 | 24 | 75.00% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| retry | 14 | 14 | 9 | 9 | 64.29% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| runner | 30 | 29 | 4 | 4 | 13.79% | 0 | 25 | 0/22 | 0/3 | 0/0 | 0/0 | 1/1 | 0/0 |
| shard | 14 | 14 | 11 | 11 | 78.57% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| snapshot-path-template | 4 | 4 | 3 | 3 | 75.00% | 0 | 1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| stdio | 6 | 6 | 4 | 4 | 66.67% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-extend | 7 | 7 | 0 | 0 | 0.00% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-grep | 5 | 5 | 5 | 5 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-ignore | 18 | 18 | 10 | 10 | 55.56% | 0 | 8 | 0/8 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-info | 4 | 4 | 4 | 4 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-list | 11 | 11 | 9 | 9 | 81.82% | 0 | 2 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-modifiers | 25 | 24 | 4 | 4 | 16.67% | 0 | 20 | 0/20 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| test-output-dir | 16 | 16 | 9 | 9 | 56.25% | 0 | 7 | 0/7 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-parallel | 9 | 9 | 5 | 5 | 55.56% | 0 | 4 | 0/4 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-serial | 12 | 12 | 12 | 12 | 100.00% | 0 | 0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-step | 42 | 42 | 3 | 3 | 7.14% | 0 | 39 | 0/37 | 0/2 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-tag | 8 | 8 | 5 | 5 | 62.50% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| test-use | 6 | 6 | 3 | 3 | 50.00% | 0 | 3 | 0/3 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| timeout | 24 | 24 | 11 | 11 | 45.83% | 0 | 13 | 0/11 | 0/0 | 0/0 | 0/0 | 0/0 | 0/2 |
| to-have-screenshot | 66 | 65 | 19 | 19 | 29.23% | 0 | 46 | 0/46 | 0/0 | 0/0 | 0/0 | 0/0 | 1/1 |
| update-aria-snapshot | 15 | 15 | 1 | 1 | 6.67% | 0 | 14 | 0/13 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 |
| watch | 30 | 30 | 0 | 0 | 0.00% | 0 | 30 | 0/4 | 0/26 | 0/0 | 0/0 | 0/0 | 0/0 |
| web-server | 39 | 39 | 18 | 18 | 46.15% | 0 | 21 | 0/21 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| worker-index | 13 | 13 | 8 | 8 | 61.54% | 0 | 5 | 0/5 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |

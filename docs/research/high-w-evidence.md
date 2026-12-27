# Two-core high-concurrency measurements

One xyflow trial and two SPA trials per cell. Fresh cgroup v2 per CLI execution, CPU affinity 0–1,
200000/100000 quota, memory.max 8589934592, memory.swap.max 0. Monitor
outside group. Wall includes CLI startup and shutdown, sampled every 150 ms.
Rate counts passes per full wall minute. p50/p95 are nearest-rank successful
worker Before Hooks → After Hooks times in ms. CPU is usage_usec in seconds.
Memory is kernel memory.peak in MiB; kills are memory.events oom_kill.
N/C/R are independent sampled process maxima for Node, Chromium, and
renderers (included in Chromium). Overlap uses worker hook timestamps.
Recompute with `python3 bench/summarize-highw.py <artifact-directory>`.

## xyflow

[Run 52074255080](https://github.com/quality-sh/millwright/actions/runs/52074255080),
commit 1d7eb71. Separate application VM via Cloudflare. Pinned xyflow
69efc8e, 9 representative specs, 58 tests × 2, Playwright 1.62.1.
All arms passed the driver's manifest and outcome checks. Its outer timer
also includes the Python supervisor startup/cleanup; the following uses
the same inner timer and percentiles as the SPA.

| W | Arm | Pass | Wall s | /min | p50 | p95 | CPU s | MiB | Kills | Overlap | N/C/R |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
|8|Stock|116|29.28|237.7|1513|2763|55.93|1793.96|0|8|9/48/8|
|8|Mega|116|18.43|377.7|1081|1743|35.30|551.46|0|8|1/22/12|
|16|Stock|116|38.16|182.4|3575|5930|73.01|3296.82|0|16|17/96/16|
|16|Mega|116|18.82|369.9|1948|4318|36.10|749.12|0|16|1/30/20|
|32|Stock|116|55.63|125.1|9409|13417|104.81|5959.14|0|32|34/192/32|
|32|Mega|116|20.59|338.1|3926|11652|39.13|1157.75|0|32|1/46/36|

## SPA, first trial

[Run 52074402527](https://github.com/quality-sh/millwright/actions/runs/52074402527),
commit 79aba9f. 256 distinct journeys, zero retries, 30 s test and 5 s
assertion deadlines. Application on CPUs 2–3 outside the benchmark group.
Loopback HTTP, with server-side 250/300/250/300 ms login, list, create,
refresh delays. Packed adds `--pack-renderers --renderer-limit=4
--pack-origin-mode=passthrough` and checks the synthetic hostname.
The initial argv-based process classifier missed SPA renderers: omit its
Chromium counts. On OOM, passes are recorded completions before termination,
and overlap is reconstructed from available hook events.

| W | Arm | Pass | Wall s | /min | p50 | p95 | CPU s | MiB | Kills | Overlap | Nodes |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|8|Stock|256|152.76|100.6|4327|5125|291.52|2819.93|0|8|9|
|8|Mega|256|150.90|101.8|4583|5581|290.14|1109.78|0|8|1|
|8|Packed|256|108.96|141.0|3282|4977|136.47|926.29|0|8|1|
|16|Stock|256|141.52|108.5|7516|21670|259.64|5197.82|0|16|17|
|16|Mega|256|128.28|119.7|7773|9612|247.18|1594.77|0|16|1|
|16|Packed|256|71.96|213.4|4400|6035|115.71|1094.69|0|16|1|
|32|Stock|0|36.52|0|—|—|65.28|8192.28|1|32|35|
|32|Mega|256|135.63|113.2|16202|20485|265.70|2691.82|0|32|1|
|32|Packed|256|55.10|278.8|6407|8977|102.84|1489.64|0|32|1|
|64|Stock|0|22.95|0|—|—|45.04|8192.00|2|64|66|
|64|Mega|117|133.93|52.4|27844|30858|250.33|4744.27|0|64|1|
|64|Packed|256|50.51|304.1|11906|14119|97.11|2022.90|0|64|1|
|128|Stock|0|31.64|0|—|—|62.40|8192.00|2|—|129|
|128|Mega|0|106.44|0|—|—|195.70|7110.51|0|128|1|
|128|Packed|37|75.32|29.5|31046|34493|146.54|2386.50|0|128|1|

Stock `memory.events` oom / oom_kill: 117/1, 175/2 and 103/2
at W32/64/128 respectively. W128 spent about 59.94 of 62.40 CPU s
in Node with no test starts observed. Mega W64 had 139 test timeouts;
W128 had 256, all at initial navigation or login URL validation
(`bench/spa-wait/spa-wait.spec.mjs:14,17`). Packed W128 had 215 test
timeouts and 4 failures waiting for the post-login URL at line 23.
Elapsed hook time includes teardown and can exceed the configured timeout.
No Millwright arm hit memory.max. Packed W128 used 97.3% of CPU capacity,
33.2 s coordinator CPU in 75.32 s wall, event-loop p95 58.6 ms.

## SPA, repeat with executable-based process classification

[Run 52076536917](https://github.com/quality-sh/millwright/actions/runs/52076536917),
commit d75e1df. All 15 standard cells saved. The job failed afterwards
because a separate extended-deadline diagnostic lacked its own cgroup.
Chrome counts include crashpad helpers. The SPA used runner Chrome;
xyflow set CHROME_BIN to Playwright's headless shell. Compare arms within
workloads. A zero renderer peak means none sampled before termination.

| W | Arm | Pass | Wall s | /min | p50 | p95 | CPU s | MiB | Kills | Overlap | N/C/R |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
|8|Stock|256|156.68|98.0|4553|5289|304.86|2810.33|0|8|9/88/24|
|8|Mega|256|154.43|99.5|4704|5756|298.36|1104.68|0|8|1/45/29|
|8|Packed|256|110.30|139.3|3284|4783|138.58|927.43|0|8|1/12/4|
|16|Stock|256|133.15|115.4|7697|12229|261.06|5185.56|0|16|17/176/48|
|16|Mega|256|125.09|122.8|7615|9283|238.69|1595.83|0|16|1/62/45|
|16|Packed|256|65.57|234.2|4064|5451|102.75|1050.05|0|16|1/12/4|
|32|Stock|0|38.05|0|—|—|75.68|8192.13|1|32|34/352/96|
|32|Mega|256|138.78|110.7|16849|21843|273.14|2707.63|0|32|1/95/78|
|32|Packed|256|61.01|251.8|6906|8995|104.34|1940.86|0|32|1/12/4|
|64|Stock|0|33.67|0|—|—|67.30|8192.00|1|64|67/320/0|
|64|Mega|17|148.02|6.9|28418|30376|286.24|4421.29|0|64|1/163/146|
|64|Packed|256|68.48|224.3|16097|20126|132.91|1902.11|0|64|1/12/4|
|128|Stock|0|24.58|0|—|—|46.89|8192.00|2|—|129/0/0|
|128|Mega|0|100.53|0|—|—|176.57|7453.93|0|128|1/286/270|
|128|Packed|74|75.33|58.9|32668|33330|146.09|2337.71|0|128|1/12/4|

Stock W32/64/128 `oom` counters were 18/163/138. W128 had only
Node sampled, 44.7 s of 46.89 CPU s. Mega W64 saw 198 timeouts and 41
other failures; W128 saw 256 timeouts (67 at navigation, 189 waiting
for the login URL). Packed W128 saw 182 timeouts, 97.0% CPU utilization,
55.1 ms event-loop p95, sampled CPU seconds 30.8 Node, 34.7 browser
including crashpad, 16.1 auxiliary, 63.9 renderer. CPU PSI some was
62.89 s of 75.33 s. Peak sampled Node/browser FD counts 279/223 vs
supervisor soft limit 65536. These point to CPU contention and deadlines;
they do not isolate IPC or prove the absence of socket contention.
`packages/millwright/src/asyncContext.js:94–103` sets the renderer target;
`patchLoader.js:1505` caps first-wave staggering at 500 ms, not a cap on W.

## Separate deadline diagnostic

[Run 52077433140](https://github.com/quality-sh/millwright/actions/runs/52077433140),
commit 2f7375d: packed W128, 90 s test / 20 s assertion instead of 30/5.
256/256 passed, 128 overlapping, 68.13 s wall, 225.5/min, p50/p95
28793/35888 ms, 116.40 CPU s (85.4%), 3039.87 MiB peak, zero kills,
2/12/4 sampled Node/Chrome/renderer maxima. Deadline-sensitive, not a
hard 128-slot limit. This single separate runner trial changed both deadlines
and does not establish a throughput gain over W64.

## Earlier evidence

- [xyflow default virtual](https://github.com/quality-sh/millwright/actions/runs/51957467877):
  290/290 at W32, 277/290 at W64, 108/290 at W128; successful p95
  12839/25409/26174 ms. No memory scans.
- `github-runner-optimizations.md:127–141`: light 128-context pilot
  4656–4710 MiB PSS; heavy 64-context guard aborted at 7046 MiB, not OOM.
- `phase3c-cdp-and-fleet-evaluation.md:85–89`: packed SPA-IO W64 on two
  CPUs 621/min and 1270 MiB median peak PSS; W128 on four CPUs 949.9/min
  and 1744 MiB. Different fixture; neither is cgroup memory.peak.

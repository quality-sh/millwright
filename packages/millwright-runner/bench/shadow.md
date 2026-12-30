# Shadow pressure traces

Run the two-VM Grafana workflow with `shadow=true` to observe adaptive
admission at configured limits 32, 64 and 128. The default is off.

```sh
gh workflow run zero-patch-two-vm-bench.yml --ref exp/shadow-telemetry -f shadow=true
```

The adaptive arm sets `MW_SHADOW=1`. The runner writes newline-delimited
JSON to `$MW_RESULT.shadow` beside `.aimd`, `.events` and `.stats`. Use
`at` in Unix milliseconds to join the files. For replay, use only records
available **before** each decision. Resource samples are stamped when the
reads finish. The scheduler gets no new inputs or commands.

| Record key | What to read |
| --- | --- |
| `phases` | Active attempts by current phase every 250 ms. `target` is the last observed scheduler limit. `since_change_ms` measures time since that limit changed. |
| `durations_ms` | One outcome per executed attempt, with numeric ID, slot and time in setup, built-in context and page creation, body and teardown. Setup excludes those two creation times. Tests that omit a fixture have no time for it. |
| `read_ms` | Elapsed time for asynchronous cgroup and loopback proxy reads. Only one batch can be in flight. `interval_ms` is the gap between batch starts. |
| `dropped` | End of trace, with total passed attempts and dropped records. Check for a missing footer or partial last line after a crash. |

`passes_s` counts passed attempts per second over the last five seconds,
rounded out to a sample boundary. `mean_active` integrates occupied attempt
time over the same interval. `marginal` divides the change in pass rate by
the change in mean occupancy across adjacent windows. It is null until both
windows have work and occupancy differs by at least half a slot. Queue drain,
retries, a changing test mix and delayed completions can all change this
estimate. It does not establish the effect of changing the worker target.

`counters` comes from `BENCH_CGROUP`. `quota_cores` is the local finite
`cpu.max` ratio. `stalls` gives CPU, memory and I/O PSI `some` and `full`
fractions from microsecond totals, plus interval counts for quota periods,
throttling and memory events. `throttled_usec` stays in microseconds. Missing
or reset counters have no delta.

`proxy` counts attempts to fetch upstream headers, including requests
still pending and their oldest age. `rates` reports starts, completions
and cancellations per second. Completions include transport failures.
`recent` groups responses by estimated request type using browser fetch
metadata, `/api/`, cache eligibility and HTML negotiation. It covers up to
4,096 completions in five seconds. Check `truncated` before comparing
percentiles. Transport errors have no response latency. Cache hits,
pass-through tunnels and body download time are outside these timings.
An unavailable proxy reports null. The trace does not contain request
paths, credentials, response bodies or test titles.

Keep the benchmark's validity check separate. The attempt rate is a
diagnostic even when the suite fails. Only use `tests_min` from the result
JSON for throughput. A failure, OOM kill or `peakOverlap` below the
configured limit means zero valid tests per minute.

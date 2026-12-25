#!/usr/bin/env python3
"""Controlled 4-arm (+ async ceiling) Bloodwright benchmark under 2-vCPU affinity (taskset -c 0,1)."""
import json
import os
import random
import statistics
import subprocess
import sys
import time
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parent
RESULTS_DIR = BENCH_DIR / "results"
RESULTS_DIR.mkdir(parents=True, exist_ok=True)


def tree_memory(root_pid: int):
    proc = {}
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            vals = (entry / "stat").read_text().rsplit(")", 1)[1].split()
            proc[int(entry.name)] = int(vals[1])
        except (OSError, IndexError, ValueError):
            pass
    descendants = {root_pid}
    while True:
        nxt = descendants | {pid for pid, ppid in proc.items() if ppid in descendants}
        if nxt == descendants:
            break
        descendants = nxt
    pss = 0
    rss = 0
    counted = 0
    for pid in descendants:
        try:
            lines = (Path("/proc") / str(pid) / "smaps_rollup").read_text().splitlines()
            fields = {line.split(":")[0]: line.split(":")[1].strip() for line in lines if ":" in line}
            pss += int(fields["Pss"].split()[0])
            rss += int(fields["Rss"].split()[0])
            counted += 1
        except (OSError, KeyError, ValueError):
            pass
    return pss / 1024.0, rss / 1024.0, len(descendants), counted


def run_case(arm: str, n: int, rep: int, workload: str, cpus: str):
    log_path = RESULTS_DIR / f"{workload}-{arm}-n{n}-r{rep}.log"
    cmd = ["node", str(BENCH_DIR / "launch.mjs"), arm, str(n)]
    if cpus:
        cmd = ["taskset", "-c", cpus, *cmd]
    env = {**os.environ, "WORKLOAD": workload}
    with log_path.open("w") as log_file:
        t0 = time.monotonic()
        proc = subprocess.Popen(cmd, cwd=str(BENCH_DIR), env=env, stdout=log_file, stderr=subprocess.STDOUT)
        peak_pss = 0.0
        peak_rss = 0.0
        peak_procs = 0
        samples = 0
        while proc.poll() is None:
            pss, rss, count, _ = tree_memory(proc.pid)
            peak_pss = max(peak_pss, pss)
            peak_rss = max(peak_rss, rss)
            peak_procs = max(peak_procs, count)
            samples += 1
            if time.monotonic() - t0 > 180:
                proc.terminate()
                break
            time.sleep(0.15)
        code = proc.wait()
    elapsed = time.monotonic() - t0
    cpm = round((48.0 / elapsed) * 60.0, 1) if elapsed > 0 and code == 0 else 0.0
    row = {
        "workload": workload,
        "cpus": cpus or "all",
        "arm": arm,
        "n": n,
        "rep": rep,
        "sec": round(elapsed, 2),
        "completions_per_min": cpm,
        "peak_pss_mib": round(peak_pss),
        "peak_rss_mib": round(peak_rss),
        "peak_processes": peak_procs,
        "samples": samples,
        "exit": code,
    }
    print(json.dumps(row), flush=True)
    with (RESULTS_DIR / f"results-{workload}.jsonl").open("a") as out:
        out.write(json.dumps(row) + "\n")
    if code != 0:
        print(log_path.read_text()[-2000:], flush=True)
    return row


def summarize(rows, workload):
    by_key = {}
    for r in rows:
        by_key.setdefault((r["workload"], r["cpus"], r["arm"], r["n"]), []).append(r)
    lines = [
        "| Workload | CPUs | Arm | Concurrency | Median Time (s) | Completions/min | Median Peak PSS (MiB) | Peak OS Procs | Pass |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|",
    ]
    for (workload_k, cpus, arm, n), group in sorted(by_key.items()):
        med_sec = statistics.median(x["sec"] for x in group)
        med_cpm = statistics.median(x["completions_per_min"] for x in group)
        med_pss = round(statistics.median(x["peak_pss_mib"] for x in group))
        max_procs = max(x["peak_processes"] for x in group)
        ok = sum(1 for x in group if x["exit"] == 0)
        lines.append(
            f"| {workload_k} | {cpus} | {arm} | {n} | {med_sec:.2f} | {med_cpm:.1f} | {med_pss} | {max_procs} | {ok}/{len(group)} |"
        )
    table = "\n".join(lines) + "\n"
    (RESULTS_DIR / f"summary-{workload}.md").write_text(table)
    print("\n" + table, flush=True)


def main():
    workload = os.environ.get("WORKLOAD", "light")
    cpus = os.environ.get("BENCH_CPUS", "0,1")
    reps = int(os.environ.get("BENCH_REPS", "2"))
    arms = os.environ.get(
        "BENCH_ARMS",
        "stock,stock-pooled,bloodwright-1root,bloodwright-2roots,async",
    ).split(",")
    concurrencies = [int(x) for x in os.environ.get("BENCH_NS", "4,8,16").split(",")]

    results_file = RESULTS_DIR / f"results-{workload}.jsonl"
    if results_file.exists():
        results_file.unlink()

    cases = [(arm, n, rep) for rep in range(1, reps + 1) for n in concurrencies for arm in arms]
    random.Random(42).shuffle(cases)
    rows = []
    for arm, n, rep in cases:
        rows.append(run_case(arm, n, rep, workload, cpus))
    summarize(rows, workload)


if __name__ == "__main__":
    main()

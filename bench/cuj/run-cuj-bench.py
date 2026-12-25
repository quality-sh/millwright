#!/usr/bin/env python3
"""Controlled 4-arm multi-page SaaS Analytics CUJ benchmark (24 multi-route E2E journeys)."""
import json
import os
import random
import statistics
import subprocess
import time
from pathlib import Path

CUJ_DIR = Path(__file__).resolve().parent
REPO_ROOT = CUJ_DIR.parent.parent
RESULTS_DIR = REPO_ROOT / "bench" / "results"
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
    for pid in descendants:
        try:
            lines = (Path("/proc") / str(pid) / "smaps_rollup").read_text().splitlines()
            fields = {line.split(":")[0]: line.split(":")[1].strip() for line in lines if ":" in line}
            pss += int(fields["Pss"].split()[0])
            rss += int(fields["Rss"].split()[0])
        except (OSError, KeyError, ValueError):
            pass
    return pss / 1024.0, rss / 1024.0, len(descendants)


def run_case(arm: str, n: int, rep: int, cpus: str, base_url: str, chrome_bin: str):
    log_path = RESULTS_DIR / f"cuj-{arm}-n{n}-r{rep}.log"
    pw_cli = str(REPO_ROOT / "node_modules/@playwright/test/cli.js")
    bw_bin = str(REPO_ROOT / "packages/bloodwright/bin/bloodwright.mjs")
    cfg = str(CUJ_DIR / "playwright.config.mjs")

    env = {
        **os.environ,
        "PARALLEL": str(n),
        "CUJ_BASE_URL": base_url,
    }
    if chrome_bin:
        env["CHROME_BIN"] = chrome_bin

    server_proc = None
    if arm == "stock":
        cmd = ["node", pw_cli, "test", "-c", cfg, f"--workers={n}"]
    elif arm == "stock-pooled":
        # Launch a loopback BrowserServer in a wrapper node one-liner so it stays inside the measured tree
        wrapper = (
            "const { chromium } = require('playwright-core');"
            "const { spawn } = require('node:child_process');"
            "(async () => {"
            "  const s = await chromium.launchServer({ host: '127.0.0.1', headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });"
            "  try {"
            "    const p = spawn(process.execPath, [process.argv[1], 'test', '-c', process.argv[2], '--workers=' + process.argv[3]], { stdio: 'inherit', env: { ...process.env, BROWSER_WS: s.wsEndpoint() } });"
            "    process.exitCode = await new Promise((res, rej) => { p.on('exit', c => res(c ?? 1)); p.on('error', rej); });"
            "  } finally { await s.close(); }"
            "})();"
        )
        cmd = ["node", "-e", wrapper, pw_cli, cfg, str(n)]
    elif arm == "bloodwright-1root":
        cmd = ["node", bw_bin, "--worker-isolation=virtual", "--browser-roots=1", "--adaptive", "test", "-c", cfg, f"--workers={n}"]
    elif arm == "bloodwright-2roots":
        cmd = ["node", bw_bin, "--worker-isolation=virtual", "--browser-roots=2", "--adaptive", "test", "-c", cfg, f"--workers={n}"]
    else:
        raise ValueError(arm)

    if cpus:
        cmd = ["taskset", "-c", cpus, *cmd]

    with log_path.open("w") as f:
        t0 = time.monotonic()
        proc = subprocess.Popen(cmd, cwd=str(REPO_ROOT), env=env, stdout=f, stderr=subprocess.STDOUT)
        peak_pss = 0.0
        peak_rss = 0.0
        peak_procs = 0
        while proc.poll() is None:
            pss, rss, cnt = tree_memory(proc.pid)
            peak_pss = max(peak_pss, pss)
            peak_rss = max(peak_rss, rss)
            peak_procs = max(peak_procs, cnt)
            if time.monotonic() - t0 > 180:
                proc.terminate()
                break
            time.sleep(0.15)
        code = proc.wait()
    elapsed = time.monotonic() - t0
    cpm = round((24.0 / elapsed) * 60.0, 1) if elapsed > 0 and code == 0 else 0.0
    row = {
        "workload": "cuj-24",
        "cpus": cpus or "all",
        "arm": arm,
        "n": n,
        "rep": rep,
        "sec": round(elapsed, 2),
        "completions_per_min": cpm,
        "peak_pss_mib": round(peak_pss),
        "peak_rss_mib": round(peak_rss),
        "peak_processes": peak_procs,
        "exit": code,
    }
    print(json.dumps(row), flush=True)
    with (RESULTS_DIR / "results-cuj.jsonl").open("a") as out:
        out.write(json.dumps(row) + "\n")
    if code != 0:
        print(log_path.read_text()[-2000:], flush=True)
    return row


def main():
    cpus = os.environ.get("BENCH_CPUS", "0,1")
    reps = int(os.environ.get("BENCH_REPS", "2"))
    arms = os.environ.get("BENCH_ARMS", "stock,stock-pooled,bloodwright-1root,bloodwright-2roots").split(",")
    ns = [int(x) for x in os.environ.get("BENCH_NS", "4,8,16").split(",")]

    chrome_bin = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            "import { resolveChromiumExecutable } from './packages/bloodwright/src/browserPool.mjs'; console.log(resolveChromiumExecutable() || '');",
        ],
        cwd=str(REPO_ROOT),
        text=True,
    ).strip()

    # Start local CUJ app server
    app = subprocess.Popen(
        ["node", str(CUJ_DIR / "app-server.mjs")],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        base_url = app.stdout.readline().strip()
        assert base_url.startswith("http://127.0.0.1:"), f"CUJ server failed to start: {base_url}"
        results_file = RESULTS_DIR / "results-cuj.jsonl"
        if results_file.exists():
            results_file.unlink()
        cases = [(arm, n, rep) for rep in range(1, reps + 1) for n in ns for arm in arms]
        random.Random(101).shuffle(cases)
        rows = [run_case(arm, n, rep, cpus, base_url, chrome_bin) for arm, n, rep in cases]

        by_key = {}
        for r in rows:
            by_key.setdefault((r["arm"], r["n"]), []).append(r)
        lines = [
            "| Workload | CPUs | Arm | Concurrency | Median Time (s) | Completions/min | Median Peak PSS (MiB) | Peak OS Procs | Pass |",
            "|---|---|---|---:|---:|---:|---:|---:|---:|",
        ]
        for (arm, n), group in sorted(by_key.items()):
            med_sec = statistics.median(x["sec"] for x in group)
            med_cpm = statistics.median(x["completions_per_min"] for x in group)
            med_pss = round(statistics.median(x["peak_pss_mib"] for x in group))
            max_procs = max(x["peak_processes"] for x in group)
            ok = sum(1 for x in group if x["exit"] == 0)
            lines.append(f"| cuj-24 | {cpus or 'all'} | {arm} | {n} | {med_sec:.2f} | {med_cpm:.1f} | {med_pss} | {max_procs} | {ok}/{len(group)} |")
        table = "\n".join(lines) + "\n"
        (RESULTS_DIR / "summary-cuj.md").write_text(table)
        print("\n" + table, flush=True)
    finally:
        app.terminate()
        app.wait(timeout=5)


if __name__ == "__main__":
    main()

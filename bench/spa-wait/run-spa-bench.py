#!/usr/bin/env python3
"""Wait-heavy realistic SPA + staging-latency 4-arm benchmark (48 E2E journeys, ~1MB SPA + ~1.1s API wait/test)."""
import json
import os
import random
import statistics
import subprocess
import time
import urllib.request
from pathlib import Path

SPA_DIR = Path(__file__).resolve().parent
REPO_ROOT = SPA_DIR.parent.parent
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


def get_asset_fetches(base_url: str) -> int:
    try:
        with urllib.request.urlopen(f"{base_url}/_stats", timeout=2) as resp:
            return int(json.loads(resp.read().decode())["assetFetches"])
    except Exception:
        return -1


def run_case(arm: str, n: int, rep: int, cpus: str, base_url: str, chrome_bin: str):
    log_path = RESULTS_DIR / f"spa-{arm}-n{n}-r{rep}.log"
    pw_cli = str(REPO_ROOT / "node_modules/@playwright/test/cli.js")
    bw_bin = str(REPO_ROOT / "packages/millwright/bin/millwright.mjs")
    cfg = str(SPA_DIR / "playwright.config.mjs")

    env = {
        **os.environ,
        "PARALLEL": str(n),
        "SPA_BASE_URL": base_url,
    }
    if chrome_bin:
        env["CHROME_BIN"] = chrome_bin

    if arm == "stock":
        cmd = ["node", pw_cli, "test", "-c", cfg, f"--workers={n}"]
    elif arm == "stock-pooled":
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
    elif arm in ("millwright-cached-1root", "smart-wait"):
        if arm == "smart-wait":
            env["MILLWRIGHT_SMART_WAIT"] = "1"
        cmd = [
            "node", bw_bin, "--worker-isolation=virtual", "--browser-roots=1",
            "--adaptive", "--asset-cache", "--warm-contexts",
            "test", "-c", cfg, f"--workers={n}",
        ]
    elif arm == "millwright-cached-2roots":
        cmd = [
            "node", bw_bin, "--worker-isolation=virtual", "--browser-roots=2",
            "--adaptive", "--asset-cache", "--warm-contexts",
            "test", "-c", cfg, f"--workers={n}",
        ]
    else:
        raise ValueError(arm)

    if cpus:
        cmd = ["taskset", "-c", cpus, *cmd]

    fetches_before = get_asset_fetches(base_url)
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
    fetches_after = get_asset_fetches(base_url)
    cpm = round((48.0 / elapsed) * 60.0, 1) if elapsed > 0 and code == 0 else 0.0
    row = {
        "workload": "spa-wait-48",
        "cpus": cpus or "all",
        "arm": arm,
        "n": n,
        "rep": rep,
        "sec": round(elapsed, 2),
        "completions_per_min": cpm,
        "peak_pss_mib": round(peak_pss),
        "peak_rss_mib": round(peak_rss),
        "peak_processes": peak_procs,
        "origin_asset_fetches": max(0, fetches_after - fetches_before),
        "exit": code,
    }
    print(json.dumps(row), flush=True)
    with (RESULTS_DIR / "results-spa.jsonl").open("a") as out:
        out.write(json.dumps(row) + "\n")
    if code != 0:
        print(log_path.read_text()[-2000:], flush=True)
    return row


def main():
    cpus = os.environ.get("BENCH_CPUS", "0,1")
    reps = int(os.environ.get("BENCH_REPS", "2"))

    chrome_bin = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            "import { resolveChromiumExecutable } from './packages/millwright/src/browserPool.mjs'; console.log(resolveChromiumExecutable() || '');",
        ],
        cwd=str(REPO_ROOT),
        text=True,
    ).strip()

    app = subprocess.Popen(
        ["node", str(SPA_DIR / "spa-server.mjs")],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        base_url = app.stdout.readline().strip()
        assert base_url.startswith("http://127.0.0.1:"), f"SPA server failed to start: {base_url}"

        results_file = RESULTS_DIR / "results-spa.jsonl"
        if results_file.exists():
            results_file.unlink()

        matrix = [
            ("stock", 4),
            ("stock", 8),
            ("stock", 16),
            ("stock-pooled", 8),
            ("stock-pooled", 16),
            ("millwright-cached-1root", 8),
            ("millwright-cached-1root", 16),
            ("millwright-cached-1root", 24),
            ("millwright-cached-2roots", 16),
            ("millwright-cached-2roots", 24),
        ]
        if os.environ.get("BENCH_SMART_WAIT") == "1":
            matrix = [("millwright-cached-1root", 8), ("smart-wait", 8)]
        cases = [(arm, n, rep) for rep in range(1, reps + 1) for (arm, n) in matrix]
        random.Random(77).shuffle(cases)
        rows = [run_case(arm, n, rep, cpus, base_url, chrome_bin) for arm, n, rep in cases]

        by_key = {}
        for r in rows:
            by_key.setdefault((r["arm"], r["n"]), []).append(r)
        lines = [
            "| Workload | CPUs | Arm | Concurrency | Median Time (s) | Completions/min | Median Peak PSS (MiB) | Peak OS Procs | Origin Asset Fetches | Pass |",
            "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
        ]
        for (arm, n), group in sorted(by_key.items()):
            med_sec = statistics.median(x["sec"] for x in group)
            med_cpm = statistics.median(x["completions_per_min"] for x in group)
            med_pss = round(statistics.median(x["peak_pss_mib"] for x in group))
            max_procs = max(x["peak_processes"] for x in group)
            med_fetches = round(statistics.median(x["origin_asset_fetches"] for x in group))
            ok = sum(1 for x in group if x["exit"] == 0)
            lines.append(
                f"| spa-wait-48 | {cpus or 'all'} | {arm} | {n} | {med_sec:.2f} | {med_cpm:.1f} | {med_pss} | {max_procs} | {med_fetches} | {ok}/{len(group)} |"
            )
        table = "\n".join(lines) + "\n"
        (RESULTS_DIR / "summary-spa.md").write_text(table)
        print("\n" + table, flush=True)
    finally:
        app.terminate()
        app.wait(timeout=5)


if __name__ == "__main__":
    main()

"""Run with directories from `gh run download RUN -D DIR` as arguments."""
import csv
import json
from pathlib import Path
import sys


def measurements(root):
    for report in sorted(root.rglob("results.json")):
        for row in json.loads(report.read_text())["rows"]:
            arm, w = row["arm"], row["workers"]
            if arm not in ("packed-v8cc-pc", "packed-v8cc-h2"):
                continue
            log = report.with_name(f"run-{arm}-w{w}.log").read_text()
            [stats] = [json.loads(s.removeprefix("[upstream] ")) for s in log.splitlines()
                       if s.startswith("[upstream] ")]
            total = stats["h1"] + stats["h2"]
            yield [
                report.parent.name, arm, w, row["uniquePassed"], row["expectedTests"],
                row["wallSec"], row["testsPerMin"], row["p95Ms"], row["cpuSec"],
                round(row["peakBytes"] / 2**20, 1), stats["h1"], stats["h2"],
                stats["sockets"], stats["tls"], round(100 * stats["reused"] / total, 2),
                round(stats["p50"], 2), round(stats["p95"], 2),
                json.dumps(stats["errors"]), json.dumps(stats["statuses"]),
            ]


out = csv.writer(sys.stdout, lineterminator="\n")
out.writerow("artifact arm W pass expected wall_s strict_tpm p95_ms cpu_s peak_MiB "
             "h1 h2 sockets tls reuse_pct ttfb50_ms ttfb95_ms errors statuses".split())
for arg in sys.argv[1:]:
    out.writerows(measurements(Path(arg)))

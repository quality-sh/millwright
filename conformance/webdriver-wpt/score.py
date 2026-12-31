import json
from hashlib import sha256
import sys
from collections import Counter
from pathlib import Path


def outcome(phases):
    if "setup" not in phases or "teardown" not in phases:
        raise ValueError(f"Incomplete case: {phases}")
    if "failed" in (phases["setup"], phases["teardown"]):
        return "error"
    if "skipped" in phases.values():
        return "skip"
    return {"passed": "pass", "failed": "fail"}[phases["call"]]


def compare(oracle, candidate):
    if not oracle or oracle.keys() != candidate.keys():
        raise ValueError("Missing or different test IDs")
    return sorted(k for k in oracle if oracle[k] == "pass" and candidate[k] != "pass")


def regressions(candidate, previous_gaps):
    return sorted(k for k in candidate.keys() - set(previous_gaps) if candidate[k] != "pass")


def load(root, arm, count):
    results = {}
    for i in range(count):
        shard = json.loads((root / f"{arm}-{i}" / "cases.json").read_text())
        if not shard or results.keys() & shard.keys():
            raise ValueError(f"Empty or overlapping shard: {arm}-{i}")
        results.update(shard)
    if len(results) != 3954:
        raise ValueError(f"Unexpected pinned WPT inventory: {len(results)}")
    return results


def totals(results, keys):
    counts = Counter(results[k] for k in keys)
    return "/".join(str(counts[k]) for k in ("pass", "fail", "error", "skip"))


if __name__ == "__main__":
    root, count = Path(sys.argv[1]), int(sys.argv[2])
    oracle, candidate = [load(root, arm, count) for arm in ("chrome", "pool")]
    gaps = set(compare(oracle, candidate))
    baseline = json.loads(Path(__file__).with_name("baseline.json").read_text())
    if sha256("\n".join(sorted(candidate)).encode()).hexdigest() != baseline["inventory"]:
        raise ValueError("Unexpected pinned WPT inventory")
    lost = regressions(candidate, baseline["gaps"])
    (root / "gaps.txt").write_text("\n".join(sorted(gaps)))
    print("|Classic (pass/fail/error/skip)|ChromeDriver|Pool|Oracle passes lost|")
    print("|---|---:|---:|---:|")
    for module in sorted({k.split("/")[1] for k in oracle}) + ["Total"]:
        keys = {k for k in oracle if module == "Total" or k.split("/")[1] == module}
        print(f"|{module}|{totals(oracle, keys)}|{totals(candidate, keys)}|{len(keys & gaps)}|")
    for case in sorted(gaps | set(lost)):
        print(f"- {case}: {candidate[case]}")
    sys.exit(bool(gaps or lost))

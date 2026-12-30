from collections import Counter
import json
from math import ceil


def expected_catalog(root, arm, catalog):
    if arm in ('stock', 'isolated', 'packed'):
        return json.loads((root / 'catalog.json').read_text())
    return catalog


def peak(intervals):
    active = maximum = 0
    for _, delta in sorted((t, d) for a, b in intervals if a is not None and b is not None and b > a
                           for t, d in ((a, 1), (b, -1))):
        active += delta
        maximum = max(active, maximum)
    return maximum


def score(rows, expected, width, seconds, exit_code, oom, verdict):
    durations = sorted(r['duration'] for r in rows if r.get('duration') is not None)
    attempts = peak((r['start'], r['start'] + r['duration']) for r in rows
                    if r.get('start') is not None and r.get('duration') is not None)
    bodies = peak((r.get('bodyStart'), r.get('bodyEnd')) for r in rows)
    complete = all(r.get('bodyStart') is not None and r.get('bodyEnd') is not None
                   and r['bodyEnd'] > r['bodyStart'] and r.get('start') is not None for r in rows)
    passed = sum(r.get('status') == 'passed' for r in rows)
    skipped = sum(r.get('status') == 'skipped' for r in rows)
    retries = sum(r.get('retry', 0) != 0 for r in rows)
    valid = (complete and not exit_code and not oom and verdict == 'passed' and not retries
             and passed == len(rows) == len(expected) == len(durations) >= width
             and len({r['attemptKey'] for r in rows}) == passed
             and Counter(expected) == Counter(r.get('title') for r in rows)
             and attempts == bodies == width)
    return dict(passed=passed, total=len(expected), peakOverlap=attempts, body_peak=bodies,
                elapsed_s=seconds, exit=exit_code, retries=retries, skipped=skipped,
                p50_ms=durations[ceil(.5 * len(durations))-1] if durations else None,
                p95_ms=durations[ceil(.95 * len(durations))-1] if durations else None,
                valid=valid, tests_min=60 * passed / seconds if valid else 0)

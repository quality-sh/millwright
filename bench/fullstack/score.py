from collections import Counter
import json
from math import ceil
from pathlib import Path
import sys

from relay import healthy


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


def schedule():
    drivers = ('chromedriver', 'rust')
    for width in (16, 32, 64):
        yield width, ('stock', 'isolated', 'packed', *drivers)
    yield 128, drivers


def matrix(root):
    valid = True
    print('| W | Arm | Passed | Peak / body | Memory peak (bytes) | OOM kills | Valid tests/min |')
    print('|---:|---|---:|---:|---:|---:|---:|')
    for width, arms in schedule():
        for arm in arms:
            path = root / f'{width}-{arm}.json'
            if not path.exists():
                print(f'| {width} | {arm} | Missing | — | — | — | 0 |')
                valid = False
                continue
            r = json.loads(path.read_text())
            passed = (r['valid'] is True and healthy(r.get('relay')) and r['arm'] == arm and r['W'] == width
                      and r['body_peak'] == r['peakOverlap'] == width and not r['oom_kill']
                      and r['passed'] == r['total'] and r['tests_min'] > 0)
            valid &= passed
            print(f"| {width} | {arm} | {r['passed']}/{r['total']} | {r['peakOverlap']}/{r['body_peak']} "
                  f"| {r['memory_peak']} | {r['oom_kill']} | {r['tests_min'] if passed else 0:.2f} |")
    if not valid:
        print('\nIncomplete or failed matrix: 0 valid tests/min.')
    return valid


if __name__ == '__main__':
    if sys.argv[1:] == ['--schedule']:
        for width, arms in schedule():
            print(width, *arms)
        sys.exit(0)
    sys.exit(not matrix(Path(sys.argv[1])))

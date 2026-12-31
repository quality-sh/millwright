from collections import Counter
import json
from math import ceil, isfinite
from pathlib import Path
import sys

from relay import healthy


WEB = ('stock', 'isolated', 'packed')
LIMITS = {'memory.max': '8589934592', 'memory.swap.max': '0', 'cpu.max': '400000 100000'}
CHROME = '151.0.7922.34'


def expected_catalog(arm, width):
    name, count = ('grafana', 87) if arm in WEB else ('opencart', 8)
    cases = json.loads(Path(__file__).with_name(f'{name}-catalog.json').read_text())
    if len(set(cases)) != count or len(cases) != count or (arm not in WEB and width % count):
        raise ValueError('Invalid full-stack catalog')
    return cases if arm in WEB else cases * (width // count)


def events(path):
    records = []
    try:
        with path.open() as stream:
            for line in stream:
                event = json.loads(line)
                records.append(event if isinstance(event, dict) else {'corrupt': True})
    except (OSError, ValueError):
        records.append({'corrupt': True})
    return records


def peak(intervals):
    active = maximum = 0
    for _, delta in sorted((t, d) for a, b in intervals if a is not None and b is not None and b > a
                           for t, d in ((a, 1), (b, -1))):
        active += delta
        maximum = max(active, maximum)
    return maximum


def finish(row):
    return row['end'] if 'end' in row else row['start'] + row['duration']


def score(rows, expected, width, seconds, exit_code, oom, verdict):
    durations = sorted(r['duration'] for r in rows if r.get('duration') is not None)
    attempts = peak((r['start'], finish(r)) for r in rows
                    if r.get('start') is not None and r.get('duration') is not None)
    bodies = peak((r.get('bodyStart'), r.get('bodyEnd')) for r in rows)
    complete = all(r.get('bodyStart') is not None and r.get('bodyEnd') is not None
                   and r.get('start') is not None and r.get('duration', 0) > 0
                   and r['start'] <= r['bodyStart'] < r['bodyEnd'] <= finish(r) for r in rows)
    passed = sum(r.get('status') == 'passed' for r in rows)
    skipped = sum(r.get('status') == 'skipped' for r in rows)
    retries = sum(r.get('retry', 0) != 0 for r in rows)
    valid = (complete and isfinite(seconds) and seconds > 0 and exit_code == oom == 0
             and verdict == 'passed' and not retries
             and passed == len(rows) == len(expected) == len(durations) >= width
             and len({r['attemptKey'] for r in rows}) == passed
             and Counter(expected) == Counter(r.get('title') for r in rows)
             and attempts == bodies == width)
    return dict(passed=passed, total=len(expected), peakOverlap=attempts, body_peak=bodies,
                elapsed_s=seconds, exit=exit_code, retries=retries, skipped=skipped,
                p50_ms=durations[ceil(.5 * len(durations))-1] if durations else None,
                p95_ms=durations[ceil(.95 * len(durations))-1] if durations else None,
                valid=valid, tests_min=60 * passed / seconds if valid else 0)


def matches_inventory(records, arm, width, expected, rows):
    catalogs = [e for e in records if 'catalog' in e]
    if len(catalogs) != 1 or sorted(catalogs[0]['catalog']) != sorted(expected):
        return False
    if arm in WEB:
        slots = {i: [] for i in range(width)}
        for row in rows.values():
            if row.get('slot') not in slots or 'begin' not in row or 'end' not in row:
                return False
            slots[row['slot']].append((row.get('bodyStart'), row.get('bodyEnd')))
        return catalogs[0].get('workers') == width and all(peak(bodies) == 1 for bodies in slots.values())
    browsers = Counter((e.get('slot'), e['browser']) for e in records if 'browser' in e)
    return (catalogs[0]['catalog'] == expected
            and browsers == Counter((str(i), CHROME) for i in range(width))
            and all(rows.get(str(i), {}).get('title') == title for i, title in enumerate(expected)))


def score_events(records, arm, width, elapsed, code, oom):
    expected = expected_catalog(arm, width)
    rows = {}
    invalid = False
    for event in records:
        if event.get('fatal') or event.get('corrupt') or event.get('retry', 0) != 0:
            invalid = True
        if 'attemptKey' in event:
            row = rows.setdefault(event['attemptKey'], {})
            if (any(k in event and k in row for k in ('status', 'begin'))
                    or ('slot' in event and event['slot'] != row.get('slot', event['slot']))):
                invalid = True
            row.update(event)
    verdicts = [r['verdict'] for r in records if 'verdict' in r]
    if invalid or len(verdicts) != 1 or 'verdict' not in records[-1] or not matches_inventory(
            records, arm, width, expected, rows):
        verdict = 'invalid'
    else:
        verdict = verdicts[0]
    return score(list(rows.values()), expected, width, elapsed, code, oom, verdict) | dict(verdict=verdict)


def verified(path, result, arm, width):
    if not (result['valid'] is True and healthy(result.get('relay')) and result['arm'] == arm
            and result['W'] == width and result['limits'] == LIMITS and result['memory_peak'] > 0
            and result['cpu_s'] > 0 and result['rss_peak_bytes']['chromium'] > 0
            and (arm not in WEB or result['rss_peak_bytes']['node'] > 0)):
        return False
    replay = score_events(events(path.with_suffix('.json.events')), arm, width,
                          result['elapsed_s'], result['exit'], result['oom_kill'] or result['oom'])
    return replay['valid'] and all(result[k] == v for k, v in replay.items())


def schedule():
    drivers = ('chromedriver', 'rust')
    for width in (16, 32, 64):
        yield width, ('stock', 'isolated', 'packed', *drivers)
    yield 128, drivers


def matrix(root):
    valid = True
    results = []
    print('| W | Arm | Passed | Peak / body | Memory peak (bytes) | OOM kills | Valid tests/min |')
    print('|---:|---|---:|---:|---:|---:|---:|')
    for width, arms in schedule():
        for arm in arms:
            path = root / f'{width}-{arm}.json'
            try:
                r = json.loads(path.read_text())
                passed = verified(path, r, arm, width)
                row = (f"| {width} | {arm} | {r['passed']}/{r['total']} | {r['peakOverlap']}/{r['body_peak']} "
                       f"| {r['memory_peak']} | {r['oom_kill']} |")
                results.append((row, r['tests_min'] if passed else 0))
            except (OSError, ValueError, TypeError, KeyError, AttributeError):
                reason = 'Invalid' if path.exists() else 'Missing'
                results.append((f'| {width} | {arm} | {reason} | — | — | — |', 0))
                valid = False
                continue
            valid &= passed
    for row, rate in results:
        print(f'{row} {rate if valid else 0:.2f} |')
    if not valid:
        print('\nIncomplete or failed matrix: 0 valid tests/min.')
    return valid


if __name__ == '__main__':
    if sys.argv[1:] == ['--schedule']:
        for width, arms in schedule():
            print(width, *arms)
        sys.exit(0)
    sys.exit(not matrix(Path(sys.argv[1])))

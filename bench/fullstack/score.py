from collections import Counter
import json
from math import ceil, isfinite
from pathlib import Path
import sys

from relay import healthy
from fresh import schedule, verify


WEB = ('stock', 'isolated', 'packed')
LIMITS = {'memory.max': '8589934592', 'memory.swap.max': '0', 'cpu.max': '400000 100000'}
CHROME = '151.0.7922.34'
GRAFANA = 'd1729c53a7f44e2e58947eb44eb896c2fb1c30b3'
SELENIUM = '5d6a42f373ed5860ff89811d0e0a039ae3aacd24'


def expected_catalog(arm, width):
    name, count = ('grafana', 87) if arm in WEB else ('opencart', 8)
    cases = json.loads(Path(__file__).with_name(f'{name}-catalog.json').read_text())
    if len(set(cases)) != count or len(cases) != count or (arm not in WEB and width % count):
        raise ValueError('Invalid full-stack catalog')
    return cases if arm in WEB else cases * (width // count)


def invalid_number(value):
    raise ValueError(value)


def number(value):
    return type(value) in (int, float) and 0 <= value <= 2**53 - 1 and isfinite(value)


def events(path):
    records = []
    try:
        with path.open() as stream:
            for line in stream:
                event = json.loads(line, parse_constant=invalid_number)
                records.append(event if isinstance(event, dict) else {'corrupt': True})
    except (OSError, ValueError, RecursionError):
        records.append({'corrupt': True})
    return records


def peak(intervals):
    active = maximum = 0
    for _, delta in sorted((t, d) for a, b in intervals if a is not None and b is not None and b > a
                           for t, d in ((a, 1), (b, -1))):
        active += delta
        maximum = max(active, maximum)
    return maximum


def score(rows, expected, width, seconds, exit_code, oom, verdict):
    durations = sorted(r['duration'] for r in rows if number(r.get('duration')))
    attempts = peak((r.get('start'), r.get('end')) for r in rows)
    bodies = peak((r.get('bodyStart'), r.get('bodyEnd')) for r in rows)
    complete = all(all(number(r.get(k)) for k in ('start', 'bodyStart', 'bodyEnd', 'end', 'duration'))
                   and r['duration'] > 0 and r['start'] <= r['bodyStart'] < r['bodyEnd'] <= r['end']
                   and type(r.get('retry')) is int for r in rows)
    passed = sum(r.get('status') == 'passed' for r in rows)
    skipped = sum(r.get('status') == 'skipped' for r in rows)
    retries = sum(r.get('retry', 0) != 0 for r in rows)
    valid = (complete and number(seconds) and seconds > 0
             and type(exit_code) is type(oom) is int and exit_code == oom == 0
             and verdict == 'passed' and not retries
             and passed == len(rows) == len(expected) == len(durations) >= width
             and len({r['attemptKey'] for r in rows}) == passed
             and Counter(expected) == Counter(r.get('title') for r in rows)
             and attempts == bodies == width
             and max(r['end'] for r in rows) - min(r['start'] for r in rows) <= seconds * 1000)
    return dict(passed=passed, total=len(expected), peakOverlap=attempts, body_peak=bodies,
                elapsed_s=seconds, exit=exit_code, retries=retries, skipped=skipped,
                p50_ms=durations[ceil(.5 * len(durations))-1] if durations else None,
                p95_ms=durations[ceil(.95 * len(durations))-1] if durations else None,
                valid=valid, tests_min=60 * passed / seconds if valid else 0)


def matches_inventory(records, arm, width, expected, rows):
    catalogs = [e for e in records if 'catalog' in e]
    if len(catalogs) != 1 or records[0] is not catalogs[0] or sorted(catalogs[0]['catalog']) != sorted(expected):
        return False
    if arm in WEB:
        slots = {i: [] for i in range(width)}
        for row in rows.values():
            if row.get('slot') not in slots or not number(row.get('begin')):
                return False
            slots[row['slot']].append((row.get('start'), row.get('end')))
        return catalogs[0].get('workers') == width and all(peak(times) == 1 for times in slots.values())
    driver = CHROME if arm == 'chromedriver' else 'millwright-webdriver'
    browsers = Counter((e['slot'], e['browser'], e['driver']) for e in records if 'browser' in e)
    return (catalogs[0]['catalog'] == expected
            and browsers == Counter((str(i), CHROME, driver) for i in range(width))
            and all(rows.get(str(i), {}).get('title') == title for i, title in enumerate(expected)))


def event_shape(event, web):
    if not isinstance(event, dict) or event.get('fatal', False) is not False or 'corrupt' in event:
        return False
    if 'catalog' in event:
        return (set(event) == ({'catalog', 'workers'} if web else {'catalog'})
                and isinstance(event['catalog'], list) and all(isinstance(t, str) for t in event['catalog'])
                and (not web or type(event['workers']) is int))
    if 'verdict' in event:
        return set(event) == {'verdict'} and isinstance(event['verdict'], str)
    if 'browser' in event:
        return (not web and set(event) == {'browser', 'driver', 'slot', 'fatal'}
                and all(isinstance(event[k], str) for k in ('browser', 'driver', 'slot')))
    if not isinstance(event.get('attemptKey'), str) or not event['attemptKey']:
        return False
    if web and type(event.get('slot')) is not int:
        return False
    if 'status' in event:
        return (isinstance(event.get('title'), str) and type(event.get('retry')) is int
                and 'begin' not in event and all(number(event[k]) for k in
                ('start', 'end', 'bodyStart', 'bodyEnd', 'duration') if k in event))
    fields = set(event) - {'attemptKey', 'slot'}
    return web and ((fields == {'begin', 'retry'} and number(event['begin']) and type(event['retry']) is int)
                    or (fields == {'bodyStart'} and number(event['bodyStart']))
                    or (fields == {'bodyEnd'} and number(event['bodyEnd'])))


def score_events(records, arm, width, elapsed, code, oom):
    expected = expected_catalog(arm, width)
    rows = {}
    invalid = False
    for event in records:
        if not event_shape(event, arm in WEB):
            invalid = True
            continue
        if event.get('retry', 0) != 0:
            invalid = True
        if 'attemptKey' in event:
            row = rows.setdefault(event['attemptKey'], {})
            if ('status' in row or ('begin' in event and row)
                    or (arm in WEB and not row and 'begin' not in event)
                    or ('status' not in event and any(k in event and k in row for k in ('bodyStart', 'bodyEnd')))
                    or ('slot' in event and event['slot'] != row.get('slot', event['slot']))):
                invalid = True
                continue
            row.update(event)
    verdicts = [r['verdict'] for r in records if isinstance(r, dict) and 'verdict' in r]
    if invalid or len(verdicts) != 1 or 'verdict' not in records[-1] or not matches_inventory(
            records, arm, width, expected, rows):
        verdict = 'invalid'
    else:
        verdict = verdicts[0]
    return score(list(rows.values()), expected, width, elapsed, code, oom, verdict) | dict(verdict=verdict)


def verified(path, result, arm, width):
    rss = result['rss_peak_bytes']
    counts = [result['memory_peak'], rss['chromium']]
    if arm in WEB:
        counts.append(rss['node'])
    if not (result['valid'] is True and healthy(result.get('relay')) and result['arm'] == arm
            and type(result['W']) is int and result['W'] == width and result['limits'] == LIMITS
            and all(type(n) is int and n > 0 for n in counts)
            and all(type(result[k]) is int and result[k] == 0 for k in ('oom', 'oom_kill', 'exit'))
            and number(result['cpu_s']) and result['cpu_s'] > 0):
        return False
    replay = score_events(events(path.with_suffix('.json.events')), arm, width,
                          result['elapsed_s'], result['exit'], result['oom_kill'] or result['oom'])
    return replay['valid'] and all(type(result[k]) is type(v) and result[k] == v for k, v in replay.items())


def matrix(root):
    try:
        sites = verify(root)
    except (OSError, ValueError, TypeError):
        sites = {}
        print('Missing, mismatched or reused application state.\n')
    expected = [f'{width} {arm} {phase} {GRAFANA if arm in WEB else SELENIUM} clean'
                for width, arms in schedule() for arm in arms for phase in ('before', 'after')]
    try:
        intact = (root / 'integrity').read_text().splitlines() == expected
    except (OSError, ValueError):
        intact = False
    if not intact:
        print('Missing or incorrect upstream source checks.\n')
    valid = bool(sites) and intact
    results = []
    print('| W | Arm | Passed | Peak / body | Memory peak (bytes) | OOM kills | Valid tests/min |')
    print('|---:|---|---:|---:|---:|---:|---:|')
    for width, arms in schedule():
        for arm in arms:
            path = root / f'{width}-{arm}.json'
            try:
                r = json.loads(path.read_text(), parse_constant=invalid_number)
                passed = verified(path, r, arm, width) and r.get('site') == sites.get(path.stem)
                row = (f"| {width} | {arm} | {r['passed']}/{r['total']} | {r['peakOverlap']}/{r['body_peak']} "
                       f"| {r['memory_peak']} | {r['oom_kill']} |")
                results.append((row, r['tests_min'] if passed else 0))
            except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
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

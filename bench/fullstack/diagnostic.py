from bisect import bisect_right
from collections import Counter
import json
from pathlib import Path
import re
import sys
from uuid import UUID

from relay import healthy
from score import GRAFANA, LIMITS, events, invalid_number, number, peak


CATALOG = json.loads(Path(__file__).with_name('grafana-catalog.json').read_text())
BUCKET = r'(api|static|other|rotation|to_login|to_rotation)'


def correlate(rows, lines):
    starts = [row['start'] for row in rows]
    outside = Counter()
    for row in rows:
        row['http'] = Counter()
    for line in lines:
        match = re.fullmatch(r'(\d+\.\d{3}) (\d+\.\d{3}) ([1-5]\d\d) ' + BUCKET, line.strip())
        if not match:
            raise ValueError('Invalid HTTP diagnostic record')
        end, duration, status, group = match.groups()
        start = int(end.replace('.', '')) - int(duration.replace('.', ''))
        index = bisect_right(starts, start) - 1
        counts = outside
        if index >= 0 and number(rows[index].get('end')) and start < rows[index]['end']:
            counts = rows[index]['http']
        counts[f'{group}:{status}'] += 1
    return outside


def attempts(records):
    return sorted((dict(e) for e in records if 'status' in e), key=lambda e: e['start'])


def clean(records, rows):
    return (len(set(CATALOG)) == len(CATALOG) == len(rows) == 87 and len(records) == len(rows) + 2
            and set(records[0]) == {'catalog', 'workers'} and isinstance(records[0]['catalog'], list)
            and type(records[0].get('workers')) is int and records[0]['workers'] == 1
            and sorted(records[0].get('catalog', [])) == CATALOG and sorted(r['title'] for r in rows) == CATALOG
            and records[-1] == {'verdict': 'passed'}
            and all(set(r) == {'title', 'start', 'end', 'duration', 'retry', 'status'} for r in records[1:-1])
            and all(r['status'] == 'passed' and type(r['retry']) is int and r['retry'] == 0
                    and number(r['duration']) and r['duration'] > 0
                    and number(r['start']) and number(r.get('end')) and r['start'] < r['end'] for r in rows))


def summarize(records, lines, exit_code, oom):
    rows = attempts(records)
    try:
        outside = correlate(rows, lines)
    except (OSError, ValueError):
        return dict(complete=False, passed=sum(r['status'] == 'passed' for r in rows),
                    total=len(CATALOG), cases=rows, evidence_error=True)
    passed = sum(row['status'] == 'passed' for row in rows)
    overlap = peak((r['start'], r.get('end')) for r in rows)
    complete = (not exit_code and not oom and overlap == 1 and clean(records, rows)
                and all(r['http'] for r in rows)
                and not any(':5' in key for counts in [outside, *(r['http'] for r in rows)] for key in counts))
    return dict(complete=complete, passed=passed, total=len(CATALOG), peakOverlap=overlap,
                cases=rows, outside=outside)


def accounted(data):
    counts = [row['http'] for row in data['cases']]
    if not all(counts):
        return False
    counts.append(data['outside'])
    if not all(isinstance(c, dict) and all(re.fullmatch(BUCKET + r':[1-4]\d\d', key)
               and type(n) is int and n > 0 for key, n in c.items()) for c in counts):
        return False
    return sum(sum(c.values()) for c in counts) == data['relay']['requests']


def verified(data, records):
    if data.get('complete') is not True:
        return False
    rows = attempts(records)
    counters = ('passed', 'total', 'peakOverlap', 'memory_peak', 'oom_kill', 'oom', 'exit')
    return (healthy(data.get('relay')) and data['limits'] == LIMITS
            and data.get('relay_drained') is True
            and all(type(data['rss_peak_bytes'].get(k)) is int and data['rss_peak_bytes'][k] > 0
                    for k in ('chromium', 'node'))
            and all(type(data[k]) is int for k in counters)
            and data['passed'] == data['total'] == len(CATALOG) and data['memory_peak'] > 0
            and data['oom_kill'] == data['oom'] == data['exit'] == 0 and clean(records, rows)
            and data['peakOverlap'] == peak((r['start'], r['end']) for r in rows) == 1
            and len(data['cases']) == len(rows)
            and all(set(case) == set(row) | {'http'}
                    and all(type(case[k]) is type(v) and case[k] == v for k, v in row.items())
                    for case, row in zip(data['cases'], rows))
            and accounted(data))


def status_lines(relay_dir):
    with (Path(relay_dir) / 'status.log').open() as lines:
        for line in lines:
            if not line.endswith('\n'):
                raise ValueError('Truncated HTTP diagnostic record')
            yield line


def measure_stock(events, relay_dir, exit_code, memory_peak, kills, oom):
    try:
        result = summarize(events, status_lines(relay_dir), exit_code, kills or oom)
    except (OSError, ValueError, TypeError, KeyError):
        result = dict(complete=False, passed=0, total=len(CATALOG), cases=[], evidence_error=True)
    return dict(result, memory_peak=memory_peak, oom_kill=kills, oom=oom, exit=exit_code)


def invalid_reason(root, data):
    try:
        if UUID((root/'boot').read_text().strip()) == UUID((root/'runner-boot').read_text().strip()):
            return 'application and runner share a boot ID'
        if (root/'integrity').read_text().splitlines() != [
                f'1 stock {phase} {GRAFANA} clean' for phase in ('before', 'after')]:
            return 'incorrect source integrity checks'
    except (OSError, ValueError):
        return 'missing or malformed VM or source evidence'
    if data.get('relay_drained') is not True or not healthy(data.get('relay')):
        return 'relay shutdown, transport or HTTP failure'
    if not verified(data, events(root / '1-stock.json.events')):
        return 'failed attempts or inconsistent case or resource evidence'
    return None


if __name__ == '__main__':
    root = Path(sys.argv[1])
    print('Stock Grafana correctness diagnostic only (one worker)')
    try:
        data = json.loads((root / '1-stock.json').read_text(), parse_constant=invalid_number)
        print(f"Passed: {data['passed']}/{data['total']}; memory.peak: {data['memory_peak']} bytes; "
              f"oom_kill: {data['oom_kill']}; exit: {data['exit']}")
        reason = invalid_reason(root, data)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        reason = 'missing or malformed measurements'
    if reason:
        print(f'Invalid stock diagnostic: {reason}.')
        sys.exit(1)

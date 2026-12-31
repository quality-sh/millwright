from bisect import bisect_right
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

from score import peak


def validate_catalog(catalog):
    digest = sha256('\n'.join(sorted(catalog)).encode()).hexdigest()
    if len(set(catalog)) != 87 or digest != '4de94fd53e5f9a78438e06af978aec08052649f345e0dc7416c2f0db8a81d3f1':
        raise ValueError('Unexpected Grafana catalog')


def correlate(rows, lines):
    starts = [row['start'] for row in rows]
    for row in rows:
        row['http'] = Counter()
    for line in lines:
        match = re.fullmatch(r'(\d+\.\d{3}) (\d+\.\d{3}) (\d{3}) (api|static|other)', line.strip())
        if not match:
            raise ValueError('Invalid HTTP diagnostic record')
        end, duration, status, group = match.groups()
        start = int(end.replace('.', '')) - int(duration.replace('.', ''))
        index = bisect_right(starts, start) - 1
        if index >= 0 and start < starts[index] + rows[index]['duration']:
            rows[index]['http'][f'{group}:{status}'] += 1


def summarize(catalog, events, lines, exit_code, oom):
    rows = sorted((e for e in events if 'status' in e), key=lambda e: e['start'])
    correlate(rows, lines)
    passed = sum(row['status'] == 'passed' for row in rows)
    overlap = peak((r['start'], r['start'] + r['duration']) for r in rows)
    complete = (not exit_code and not oom and len(set(catalog)) == len(catalog) == 87
                and overlap == 1 and len(events) == len(catalog) + 2
                and events[0] == {'catalog': catalog, 'workers': 1}
                and events[-1] == {'verdict': 'passed'} and not any(e.get('fatal') for e in events)
                and passed == len(rows) == 87 and Counter(catalog) == Counter(r['title'] for r in rows)
                and all(r['retry'] == 0 and r['duration'] > 0 for r in rows)
                and any(r['http'] for r in rows))
    return dict(complete=complete, passed=passed, total=len(catalog), peakOverlap=overlap, cases=rows)


if __name__ == '__main__':
    if sys.argv[1:] == ['--catalog']:
        listed = list(map(json.loads, sys.stdin))
        if len(listed) != 2 or listed[0].get('workers') != 1 or listed[1] != {'verdict': 'passed'}:
            sys.exit('Incomplete Grafana discovery')
        validate_catalog(listed[0]['catalog'])
        print(json.dumps(listed[0]['catalog']))
        sys.exit(0)
    root = Path(sys.argv[1])
    data = json.loads((root / '1-stock.json').read_text())
    print('Stock Grafana correctness diagnostic only (one worker)')
    print(f"Passed: {data['passed']}/{data['total']}; memory.peak: {data['memory_peak']} bytes; "
          f"oom_kill: {data['oom_kill']}")
    sys.exit(not data['complete'])

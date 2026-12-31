from bisect import bisect_right
from collections import Counter
import json
from pathlib import Path
import re
import sys

from relay import healthy
from score import peak


CATALOG = json.loads(Path(__file__).with_name('grafana-catalog.json').read_text())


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


def summarize(events, lines, exit_code, oom):
    rows = sorted((e for e in events if 'status' in e), key=lambda e: e['start'])
    correlate(rows, lines)
    passed = sum(row['status'] == 'passed' for row in rows)
    overlap = peak((r['start'], r['start'] + r['duration']) for r in rows)
    complete = (not exit_code and not oom and len(set(CATALOG)) == len(CATALOG) == 87
                and overlap == 1 and len(events) == len(CATALOG) + 2
                and events[0].get('workers') == 1 and sorted(events[0].get('catalog', [])) == CATALOG
                and events[-1] == {'verdict': 'passed'} and not any(e.get('fatal') for e in events)
                and passed == len(rows) == 87 and sorted(r['title'] for r in rows) == CATALOG
                and all(r['retry'] == 0 and r['duration'] > 0 for r in rows)
                and any(r['http'] for r in rows))
    return dict(complete=complete, passed=passed, total=len(CATALOG), peakOverlap=overlap, cases=rows)


def measure_stock(events, relay_dir, exit_code, memory_peak, kills, oom):
    try:
        with (Path(relay_dir) / 'status.log').open() as lines:
            result = summarize(events, lines, exit_code, kills or oom)
    except (OSError, ValueError, TypeError, KeyError):
        result = dict(complete=False, passed=0, total=len(CATALOG), cases=[], evidence_error=True)
    return dict(result, memory_peak=memory_peak, oom_kill=kills, oom=oom, exit=exit_code)


if __name__ == '__main__':
    root = Path(sys.argv[1])
    print('Stock Grafana correctness diagnostic only (one worker)')
    try:
        data = json.loads((root / '1-stock.json').read_text())
        print(f"Passed: {data['passed']}/{data['total']}; memory.peak: {data['memory_peak']} bytes; "
              f"oom_kill: {data['oom_kill']}; exit: {data['exit']}")
        ok = (data['complete'] is True and healthy(data.get('relay'))
              and data['passed'] == data['total'] == len(CATALOG)
              and data['peakOverlap'] == 1 and data['memory_peak'] > 0
              and data['oom_kill'] == data['oom'] == data['exit'] == 0)
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit('Missing or invalid stock diagnostic measurements')
    sys.exit(not ok)

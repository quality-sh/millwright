import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time

from score import expected_catalog, score
from diagnostic import summarize

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[1] / 'packages/millwright-runner/bench'))
from measure import cg, w, arm, file, read, counter, memory, drain


def events():
    records = []
    path = Path(str(file) + '.events')
    if path.exists():
        for line in path.read_text().splitlines():
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                records.append({'corrupt': True})
    return records


def run(relay_dir):
    diagnostic = os.environ.get('MW_STOCK_DIAGNOSTIC') == '1'
    limits = {name: read(name) for name in ('memory.max', 'memory.swap.max', 'cpu.max')}
    if list(limits.values()) != ['8589934592', '0', '400000 100000'] or read('cgroup.procs'):
        raise RuntimeError(limits)
    peaks = {'node': 0, 'chromium': 0}
    start = time.monotonic()
    proc = sp.Popen(['timeout', '-k', '5', '7800' if diagnostic else '420', 'bash', str(here / 'arm.sh')],
                    env=dict(os.environ, MW_RELAY_DIR=relay_dir))
    try:
        while proc.poll() is None:
            for name, value in memory().items():
                peaks[name] = max(peaks[name], value)
            time.sleep(.1)
    finally:
        elapsed = time.monotonic() - start
        sp.run(['sudo', 'tee', cg / 'cgroup.kill'], input=b'1\n', check=True)
        drain()
    records = events()
    kills = counter('memory.events', 'oom_kill')
    oom = counter('memory.events', 'oom')
    if diagnostic:
        catalog = json.loads((file.parent / 'catalog.json').read_text())
        with (Path(relay_dir) / 'status.log').open() as lines:
            result = summarize(catalog, records, lines, proc.returncode, kills or oom)
        result.update(limits=limits, memory_peak=int(read('memory.peak')), oom_kill=kills, oom=oom,
                      exit=proc.returncode)
        if not peaks['chromium'] or not peaks['node']:
            result['complete'] = False
        file.write_text(json.dumps(result))
        return
    rows = {}
    for event in records:
        if 'attemptKey' in event:
            row = rows.setdefault(event['attemptKey'], {})
            if 'status' in row and 'status' in event:
                row['duplicate'] = True
            row.update(event)
    catalog = next((e['catalog'] for e in records if 'catalog' in e), [])
    web = arm in ('stock', 'isolated', 'packed')
    expected = expected_catalog(file.parent, arm, catalog)
    verdict = records[-1].get('verdict') if records else None
    if (sorted(expected) != sorted(catalog) or any(e.get('corrupt') or e.get('fatal') for e in records)
            or any(r.get('duplicate') for r in rows.values()) or not peaks['chromium']
            or (web and (len(expected) != 87 or not peaks['node']))):
        verdict = 'invalid'
    result = score(list(rows.values()), expected, w, elapsed, proc.returncode, kills or oom, verdict)
    stats = Path(str(file) + '.stats')
    try:
        proxy = json.loads(stats.read_text()) if stats.exists() else None
    except json.JSONDecodeError:
        proxy = None
    result.update(arm=arm, W=w, limits=limits, memory_peak=int(read('memory.peak')),
                  oom_kill=kills, oom=oom, cpu_s=counter('cpu.stat', 'usage_usec') / 1e6,
                  rss_peak_bytes=peaks, proxy=proxy, verdict=verdict)
    print(json.dumps(result), flush=True)
    file.write_text(json.dumps(result))


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='mw-relay-') as relay_dir:
        run(relay_dir)

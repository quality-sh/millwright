import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time

from score import LIMITS, WEB, events, score_events
from diagnostic import measure_stock, verified
from relay import evidence, healthy

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parents[1] / 'packages/millwright-runner/bench'))
from measure import cg, w, arm, file, read, counter, memory, drain


def run(relay_dir):
    diagnostic = os.environ.get('MW_STOCK_DIAGNOSTIC') == '1'
    limits = {name: read(name) for name in ('memory.max', 'memory.swap.max', 'cpu.max')}
    if limits != LIMITS or read('cgroup.procs'):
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
    records = events(Path(str(file) + '.events'))
    kills = counter('memory.events', 'oom_kill')
    oom = counter('memory.events', 'oom')
    relay = evidence(Path(relay_dir))
    if diagnostic:
        result = measure_stock(records, relay_dir, proc.returncode, int(read('memory.peak')), kills, oom)
        result.update(limits=limits, relay=relay, rss_peak_bytes=peaks,
                      relay_drained=(Path(relay_dir) / 'drained').is_file())
        if not verified(result, records):
            result['complete'] = False
        file.write_text(json.dumps(result))
        return
    result = score_events(records, arm, w, elapsed, proc.returncode, kills or oom)
    if not healthy(relay) or not peaks['chromium'] or (arm in WEB and not peaks['node']):
        result.update(verdict='invalid', valid=False, tests_min=0)
    stats = Path(str(file) + '.stats')
    try:
        proxy = json.loads(stats.read_text()) if stats.exists() else None
    except json.JSONDecodeError:
        proxy = None
    result.update(arm=arm, W=w, site=os.environ['MW_SITE'], limits=limits, memory_peak=int(read('memory.peak')),
                  oom_kill=kills, oom=oom, cpu_s=counter('cpu.stat', 'usage_usec') / 1e6,
                  rss_peak_bytes=peaks, proxy=proxy, relay=relay)
    print(json.dumps(result), flush=True)
    file.write_text(json.dumps(result))


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='mw-relay-') as relay_dir:
        run(relay_dir)

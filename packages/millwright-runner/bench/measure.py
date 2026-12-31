import hashlib
import json
import math
import os
import subprocess
import time
from pathlib import Path

env = os.environ
cg = Path(env['BENCH_CGROUP'])
w = int(env['W'])
arm = env['ARM']
file = Path(env['MW_RESULT'])


def read(name):
    return (cg / name).read_text().strip()


def counter(name, key):
    return int(dict(line.split() for line in read(name).splitlines())[key])


def memory():
    rss = {'node': 0, 'chromium': 0}
    for pid in read('cgroup.procs').splitlines():
        proc = Path('/proc') / pid
        try:
            exe = (proc / 'exe').readlink().name
            kind = {'node': 'node', 'chrome-headless-shell': 'chromium', 'chrome': 'chromium'}.get(exe)
            if kind:
                rss[kind] += int((proc / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
        except (OSError, IndexError):
            continue
    return rss


def overlap(intervals):
    times = sorted((at, delta) for a, b in intervals if b > a for at, delta in [(a, 1), (b, -1)])
    active = peak = area = full = 0
    last = times[0][0] if times else 0
    for at, delta in times:
        area += active * (at - last)
        if active == w:
            full += at - last
        active += delta
        peak = max(active, peak)
        last = at
    return peak, area / max(1, last - times[0][0]) if times else 0, full


def summarize(stop, total=w):
    events = file.with_suffix('.json.events')
    rows = []
    if events.exists():
        for line in events.read_text().splitlines():
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                break
    finished = [r for r in rows if 'status' in r]
    attempts_by_id = {}
    for event in rows:
        if 'slot' in event:
            attempts_by_id.setdefault(event['attemptKey'], {}).update(event)
    attempts = [(r.get('start', r['begin']), r.get('start', r['begin']) + r['duration'] if 'duration' in r else stop) for r in attempts_by_id.values() if 'begin' in r]
    bodies = [(r['bodyStart'], r.get('bodyEnd', stop)) for r in attempts_by_id.values() if r.get('bodyStart')]
    peak, sustained, full = overlap(attempts)
    body_peak, body_mean, body_full = overlap(bodies)
    durations = sorted(r['duration'] for r in finished)
    keys = rows[0].get('keys') if rows else None
    paired = env.get('MW_SUITE') == 'joint'
    matched = not paired or (keys and len(keys) == total and set(keys) == set(attempts_by_id)
                             and rows[0].get('workers') == w)
    def quantile(p):
        return durations[math.ceil(p * len(durations)) - 1] if durations else None
    return dict(cases=[dict(title=r.get('title'), status=r['status']) for r in finished],
                catalog_hash=hashlib.sha256(json.dumps(keys).encode()).hexdigest() if keys else None,
                complete_intervals=bool(matched) and len(attempts_by_id) == total and all(
                    'begin' in r and 'duration' in r and r.get('bodyEnd', 0) > r.get('bodyStart', stop)
                    for r in attempts_by_id.values()),
                passed=sum(r['status']=='passed' for r in finished), total=total, completed=len(finished),
                peakOverlap=peak, sustained=sustained, full_ms=full, body_peak=body_peak,
                body_mean=body_mean, body_full_ms=body_full, p50=quantile(.5), p95=quantile(.95),
                retries=sum(r.get('retry',0)>0 for r in finished), skipped=sum(r['status']=='skipped' for r in finished),
                catalog=rows[0].get('total') if rows else None, verdict=rows[-1].get('verdict') if rows else None)


def drain():
    deadline = time.monotonic() + 5
    while read('cgroup.procs'):
        if time.monotonic() >= deadline:
            raise TimeoutError(f'{cg} still populated after kill')
        time.sleep(.025)


def cached(proxy):
    return proxy.get('hit', 0) > 0 and proxy.get('bytes_saved', 0) > 0


def qualified(result, code, oom, ready):
    return (code == 0 and not oom and result['peakOverlap'] == w and result['body_peak'] == w
            and result['passed'] == result['completed'] == result['catalog'] == result['total']
            and result['verdict']=='passed' and not result['retries'] and not result['skipped']
            and result['complete_intervals'] and ready)


if __name__ == '__main__':
    assert read('memory.max') == '8589934592' and read('memory.swap.max') == '0'
    assert read('cpu.max') == '400000 100000'
    peaks = {'node': 0, 'chromium': 0}
    start = time.monotonic()
    child = subprocess.Popen(['timeout','-k','10','240','bash','-ec','echo $$ | sudo tee "$BENCH_CGROUP/cgroup.procs" >/dev/null; exec node "$1/arm.cjs"','bench',str(Path(__file__).parent)])
    try:
        while child.poll() is None:
            for key, n in memory().items():
                peaks[key] = max(peaks[key], n)
            time.sleep(.1)
    finally:
        stop = time.time_ns() // 1000000
        elapsed = time.monotonic() - start
        subprocess.run(['sudo','tee',str(cg/'cgroup.kill')],input=b'1\n',check=True)
        drain()
    result = summarize(stop, 129 if env.get('MW_SUITE') == 'joint' else w)
    stats = Path(str(file)+'.stats')
    proxy = json.loads(stats.read_text()) if stats.exists() else {}
    oom = counter('memory.events','oom_kill')
    ready = min(peaks.values()) > 0 and (arm in ('A', 'P') or cached(proxy))
    if arm in ('J', 'F', 'H'):
        trace = Path(str(file)+'.joint')
        data = json.loads(trace.read_text()) if trace.exists() else {}
        ready = (ready and data.get('arm') == arm and data.get('done') == result['total']
                 and data.get('passed') == result['passed'])
    valid = qualified(result, child.returncode, oom, ready)
    result.update(suite=env.get('MW_SUITE','scale'),arm=arm,W=w,chromium='151.0.7922.34',playwright='1.62.1',elapsed_s=elapsed,rss_peak_bytes=peaks,
                  memory_peak=int(read('memory.peak')),oom_kill=oom,cpu_s=counter('cpu.stat','usage_usec')/1e6,
                  proxy=proxy,valid=valid,exit=child.returncode,tests_min=60*result['total']/elapsed if valid else 0)
    print(result,flush=True)
    file.write_text(json.dumps(result))

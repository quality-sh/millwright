"""Run the three drivers sequentially on one runner per (CPU, width)."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import time


cpus, width = map(int, sys.argv[1:])
root = Path('/sys/fs/cgroup')
commands = {
    'upstream': [os.environ['CHROMEDRIVER'], '--port=9515'],
    'node': ['node', 'dist/server.js'],
    'rust': [os.environ['RUST_WD']],
}
os.environ.update(PORT='9515', WD_URL='http://127.0.0.1:9515')
allowed = sorted(os.sched_getaffinity(0))
assert len(allowed) >= cpus


def write(path, data):
    sp.run(['sudo', 'tee', path], input=str(data), text=True, stdout=sp.DEVNULL, check=True)


def counter(path, key):
    return int(dict(line.split() for line in path.read_text().splitlines())[key])


def cell(mode):
    cg = root / f'wd-{mode}'
    sp.run(['sudo', 'mkdir', cg], check=True)
    write(cg / 'cpu.max', f'{cpus * 100000} 100000')
    write(cg / 'memory.max', 8 * 2**30)
    write(cg / 'memory.swap.max', 0)

    def launch(args):
        # Move the wrapper itself, then exec as the runner user. Its PID
        # remains the driver PID for /proc accounting.
        return sp.Popen(['bash', '-ec',
                         'echo $$ | sudo tee "$1/cgroup.procs" >/dev/null; shift; exec "$@"',
                         'cell', cg, 'taskset', '-c', ','.join(map(str, allowed[:cpus])),
                         *args], stdout=sp.PIPE, text=True)

    fixture = sp.Popen(['taskset', '-c', ','.join(map(str, allowed[cpus:] or allowed)),
                        'node', '../../bench/spa-wait/spa-server.mjs'],
                       stdout=sp.PIPE, text=True)
    try:
        os.environ['BASE_URL'] = fixture.stdout.readline().strip()
        assert os.environ['BASE_URL'].startswith('http://127.0.0.1:')
        start = time.monotonic()
        driver = launch(commands[mode])
        sp.run(['curl', '-fsS', '--retry', '8', '--retry-connrefused',
                '--retry-delay', '1', os.environ['WD_URL'] + '/status'],
               check=True, stdout=sp.DEVNULL)
        ready = time.monotonic()
        client = launch(['node', 'remote.mjs', mode, str(width), '64'])
        out, _ = client.communicate(timeout=420)
        wall = time.monotonic() - ready
        cpu = counter(cg / 'cpu.stat', 'usage_usec') / 1e6
        stat = Path(f'/proc/{driver.pid}/stat').read_text().split()
        driver_cpu = (int(stat[13]) + int(stat[14])) / os.sysconf('SC_CLK_TCK')
        assert client.returncode == 0 and driver.poll() is None
        row = json.loads(out.splitlines()[-1])
        row.update(cpus=cpus, wall=round(wall, 3), ready=round(ready-start, 3),
                   tpm=round(60 * row['pass'] / wall, 2), cpu=round(cpu, 3),
                   driverCPU=driver_cpu, peakGiB=round(int((cg / 'memory.peak').read_text()) / 2**30, 4),
                   oom=counter(cg / 'memory.events', 'oom_kill'))
        print(json.dumps(row), flush=True)
        with open(Path(os.environ['GITHUB_WORKSPACE']) / 'webdrivers.jsonl', 'a') as output:
            print(json.dumps(row), file=output)
        return row['pass'] == row['n']
    finally:
        write(cg / 'cgroup.kill', 1)
        fixture.terminate()
        fixture.wait()
        if 'driver' in locals():
            driver.wait()


write(root / 'cgroup.subtree_control', '+cpu +memory')
arms = list(commands)
offset = width.bit_length() % len(arms)
passed = [cell(arm) for arm in arms[offset:] + arms[:offset]]
if not all(passed):
    sys.exit('journey failures; see webdrivers.jsonl')

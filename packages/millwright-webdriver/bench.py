"""Linux only. Run from package directory under taskset. One fresh process per cell."""
import ctypes
import json
import os
import tempfile
import time
import psutil

assert os.sched_getaffinity(0) == {4, 5}
# Adopt Chromium grandchildren if an intermediate parent exits before reaping them.
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
monitor = psutil.Process()


def run(mode, workers, count):
    with tempfile.TemporaryFile() as output:
        start = time.monotonic()
        pid = os.fork()
        if not pid:
            os.dup2(output.fileno(), 1)
            os.execvp('node', ['node', 'journeys.mjs', mode, str(workers), str(count)])
        peak = cpu = 0
        while True:
            try:
                child, status, usage = os.wait4(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if child:
                if child == pid and status:
                    raise RuntimeError(status)
                cpu += usage.ru_utime + usage.ru_stime
                continue
            rss = 0
            for proc in monitor.children(recursive=True):
                try:
                    rss += proc.memory_info().rss
                except psutil.NoSuchProcess:
                    pass
            peak = max(peak, rss)
            time.sleep(.05)
        wall = time.monotonic() - start
        output.seek(0)
        row = json.loads(output.read().splitlines()[-1])
        row.update(wall=round(wall, 3), perMinute=round(60*row['pass']/wall, 1),
                   cpu=round(cpu, 3), peakRSSMiB=round(peak / 2**20))
        print(json.dumps(row), flush=True)


arms = ['fresh', 'pool', 'packed']
for i, width in enumerate([4, 8, 16, 32]):
    if os.getenv("WIDTH") and width != int(os.environ["WIDTH"]):
        continue
    for arm in arms[i:] + arms[:i]:
        run(arm, width, 32)

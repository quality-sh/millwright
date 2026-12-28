"""One matched pair per native runner. Each arm has fresh cgroup counters."""
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import time


ROOT = Path('/sys/fs/cgroup')
WORK = Path.cwd()
RESULTS = WORK / 'results'
WIDTH = int(sys.argv[1])
STOCK = WORK / 'chromedriver-linux64' / 'chromedriver'
SHELL = WORK / 'chrome-headless-shell-linux64' / 'chrome-headless-shell'
assert len(os.sched_getaffinity(0)) == 4


def write(path, value):
    sp.run(['sudo', 'tee', path], input=str(value), text=True, check=True, stdout=sp.DEVNULL)


def counter(file, key):
    return int(dict(line.split() for line in file.read_text().splitlines())[key])


def cpu(group):
    return counter(group / 'cpu.stat', 'usage_usec') / 1e6


def wrapper(path, group, binary):
    # ChromeDriver discovers the shell next to its own executable. Move the
    # shell before exec so the entire renderer tree inherits the browser leaf.
    path.write_text(f'''#!/bin/bash
set -eu
echo $$ > "{group}/cgroup.procs"
exec "{binary}" --no-sandbox --disable-dev-shm-usage "$@"
''')
    path.chmod(0o755)


def arm(mode):
    bench = ROOT / f'django-{mode}'
    django = ROOT / f'client-{mode}'
    driver, browser = bench / 'driver', bench / 'browser'
    sp.run(['sudo', 'mkdir', bench, django], check=True)
    write(bench / 'memory.max', 8 * 2**30)
    write(bench / 'memory.swap.max', 0)
    write(bench / 'cgroup.subtree_control', '+cpu +memory')
    sp.run(['sudo', 'mkdir', driver, browser], check=True)
    # Only delegate migration between the measured leaves. Enter each top
    # level cgroup via sudo from the runner's original service cgroup.
    sp.run(['sudo', 'chown', str(os.getuid()), bench / 'cgroup.procs',
            browser / 'cgroup.procs', driver / 'cgroup.procs'], check=True)
    wrapper(STOCK.with_name('chrome'), browser, SHELL)
    env = dict(os.environ, PYTHONPATH=str(WORK / 'upstream'),
               CHROME_BIN=str(STOCK.with_name('chrome')), PORT='9515')
    env['PATH'] = str(STOCK.parent) + ':' + env['PATH']
    args = [sys.executable, 'runtests.py', 'admin_views', 'admin_widgets',
            'admin_inlines', 'admin_changelist', '--selenium=chrome',
            f'--parallel={WIDTH}', '-v', '2']
    enter = ['bash', '-ec', 'echo $$ | sudo tee "$1/cgroup.procs" >/dev/null; shift; exec "$@"', 'enter']
    server = None
    log = RESULTS / f'{mode}.log'
    start = time.monotonic()
    error = None
    try:
        if mode == 'rust':
            server = sp.Popen([*enter, driver, WORK / 'millwright-webdriver'],
                              env=env, stdout=sp.PIPE, text=True)
            url = server.stdout.readline().strip()
            if url != 'http://127.0.0.1:9515':
                raise RuntimeError(f'Driver startup: {url}')
            args += ['--selenium-hub=' + url, '--external-host=localhost']
        else:
            # Native Selenium uses a local file detector. Stock ChromeDriver
            # does not implement Grid's /se/file extension.
            launcher = WORK / 'launch-stock'
            launcher.write_text(f'''#!/bin/bash
set -eu
echo $$ | sudo tee "{driver}/cgroup.procs" >/dev/null
exec "{STOCK}" "$@"
''')
            launcher.chmod(0o755)
            env['SE_CHROMEDRIVER'] = str(launcher)
        with log.open('w') as out:
            run = sp.run([*enter, django, *args], cwd=WORK / 'upstream/tests',
                         env=env, stdout=out, stderr=sp.STDOUT, timeout=720)
            if run.returncode:
                error = f'Django exited {run.returncode}'
    except (RuntimeError, sp.TimeoutExpired) as exc:
        error = str(exc)
    finally:
        if server is not None:
            server.terminate()
            try:
                server.wait(timeout=5)
            except sp.TimeoutExpired:
                error = 'Driver shutdown timeout'
        wall = time.monotonic() - start
        for group in [django, bench]:
            write(group / 'cgroup.kill', 1)
    text = log.read_text() if log.exists() else ''
    passed = len(re.findall(r'\.\.\. ok$', text, re.M))
    ran = re.search(r'^Ran (\d+) tests? in ', text, re.M)
    oom = counter(bench / 'memory.events', 'oom_kill')
    valid = (not error and not oom and ran and int(ran[1]) == passed == 85
             and cpu(browser) > 0 and cpu(driver) > 0)
    row = dict(mode=mode, width=WIDTH, passed=passed, total=85, wall=wall,
               tpm=5100 / wall if valid else 0, cpu=cpu(bench), driver=cpu(driver),
               browser=cpu(browser), django=cpu(django), oom=oom, error=error,
               peakBytes=int((bench / 'memory.peak').read_text()))
    (RESULTS / f'{mode}.json').write_text(json.dumps(row, indent=2))
    print(json.dumps(row), flush=True)
    if not valid:
        print(text[text.find('======================================================================'):][-12000:])
    return valid


write(ROOT / 'cgroup.subtree_control', '+cpu +memory')
order = ['stock', 'rust'] if WIDTH.bit_length() % 2 else ['rust', 'stock']
outcomes = [arm(mode) for mode in order]
if not all(outcomes):
    sys.exit('Incomplete or invalid arm; inspect JSON and full tracebacks in artifacts.')

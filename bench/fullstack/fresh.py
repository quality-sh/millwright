import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from uuid import UUID


def schedule():
    drivers = ('chromedriver', 'rust')
    for width in (16, 32, 64):
        yield width, ('stock', 'isolated', 'packed', *drivers)
    yield 128, drivers


CELLS = [f'{w}-{arm}' for w, arms in schedule() for arm in arms]


def verify(root, through=None, *, pending=False):
    def read(name):
        return (root / name).read_text().strip()

    boot, runner = read('boot'), read('runner-boot')
    commit, attempt = read('commit'), read('attempt')
    if (UUID(boot) == UUID(runner) or not re.fullmatch('[a-f0-9]{40}', commit)
            or not re.fullmatch('[1-9][0-9]*-[1-9][0-9]*', attempt)):
        raise ValueError('Invalid VM or run identity')
    seen = set()
    sites = {}
    stop = len(CELLS) if through is None else CELLS.index(through) + 1
    for cell in CELLS[:stop]:
        receipt = json.loads(read(f'{cell}.ready'))
        bindings = dict(boot=boot, commit=commit, attempt=attempt, cell=cell)
        if not isinstance(receipt, dict) or not bindings.items() <= receipt.items():
            raise ValueError(f'Wrong application receipt for {cell}')
        for key in ('grafana', 'maria', 'sqlite', 'mysql', 'site', 'php'):
            value = receipt.get(key)
            size = 32 if key == 'php' else 64
            if not isinstance(value, str) or not re.fullmatch(f'[a-f0-9]{{{size}}}', value) or value in seen:
                raise ValueError(f'Invalid or reused {key} in {cell}')
            seen.add(value)
        if not pending or cell != through:
            if read(f'{cell}.observed').splitlines() != [receipt['site'], receipt['php']]:
                raise ValueError(f'Tunnel did not reach both applications for {cell}')
        sites[cell] = receipt['site']
    return sites


def peer_state(names, expected, abort):
    if abort in names:
        raise RuntimeError('Peer stopped the matrix')
    return expected in names


def check_reset(root):
    verify(root, through=CELLS[1])


def artifact_names(api, name):
    return subprocess.check_output(['gh', 'api', f'{api}/artifacts?name={name}&per_page=1',
                                    '--jq', '.artifacts[].name'], text=True, timeout=30).splitlines()


def download_receipt(run, name, cell):
    root = Path('/tmp/mw-results')
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        subprocess.run(['gh', 'run', 'download', run, '-n', name, '-D', tmp], check=True, timeout=60)
        receipt = Path(tmp) / f'{cell}.ready'
        receipt.replace(root / receipt.name)


def wait_for_peer(side, cell):
    attempt = os.environ['GITHUB_RUN_ATTEMPT']
    run = os.environ['GITHUB_RUN_ID']
    api = f'repos/{{owner}}/{{repo}}/actions/runs/{run}'
    app = side == 'app'
    peer = 'bench-runner' if app else 'app-host'
    name = f'complete-{attempt}-{cell}' if app else f'ready-{attempt}-{cell}'
    done = f'done-{attempt}' if app else None
    last = CELLS[1] if os.environ.get('MW_RESET_CHECK') == '1' else CELLS[-1]
    deadline = time.monotonic() + (1800 if cell == CELLS[0] else 600)
    next_check = 0
    failures = 0
    while time.monotonic() < deadline:
        if app:
            os.kill(int(Path('/tmp/tunnel.pid').read_text()), 0)
        try:
            names = artifact_names(api, name)
            if app and cell == last and name in names:
                return
            if done and (name in names or time.monotonic() >= next_check):
                names.extend(artifact_names(api, done))
            if peer_state(names, name, done):
                if not app:
                    download_receipt(run, name, cell)
                return
            if time.monotonic() >= next_check:
                jobs = json.loads(subprocess.check_output(['gh', 'api', f'{api}/attempts/{attempt}/jobs'],
                                                          timeout=30))['jobs']
                if any(j['name'] == peer and j['status'] == 'completed' and j['conclusion'] != 'success'
                       for j in jobs):
                    raise RuntimeError(f'{peer} failed before {name}')
                next_check = time.monotonic() + 60
            failures = 0
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            failures += 1
            if failures == 3:
                raise
        time.sleep(20)
    raise TimeoutError(name)


if __name__ == '__main__':
    if sys.argv[1:] == ['check-reset']:
        check_reset(Path('/tmp/mw-results'))
        print('Two distinct application generations reached over the authenticated tunnel.')
        sys.exit(0)
    command, cell = sys.argv[1:]
    if cell not in CELLS:
        raise ValueError(cell)
    if command == 'verify':
        print(verify(Path('/tmp/mw-results'), cell, pending=True)[cell])
    elif command in ('app', 'runner'):
        wait_for_peer(command, cell)
    else:
        raise ValueError(command)

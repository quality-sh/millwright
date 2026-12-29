"""Two hosts, connected only by authenticated loopback forwards."""
import asyncio
from collections import Counter
import json
import os
from pathlib import Path
import subprocess as sp
import time
import xml.etree.ElementTree as ET

from aiohttp import ClientSession, web
from select_cases import select

ROOT = Path('/sys/fs/cgroup')
WORK = Path.cwd()
APP = WORK / 'upstream'
OUT = WORK / 'results'
W = int(os.environ['W'])
ENTER = ['bash', '-ec', 'echo $$ | sudo tee "$1/cgroup.procs" >/dev/null; shift; exec "$@"', 'enter']


def write(path, value):
    sp.run(['sudo', 'tee', path], input=str(value), text=True, check=True, stdout=sp.DEVNULL)


def stat(path, field):
    return int(dict(line.split() for line in path.read_text().splitlines())[field])


def cpu(group):
    return stat(group / 'cpu.stat', 'usage_usec') / 1e6


def service(pid):
    return ROOT / Path(f'/proc/{pid}/cgroup').read_text().split('::/')[1].strip()


def groups(mode):
    bench = ROOT / f'bench-{mode}'
    driver, browser = bench / 'driver', bench / 'browser'
    sp.run(['sudo', 'mkdir', bench], check=True)
    write(bench / 'memory.max', 8 * 2**30)
    write(bench / 'memory.swap.max', 0)
    write(bench / 'cgroup.subtree_control', '+cpu +memory')
    sp.run(['sudo', 'mkdir', driver, browser], check=True)
    sp.run(['sudo', 'chown', str(os.getuid()), *(g / 'cgroup.procs'
            for g in (bench, driver, browser))], check=True)
    wrapper = Path('/tmp/moodle-chrome')
    wrapper.write_text(f'''#!/bin/bash
set -eu
echo $$ > "{browser}/cgroup.procs"
exec "{WORK}/chrome-headless-shell-linux64/chrome-headless-shell" --no-sandbox --disable-dev-shm-usage "$@"
''')
    wrapper.chmod(0o755)
    return bench, driver, browser


def overlap(spans, wall):
    events = sorted((t, delta) for start, end in spans.values()
                    for t, delta in [(start, 1), (end, -1)])
    active = peak = 0
    for _, delta in events:
        active += delta
        peak = max(peak, active)
    return peak, sum(b - a for a, b in spans.values()) / wall


async def browser_arm(mode):
    dest = OUT / mode
    dest.mkdir()
    bench, driver, browser = groups(mode)
    ready = asyncio.Event()
    finished = asyncio.get_running_loop().create_future()
    servers = []
    spans = {}
    trace = (dest / 'http.jsonl').open('w')
    async with ClientSession() as client:
        async def health(request):
            if not ready.is_set():
                raise web.HTTPServiceUnavailable()
            return web.json_response(dict(mode=mode, host=(OUT / 'boot-id').read_text()))

        async def complete(request):
            row = await request.json()
            if row['mode'] != mode or finished.done():
                raise web.HTTPConflict()
            finished.set_result(row)
            return web.Response(text='received')

        async def forward(request):
            _, worker, path = request.raw_path.split('/', 2)
            port = 9500 + int(worker) if mode == 'stock' else 9500
            body = await request.read()
            begin = time.monotonic()
            async with client.request(request.method, f'http://127.0.0.1:{port}/{path}',
                                      data=body, headers={'Content-Type': 'application/json'}) as response:
                data = await response.read()
                end = time.monotonic()
                # Exclude handshake, teardown and readiness probes. Count workers
                # only across their actual in-session command windows.
                if path.startswith('session/') and len(path.split('/')) > 2:
                    spans.setdefault(worker, [begin, end])[1] = end
                print(json.dumps([begin, end, worker, request.method, path, response.status,
                                  data[:500].decode(errors='replace') if response.status >= 400 else '']),
                      file=trace)
                return web.Response(status=response.status, body=data, content_type='application/json')

        app = web.Application(client_max_size=64 << 20)
        app.router.add_get('/ready', health)
        app.router.add_post('/complete', complete)
        app.router.add_route('*', '/{tail:.*}', forward)
        proxy = web.AppRunner(app)
        await proxy.setup()
        await web.TCPSite(proxy, '127.0.0.1', 9444).start()
        env = dict(os.environ, CHROME_BIN='/tmp/moodle-chrome', PORT='9500')
        ports = range(9501, 9501 + W) if mode == 'stock' else [9500]
        with (dest / 'driver.log').open('w') as log:
            for port in ports:
                command = ([WORK / 'chromedriver-linux64/chromedriver', f'--port={port}']
                           if mode == 'stock' else [WORK / 'target/release/millwright-webdriver'])
                servers.append(sp.Popen([*ENTER, driver, *command], env=env, stdout=log, stderr=log))
        try:
            for port in ports:
                for attempt in range(100):
                    try:
                        async with client.get(f'http://127.0.0.1:{port}/status') as r:
                            r.raise_for_status()
                            break
                    except OSError:
                        await asyncio.sleep(.1)
                else:
                    raise RuntimeError(f'driver unavailable: {port}')
            ready.set()
            row = await asyncio.wait_for(finished, timeout=4000)
        finally:
            write(bench / 'cgroup.kill', 1)
            for server in servers:
                server.wait()
            await proxy.cleanup()
            trace.close()
    peak, mean = overlap(spans, row['wall'])
    for group in (bench, driver, browser):
        for name in ('cpu.stat', 'memory.peak', 'memory.events', 'memory.max', 'memory.swap.max'):
            (dest / f'{group.name}-{name}').write_bytes((group / name).read_bytes())
    oom = stat(bench / 'memory.events', 'oom_kill')
    total = 2 if W == 2 else 64
    valid = (row['exit'] == 0 and not oom and row['counts'] == {'passed': total} and peak == W
             and cpu(browser) > 0 and cpu(driver) > 0)
    row.update(tpm=60 * total / row['wall'] if valid else 0, cpu=cpu(bench), driver=cpu(driver),
               browser=cpu(browser), peakBytes=int((bench / 'memory.peak').read_text()), oom=oom,
               peakOverlap=peak, meanOverlap=mean, spans=spans)
    (dest / 'summary.json').write_text(json.dumps(row, indent=2))
    print(json.dumps(row), flush=True)
    return valid


async def sut_arm(mode):
    dest = OUT / mode
    dest.mkdir()
    runner = ROOT / f'behat-{mode}'
    sp.run(['sudo', 'mkdir', runner], check=True)
    apache = service(Path('/run/apache2/apache2.pid').read_text().strip())
    pg = service(sp.check_output(['docker', 'inspect', '-f', '{{.State.Pid}}', 'pg'], text=True).strip())
    async with ClientSession() as client:
        for _ in range(300):
            try:
                async with client.get('http://127.0.0.1:9444/ready') as r:
                    print('WebDriver tunnel preflight:', r.status, flush=True)
                    if r.status == 200:
                        data = await r.json()
                        assert data['host'] != (OUT / 'boot-id').read_text()
                        if data['mode'] == mode:
                            break
            except OSError:
                pass
            await asyncio.sleep(2)
        else:
            raise RuntimeError('Remote browser host not ready')
    initial = cpu(apache), cpu(pg)
    start = time.monotonic()
    with (dest / 'behat.log').open('w') as log:
        proc = await asyncio.create_subprocess_exec(
            *ENTER, runner, 'php', 'public/admin/tool/behat/cli/run.php',
            '--profile=chrome', '--suite=default', '--tags=@javascript',
            '--verbose', '--replace=WORKER', '--format=moodle_progress', f'--out={dest}/WORKER.log',
            '--format=junit', f'--out={dest}/junit-WORKER',
            str(OUT / 'WORKER.scenarios'), cwd=APP, stdout=log, stderr=sp.STDOUT)
        try:
            code = await asyncio.wait_for(proc.wait(), timeout=3600)
        except asyncio.TimeoutError:
            write(runner / 'cgroup.kill', 1)
            code = 'timeout'
    wall = time.monotonic() - start
    app_cpu = cpu(apache) - initial[0], cpu(pg) - initial[1]
    counts = Counter()
    for xml in dest.rglob('*.xml'):
        try:
            counts.update(case.get('status') for case in ET.parse(xml).iter('testcase'))
        except ET.ParseError:
            counts['invalid XML'] += 1
    row = dict(mode=mode, width=W, counts=counts, exit=code, wall=wall,
               runner=cpu(runner), apache=app_cpu[0], postgres=app_cpu[1])
    (dest / 'app.json').write_text(json.dumps(row, indent=2))
    async with ClientSession() as client:
        async with client.post('http://127.0.0.1:9444/complete', json=row) as r:
            r.raise_for_status()
            assert await r.text() == 'received'
    return True


async def main():
    write(ROOT / 'cgroup.subtree_control', '+cpu +memory')
    arm = {'browser': browser_arm, 'sut': sut_arm}[os.environ['ROLE']]
    if arm == sut_arm:
        cases = select(APP)
        if W == 2:
            cases = cases[:2]
        for i in range(W):
            (OUT / f'{i+1}.scenarios').write_text(''.join(f'{APP}/{s}\n' for s in cases[i::W]))
    else:
        assert not APP.exists()
        assert (OUT / 'remote-id').read_text() != (OUT / 'boot-id').read_text()
    order = ['rust', 'stock'] if W == 32 else ['stock', 'rust']
    outcomes = [await arm(mode) for mode in order]
    if not all(outcomes):
        raise SystemExit('Invalid arm: see JUnit and HTTP artifacts')


if __name__ == '__main__':
    asyncio.run(main())

"""Bench VM only. Galaxy and PostgreSQL must live behind the paired tunnel."""
import ast
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import time
import urllib.request
import tunnel

here = Path(__file__).resolve().parent
root = Path.cwd()
out = root / "results"
upstream = root / "upstream"
arm, width = sys.argv[1], int(sys.argv[2])
base = Path("/sys/fs/cgroup")
bench = base / "BENCH_CGROUP"
driver, browser = bench / "driver", bench / "browser"
client = bench / "pytest"
url = tunnel.URL
python = sys.executable


def cases():
    counts = dict(registration=11, login=7, change_password=6, command_palette=7,
                  sign_out=1, personal_information=6, anon_history=4, history_panel=4,
                  pages=8, workflow_management=10, workflow_editor=8)
    for module, count in counts.items():
        path = Path(f"lib/galaxy_test/selenium/test_{module}.py")
        tree = ast.parse((upstream / path).read_text())
        nodes = [f"{path}::{cls.name}::{fn.name}" for cls in tree.body
                 if isinstance(cls, ast.ClassDef) for fn in cls.body
                 if isinstance(fn, ast.FunctionDef) and fn.name.startswith("test_")
                 and any(ast.unparse(d) == "selenium_test" for d in fn.decorator_list)
                 and fn.name != "test_import_from_url"]
        assert len(nodes) >= count, module
        yield from nodes[:count]


def write(path, value):
    sp.run(["sudo", "tee", path], input=str(value), text=True, check=True, stdout=sp.DEVNULL)


def stat(group, name="cpu.stat", key="usage_usec"):
    return int(dict(line.split() for line in (group / name).read_text().splitlines())[key])


def launch(group, log, *args):
    with (out / log).open("a") as f:
        return sp.Popen(["bash", "-ec", 'echo $$ | sudo tee "$1/cgroup.procs" >/dev/null; shift; exec "$@"',
                         "bench", group, *args], cwd=upstream, stdout=f, stderr=sp.STDOUT)


def ready(proc, endpoint):
    for _ in range(240):
        if proc.poll() is not None:
            raise RuntimeError(f"{proc.args} exited {proc.returncode}")
        try:
            if isinstance(endpoint, Path):
                if endpoint.exists():
                    return
            else:
                with urllib.request.urlopen(endpoint, timeout=3) as response:
                    print(endpoint, response.read(150), flush=True)
                    return
        except OSError:
            pass
        time.sleep(1)
    raise TimeoutError(endpoint)


def summarize(start, end, cpu, rc, nodes, app_oom):
    events = sorted((json.loads(line) for file in out.glob("*.jsonl")
                     for line in file.read_text().splitlines()), key=lambda e: e["t"])
    live, passed, failed, skipped = set(), set(), set(), set()
    last, area, peak = start, 0, 0
    for e in events:
        t = min(e["t"], end)
        area += len(live) * (t - last)
        last = t
        if e["event"] == "start":
            live.add(e["sid"])
            peak = max(peak, len(live))
        elif e["event"] == "end":
            live.discard(e["sid"])
        elif e["event"] == "report":
            if e["outcome"] == "failed":
                failed.add(e["node"])
            elif e["outcome"] == "skipped":
                skipped.add(e["node"])
            elif e["phase"] == "call":
                passed.add(e["node"])
    wall = end - start
    passed -= failed | skipped
    oom = stat(bench, "memory.events", "oom_kill")
    client_oom = stat(client, "memory.events", "oom_kill")
    valid = not (oom or app_oom or client_oom or rc or failed or skipped or live) and passed == set(nodes) and peak == width
    row = dict(arm=arm, width=width, rc=rc, passed=len(passed), failed=len(failed),
               skipped=len(skipped - failed), total=len(nodes), wall=wall, oom=oom,
               peakOverlap=peak, meanOverlap=(area + len(live)*(end-last))/wall,
               unclosed=len(live), peakBytes=int((bench / "memory.peak").read_text()),
               tpm=60*len(passed)/wall if valid else 0,
               cpuUs=cpu, appOOM=app_oom, pytestOOM=client_oom)
    print(json.dumps(row), flush=True)
    (out / "summary.json").write_text(json.dumps(row, indent=2))


def run(remote):
    nodes = list(cases())
    (out / "cases.txt").write_text("\n".join(nodes))
    os.environ.update(PATH=f"{upstream}/.venv/bin:{os.environ['PATH']}",
                      VIRTUAL_ENV=str(upstream / ".venv"),
                      PYTHONPATH=f"{upstream}/lib:{here}", RESULTS=str(out),
                      WORKER_SOCKET=str(out / "exec.sock"), MW_NO_SANDBOX="1", PORT="9515")
    wrapper = root / "shell"
    wrapper.write_text(f'#!/bin/bash\nset -e\necho $$ > {browser}/cgroup.procs\n'
                       f'exec "{root}/chrome-headless-shell-linux64/chrome-headless-shell" "$@"\n')
    wrapper.chmod(0o755)
    os.environ.update(CHROME_BIN=str(wrapper), GALAXY_TEST_EXTERNAL=url,
                      GALAXY_TEST_SELENIUM_REMOTE="1", GALAXY_TEST_SELENIUM_REMOTE_HOST="127.0.0.1",
                      GALAXY_TEST_SELENIUM_REMOTE_PORT="9515", GALAXY_TEST_SELENIUM_BROWSER="CHROME")
    workers = launch(client, "workers.log", python, "-u", here / "workers.py", "serve")
    ready(workers, Path(os.environ["WORKER_SOCKET"]))
    cmd = ([root / "millwright-webdriver", "--pack-renderers", "--renderer-limit=8",
            "--asset-cache", f"--sut-origin={url}"] if arm == "rust" else
           [root / "chromedriver-linux64/chromedriver", "--port=9515", "--url-base=/wd/hub"])
    wd = launch(driver, "driver.log", *cmd)
    ready(wd, "http://127.0.0.1:9515/wd/hub/status")
    app_before = remote()
    before = {g: stat(g) for g in (bench, driver, browser, client)}
    start = time.monotonic()
    suite = launch(client, "pytest.log", python, "-m", "pytest", "-p", "observe", "-n",
                   str(width), "--dist", "load", "--max-worker-restart=0", "--tb=short",
                   "--no-showlocals", "--log-level=WARNING", *nodes)
    with (out / "processes.log").open("w") as log:
        for _ in range(100):
            try:
                rc = suite.wait(timeout=15)
                break
            except sp.TimeoutExpired:
                sp.run(["ps", "-eo", "pid,ppid,rss,comm,cgroup", "--sort=-rss"], stdout=log)
        else:
            rc = 124
    end = time.monotonic()
    cpu = {g.name:stat(g)-v for g,v in before.items()}
    app_after = remote()
    cpu["app"] = app_after["usage_usec"] - app_before["usage_usec"]
    tunnel.check_status()
    summarize(start, end, cpu, rc, nodes, app_after["oom_kill"])
    for group in (client, bench, driver, browser):
        with (out / "memory.txt").open("a") as f:
            print(group, "memory.max", (group / "memory.max").read_text(),
                  "memory.swap.max", (group / "memory.swap.max").read_text(),
                  "memory.peak", (group / "memory.peak").read_text(),
                  (group / "memory.events").read_text(), file=f)
    if arm == "chromedriver" and width == 16 and rc != 124:
        write(bench / "cgroup.kill", 1)
        # A fresh cgroup for the unscored stock-browser diagnostic.
        diag = base / "cold"
        sp.run(["sudo", "mkdir", diag], check=True)
        probe = launch(diag, "cold.log", python, here / "cold.py", url)
        try:
            assert probe.wait(timeout=300) == 0
        finally:
            write(diag / "cgroup.kill", 1)


if __name__ == "__main__":
    for parent in (base, bench):
        if parent == bench:
            sp.run(["sudo", "mkdir", bench], check=True)
        write(parent / "cgroup.subtree_control", "+cpu +memory")
    write(bench / "memory.max", 8 * 2**30)
    write(bench / "memory.swap.max", 0)
    if (int((bench / "memory.max").read_text()), int((bench / "memory.swap.max").read_text())) != (8589934592, 0):
        raise RuntimeError("Invalid BENCH_CGROUP limits")
    sp.run(["sudo", "mkdir", driver, browser, client], check=True)
    # Moving between siblings requires write permission on the common parent.
    for group in (bench, driver, browser, client):
        sp.run(["sudo", "chown", str(os.getuid()), group / "cgroup.procs"], check=True)
    try:
        with tunnel.connect() as remote:
            run(remote)
    finally:
        for group in (client, bench):
            write(group / "cgroup.kill", 1)
        (out / "exec.sock").unlink(missing_ok=True)
        for log in out.glob("*.log"):
            sp.run(["tail", "-20", log])

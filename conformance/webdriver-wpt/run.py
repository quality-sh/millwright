# /// script
# requires-python = "==3.12.*"
# dependencies = ["pillow==12.1.1", "cryptography==50.0.1", "requests==2.32.3"]
# ///
import argparse
import json
import multiprocessing
import os
import shlex
import signal
import socket
import subprocess
import sys
import time
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from score import outcome

REV = "2c2e79b60e1c9448fe1bd76a8e851215fe6d038f"


def checkout(root):
    def git(*args):
        return subprocess.check_output(["git", "-C", root, *args], text=True).strip()
    if not root.exists():
        root.mkdir(parents=True)
        git("init", "-q")
        git("remote", "add", "origin", "https://github.com/web-platform-tests/wpt.git")
        git("sparse-checkout", "set", "webdriver", "tools", "resources", "common", "fonts", "images")
        git("fetch", "--filter=blob:none", "--depth=1", "origin", REV)
        git("checkout", "--detach", REV)
    if git("rev-parse", "HEAD") != REV or git("status", "--porcelain", "-uno"):
        raise SystemExit(f"Expected clean WPT {REV} at {root}")
    sys.path.insert(0, str(root))
    import tools.localpaths  # WPT's vendored pytest, asyncio plugin, webdriver and wptserve


@contextmanager
def driver(cmd, url):
    proc = None
    try:
        if cmd:
            proc = subprocess.Popen(shlex.split(cmd), start_new_session=True,
                                    env=dict(os.environ, PORT=str(url.port)))
        for _ in range(100):
            if proc and proc.poll() is not None:
                raise RuntimeError("Driver exited during startup")
            try:
                with socket.create_connection((url.hostname, url.port), timeout=1):
                    break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError("Driver unreachable")
        yield
    finally:
        if proc and proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=10)


@contextmanager
def fixtures(hosts):
    from serve import serve
    from wptserve import stash
    logger = serve.get_logger("WARNING", None)
    builder = serve.build_config(logger)
    builder.server_host = "127.0.0.1"
    builder.ports = {"http": [8000, 8001], "https": [8443, 8444]}
    ctx = multiprocessing.get_context("spawn")
    with builder as config:
        if hosts:
            for host in sorted(config.domains_set):
                print("127.0.0.1", host)
            sys.exit(0)
        routes = serve.get_route_builder(logger, config.aliases, config).get_routes()
        with stash.StashServer(("127.0.0.1", 0), authkey=os.urandom(16).hex(), mp_context=ctx):
            servers = list(serve.iter_servers(serve.start(logger, config, routes, ctx, None)))
            try:
                yield config.as_dict()
            finally:
                for server in servers:
                    server.request_shutdown()
                for server in servers:
                    server.wait(timeout=2)


class Cases:
    def __init__(self, index, count):
        self.index, self.count = index, count
        self.phases = defaultdict(dict)

    def pytest_collection_modifyitems(self, config, items):
        if len(items) != 3954:
            raise ValueError(f"Unexpected inventory: {len(items)}")
        selected = items[self.index::self.count]
        config.hook.pytest_deselected(items=[x for i, x in enumerate(items) if i % self.count != self.index])
        items[:] = selected
        self.expected = {x.nodeid for x in selected}

    def pytest_runtest_logreport(self, report):
        self.phases[report.nodeid][report.when] = report.outcome


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--webdriver-url", "--url", default="http://127.0.0.1:4444")
    parser.add_argument("--server-cmd")
    parser.add_argument("--capabilities", type=json.loads, default={})
    parser.add_argument("--wpt", type=Path, default=Path(".wpt"))
    parser.add_argument("--out", type=Path, default=Path("results"))
    parser.add_argument("--hosts", action="store_true")
    parser.add_argument("--shard", default="0/1")
    args = parser.parse_args()
    url = urlsplit(args.webdriver_url)
    if url.scheme != "http" or not url.hostname or not url.port or url.path.strip("/"):
        parser.error("WPT needs a root HTTP endpoint with explicit port")
    index, count = map(int, args.shard.split("/"))
    if not 0 <= index < count <= 3954:
        parser.error("Expected zero-based shard index/count")
    checkout(args.wpt.resolve())
    with fixtures(args.hosts) as server, driver(args.server_cmd, url):
        import pytest
        out = args.out.resolve()
        out.mkdir(exist_ok=True, parents=True)
        config = out / "config.json"
        config.write_text(json.dumps(dict(host=url.hostname, port=url.port, wptserve=server,
                                          timeout_multiplier=1, headless=True, target_platform="linux",
                                          capabilities=args.capabilities)))
        os.environ["WDSPEC_CONFIG_FILE"] = str(config)
        cases = Cases(index, count)
        code = pytest.main(["-q", "--tb=short", "-o", "python_files=*.py",
                            f"--junitxml={out / 'pytest.xml'}",
                            str(args.wpt.resolve() / "webdriver/tests/classic")], plugins=[cases])
        if code not in (0, 1) or cases.expected != cases.phases.keys():
            raise RuntimeError(f"Incomplete pytest run ({code})")
        results = {k: outcome(v) for k, v in cases.phases.items()}
        (out / "cases.json").write_text(json.dumps(results, indent=2))
        return int(code) if not os.getenv("WPT_REPORT_ONLY") else 0


if __name__ == "__main__":
    sys.exit(main())

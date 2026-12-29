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
import threading
import time
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from score import outcome

REV = "2c2e79b60e1c9448fe1bd76a8e851215fe6d038f"


def json_transport(endpoint):
    request = HTTPConnection.request

    def send(conn, method, url, body=None, headers=None, **kwargs):
        headers = dict(headers or {})
        if (method == "POST" and (conn.host, conn.port) == (endpoint.hostname, endpoint.port)
                and not any(key.lower() == "content-type" for key in headers)):
            headers["Content-Type"] = "application/json"
        return request(conn, method, url, body, headers, **kwargs)

    return patch.object(HTTPConnection, "request", send)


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
        yield proc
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
        routing = serve.get_route_builder(logger, config.aliases, config)
        # wptrunner.environment adds these outside the normal document root.
        tools = Path(serve.__file__).resolve().parents[1]
        for path, mime, route in [
            ("wptrunner/wptrunner/print_pdf_runner.html", "text/html", "/print_pdf_runner.html"),
            ("third_party/pdf_js/pdf.js", "text/javascript", "/_pdf_js/pdf.js"),
            ("third_party/pdf_js/pdf.worker.js", "text/javascript", "/_pdf_js/pdf.worker.js"),
        ]:
            routing.add_static([str(tools / path)], {}, mime, route, headers={"Cache-Control": "max-age=3600"})
        routes = routing.get_routes()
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
    def __init__(self, index, count, launch):
        self.index, self.count = index, count
        self.phases = defaultdict(dict)
        self.launch = launch
        self.proc = launch()
        self.restarts = []
        self.timeouts = []
        self.timer = None

    def pytest_runtest_logstart(self, nodeid):
        if self.proc and self.proc.poll() is not None:
            from tests.support.fixtures import set_current_session
            set_current_session(None)
            self.restarts.append({"before": nodeid, "exit": self.proc.returncode})
            self.proc = self.launch()
        if self.proc and (seconds := int(os.getenv("WPT_CASE_TIMEOUT", "0"))):
            self.timer = threading.Timer(seconds, self.expire, (nodeid, self.proc))
            self.timer.daemon = True
            self.timer.start()

    def expire(self, nodeid, proc):
        if proc.poll() is None:
            self.timeouts.append(nodeid)
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()

    def pytest_runtest_logfinish(self, nodeid):
        if self.timer:
            self.timer.cancel()
            self.timer.join()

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
    with fixtures(args.hosts) as server, ExitStack() as stack:
        import pytest
        out = args.out.resolve()
        out.mkdir(exist_ok=True, parents=True)
        config = out / "config.json"
        config.write_text(json.dumps(dict(host=url.hostname, port=url.port, wptserve=server,
                                          timeout_multiplier=1, headless=True, target_platform="linux",
                                          capabilities=args.capabilities)))
        os.environ["WDSPEC_CONFIG_FILE"] = str(config)
        stack.enter_context(json_transport(url))
        cases = Cases(index, count, lambda: stack.enter_context(driver(args.server_cmd, url)))
        code = pytest.main(["-q", "--tb=short", "-o", "python_files=*.py",
                            f"--junitxml={out / 'pytest.xml'}",
                            str(args.wpt.resolve() / "webdriver/tests/classic")], plugins=[cases])
        if code not in (0, 1) or cases.expected != cases.phases.keys():
            raise RuntimeError(f"Incomplete pytest run ({code})")
        results = {k: outcome(v) for k, v in cases.phases.items()}
        (out / "timeouts.json").write_text(json.dumps(cases.timeouts, indent=2))
        (out / "restarts.json").write_text(json.dumps(cases.restarts, indent=2))
        (out / "cases.json").write_text(json.dumps(results, indent=2))
        return int(code) if not os.getenv("WPT_REPORT_ONLY") else 0


if __name__ == "__main__":
    sys.exit(main())

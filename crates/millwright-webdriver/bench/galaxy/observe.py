"""pytest observer. Never change test outcomes or retry commands."""
import json
import os
from pathlib import Path
import sys
import time

import pytest
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.remote.command import Command
from selenium.webdriver.remote.file_detector import UselessFileDetector
from selenium.webdriver.remote.webdriver import WebDriver

out = Path(os.environ["RESULTS"])


@pytest.hookimpl(optionalhook=True)
def pytest_xdist_setupnodes(config, specs):
    for spec in specs:
        spec.python = f"{sys.executable} -u {Path(__file__).with_name('workers.py')}"


def record(event, **data):
    with (out / f"{os.getpid()}.jsonl").open("a") as f:
        print(json.dumps(dict(t=time.monotonic(), event=event, **data)), file=f)


def pytest_configure(config):
    if not hasattr(config, "workerinput"):
        return
    record("worker", parent=os.getppid(), worker=config.workerinput["workerid"])
    # The upstream Remote factory has no environment knob for the CfT path.
    options = Options.to_capabilities

    def pinned(self):
        self.binary_location = os.environ["CHROME_BIN"]
        self.add_argument("--no-sandbox")
        self.add_argument("--disable-dev-shm-usage")
        return options(self)

    Options.to_capabilities = pinned
    execute = WebDriver.execute
    first = True

    def measured(self, driver_command, params=None):
        nonlocal first
        if first and driver_command == Command.NEW_SESSION:
            # Avoid overflowing ChromeDriver's TCP accept backlog. No barrier
            # or hold after session creation; the actual overlap is measured.
            time.sleep(int(config.workerinput["workerid"][2:]) * 0.04)
            first = False
        if driver_command == Command.NEW_SESSION:
            # Both drivers see the same filesystem. Selenium Grid's ZIP
            # transfer extension isn't available on standalone ChromeDriver.
            self.file_detector = UselessFileDetector()
        if driver_command == Command.QUIT:
            record("end", sid=self.session_id)
        try:
            result = execute(self, driver_command, params)
        except Exception as exc:
            record("exception", cmd=driver_command, error=str(exc)[:200])
            raise
        if driver_command == Command.NEW_SESSION:
            record("start", sid=result["value"]["sessionId"])
        return result

    WebDriver.execute = measured


def pytest_runtest_logreport(report):
    if "PYTEST_XDIST_WORKER" not in os.environ:
        record("report", node=report.nodeid, phase=report.when, outcome=report.outcome)

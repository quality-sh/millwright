import json
import os
from pathlib import Path

import pytest

reports = {}
cases_file = Path(os.environ['MW_RESULT'] + '.cases.json')


def emit(**event):
    with open(os.environ['MW_RESULT'] + '.events', 'a') as stream:
        stream.write(json.dumps(event) + '\n')


def pytest_collection_finish(session):
    if session.config.option.collectonly:
        cases_file.write_text(json.dumps([item.nodeid for item in session.items]))


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_setup(item):
    yield
    driver = item.funcargs.get('driver')
    if driver:
        version = driver.capabilities.get('browserVersion')
        stock = os.environ['ARM'] == 'chromedriver'
        expected = os.environ['CFT'] if stock else 'millwright-webdriver'
        binary = Path(os.environ['SE_CHROMEDRIVER']) if stock else Path(os.environ['MW_BIN']) / expected
        actual = driver.capabilities.get('chrome', {}).get('chromedriverVersion', '').partition(' ')[0] if stock else expected
        try:
            matched = binary.samefile(f'/proc/{driver.service.process.pid}/exe')
        except OSError:
            matched = False
        emit(browser=version, driver=actual, slot=os.environ['SLOT'],
             fatal=not matched or actual != expected or version != os.environ['CFT'])


def pytest_runtest_logreport(report):
    reports[report.when] = report
    if report.when != 'teardown':
        return
    start = reports['setup'].start
    body = reports.get('call')
    status = 'passed'
    if any(r.failed for r in reports.values()):
        status = 'failed'
    elif not body or any(r.skipped for r in reports.values()):
        status = 'skipped'
    emit(attemptKey=os.environ['SLOT'], title=report.nodeid, status=status, retry=0,
         start=start * 1000, end=report.stop * 1000, duration=(report.stop-start) * 1000,
         bodyStart=body.start * 1000 if body else None, bodyEnd=body.stop * 1000 if body else None)

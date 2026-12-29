"""Separate diagnostic: CDP thread-time and Resource Timing, never a scored test."""
import json
import sys
import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.support.ui import WebDriverWait

root = Path.cwd().parent
shell = root / "chrome-headless-shell-linux64/chrome-headless-shell"
driver = root / "chromedriver-linux64/chromedriver"
options = webdriver.ChromeOptions()
options.binary_location = str(shell)
options.add_argument("--no-sandbox")
options.add_argument("--disable-dev-shm-usage")


def metrics(session):
    result = session.execute_cdp_cmd("Performance.getMetrics", {})
    return {m["name"]: m["value"] for m in result["metrics"]}


def cpu():
    values = Path("/sys/fs/cgroup/cold/cpu.stat").read_text().splitlines()
    return int(dict(line.split() for line in values)["usage_usec"]) / 1e6


with (root / "results/cold.ndjson").open("w") as out:
    for sample in range(3):
        with webdriver.Chrome(service=Service(str(driver)), options=options) as session:
            session.execute_cdp_cmd("Performance.enable", {"timeDomain": "threadTicks"})
            session.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {
                "source": "performance.setResourceTimingBufferSize(10000)"
            })
            for visit in range(3):
                before = metrics(session)
                cpu_start = cpu()
                start = time.monotonic()
                session.get(sys.argv[1])
                WebDriverWait(session, 45).until(
                    lambda d: d.execute_script("return !!document.querySelector('#masthead')"))
                landing = time.monotonic() - start
                time.sleep(2)  # fixed observation tail for lazy chunks
                after = metrics(session)
                cpu_seconds = cpu() - cpu_start
                resources = session.execute_script("""
                  return performance.getEntriesByType('resource')
                    .filter(r => /\\.m?js$/.test(new URL(r.name).pathname))
                    .map(r => [new URL(r.name).pathname, r.transferSize, r.decodedBodySize])
                """)
                print(json.dumps(dict(sample=sample, visit=visit, landing=landing,
                                      cpu=cpu_seconds, before=before, after=after,
                                      js=resources)), file=out, flush=True)

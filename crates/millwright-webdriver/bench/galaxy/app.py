import signal
from celery.contrib.testing.worker import start_worker
from galaxy.celery import celery_app
from galaxy_test.driver.driver_util import GalaxyTestDriver
from galaxy_test.selenium.framework import SeleniumTestCase

driver = GalaxyTestDriver()
driver.setup(SeleniumTestCase)
# Galaxy's testing broker is in-memory. The external app, not the xdist
# clients, must own the worker that processes data-fetch and metadata jobs.
with start_worker(celery_app, queues=("galaxy.internal", "galaxy.external"),
                  perform_ping_check=False, loglevel="INFO"):
    signal.pause()

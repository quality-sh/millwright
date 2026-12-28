import signal
from celery.contrib.testing.worker import start_worker
from galaxy.celery import celery_app
from galaxy_test.driver.driver_util import GalaxyTestDriver
from galaxy_test.selenium.framework import SeleniumTestCase

if __name__ == "__main__":
    driver = GalaxyTestDriver()
    driver.setup(SeleniumTestCase)
    # Galaxy's testing broker is in-memory. The external app must own its
    # worker. Its multiprocessing children import this module again.
    with start_worker(celery_app, queues=("galaxy.internal", "galaxy.external"),
                      perform_ping_check=False, loglevel="INFO"):
        signal.pause()

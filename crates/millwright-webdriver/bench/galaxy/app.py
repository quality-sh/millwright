import signal
from galaxy_test.driver.driver_util import GalaxyTestDriver
from galaxy_test.selenium.framework import SeleniumTestCase

driver = GalaxyTestDriver()
driver.setup(SeleniumTestCase)
signal.pause()

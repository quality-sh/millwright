import os
import sys
from selenium import webdriver
from selenium.webdriver.common.by import By

options = webdriver.ChromeOptions()
if os.getenv("ORACLE_BIN"):
    options.binary_location = os.environ["ORACLE_BIN"]
    options.add_argument("--headless")
    options.add_argument("--no-sandbox")
with webdriver.Remote(command_executor=sys.argv[1], options=options) as driver:
    driver.get("data:text/html,<title>Login</title><input id=user><button onclick='document.title=user.value'>Go</button>")
    assert driver.title == "Login"
    driver.find_element(By.ID, "user").send_keys("Ada")
    driver.find_element(By.TAG_NAME, "button").click()
    assert driver.title == "Ada"
    assert driver.execute_script("return document.title") == "Ada"

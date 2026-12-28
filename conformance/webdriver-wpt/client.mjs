import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require = createRequire(new URL('../../packages/millwright-webdriver/package.json', import.meta.url));
const {Builder, By} = require('selenium-webdriver');
const {Options} = require('selenium-webdriver/chrome');
const options = new Options();
if (process.env.ORACLE_BIN) {
  options.setChromeBinaryPath(process.env.ORACLE_BIN).addArguments('--headless', '--no-sandbox');
}
const driver = await new Builder().usingServer(process.argv[2]).forBrowser('chrome').setChromeOptions(options).build();
try {
  await driver.get('data:text/html,<title>Cart</title><button onclick="this.remove()">Remove</button>');
  const button = await driver.findElement(By.css('button'));
  assert.equal(await button.getText(), 'Remove');
  await button.click();
  assert.equal((await driver.findElements(By.css('button'))).length, 0);
  assert.equal(await driver.executeScript('return document.title'), 'Cart');
} finally {
  await driver.quit();
}

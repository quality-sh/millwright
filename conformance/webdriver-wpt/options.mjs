import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {once} from 'node:events';
const require = createRequire(import.meta.url);
const {Builder} = require('selenium-webdriver');
const {Options} = require('selenium-webdriver/chrome');
const options = new Options().addArguments('--lang=fr-FR').setMobileEmulation({
  deviceMetrics: {width: 360, height: 760, pixelRatio: 3, touch: true},
  userAgent: 'SeleniumMobile/1',
});
const driver = await new Builder().usingServer(process.argv[2]).forBrowser('chrome').setChromeOptions(options).build();
try {
  await driver.get('data:text/html,<meta name="viewport" content="width=device-width">');
  assert.deepEqual(await driver.executeScript('return [innerWidth,devicePixelRatio,navigator.userAgent,navigator.language]'),
    [360, 3, 'SeleniumMobile/1', 'fr-FR']);
  const socket = new WebSocket((await driver.getCapabilities()).get('se:cdp'));
  try {
    await once(socket, 'open');
    socket.send(JSON.stringify({id: 1, method: 'Runtime.evaluate', params: {expression: 'screen.height'}}));
    const [message] = await once(socket, 'message');
    assert.equal(JSON.parse(message.data).result.result.value, 760);
  } finally {
    socket.close();
  }
} finally {
  await driver.quit();
}

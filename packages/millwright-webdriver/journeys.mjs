import { startSpaServer } from '../../bench/spa-wait/spa-server.mjs';
import { Builder, By, until } from 'selenium-webdriver';
import assert from 'node:assert/strict';
import { start } from './dist/server.js';
const [mode, w, n] = process.argv.slice(2);
const site = await startSpaServer();
const wd = await start(0, mode, site.baseUrl);
async function journey(i) {
  const d = await new Builder().forBrowser('chrome').usingServer(wd.url).build();
  const css = (s) => d.findElement(By.css(s));
  const wait = (c) => d.wait(c, 30000, undefined, 80);
  const user = `eng-${i}@acme.test`,
    project = `Release-${i}`;
  try {
    await d.get(site.baseUrl + '/app');
    assert.equal(await d.getCurrentUrl(), site.baseUrl + '/login');
    assert.equal(await d.executeScript('return window.__VENDOR_LOADED && window.__APP_READY'), true);
    if (mode === 'packed')
      assert.match(await d.executeScript('return location.hostname'), /^t.+\.localhost$/);
    await css('#username').sendKeys(user);
    await css('button').click();
    await wait(until.urlIs(site.baseUrl + '/app'));
    await wait(until.elementLocated(By.css('#project-count')));
    assert.equal(await css('[data-testid=user]').getText(), user);
    const count = await css('#project-count');
    await wait(until.elementTextIs(count, '1 projects'));
    await css('#project-name').sendKeys(project);
    await css('#create-project button').click();
    await wait(until.elementTextIs(count, '2 projects'));
    assert.ok(await d.findElement(By.xpath(`//li[text()='${project}']`)).isDisplayed());
    await css('#logout').click();
    await wait(until.urlIs(site.baseUrl + '/login'));
  } finally {
    await d.quit();
  }
}
let next = 0,
  pass = 0;
const times = [];
await Promise.all(
  Array.from({ length: +w }, async () => {
    while (next < +n) {
      const i = next++,
        t = performance.now();
      try {
        await journey(i);
        pass++;
      } catch (e) {
        console.error(mode, w, i, e.message);
      }
      times.push(performance.now() - t);
    }
  }),
);
const { assetFetches } = await (await fetch(site.baseUrl + '/_stats')).json();
await wd.close();
site.server.close();
console.log(
  JSON.stringify({
    mode,
    w: +w,
    n: +n,
    pass,
    p95: Math.round(times.sort((a, b) => a - b)[Math.ceil(0.95 * n) - 1]),
    assetFetches,
  }),
);

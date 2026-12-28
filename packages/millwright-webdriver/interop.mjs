import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Builder, By, error } from 'selenium-webdriver';
import { start } from './dist/server.js';

test('Classic via Selenium JS', async (t) => {
  const site = http
    .createServer((req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => res.end('late'), 500);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end(
        `<title>Example</title><input id=q><button onclick="this.textContent=q.value">go</button>
         <a href="/next">Read more</a><input type=checkbox checked><iframe srcdoc="<b>inner</b>"></iframe>`,
      );
    })
    .listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => site.close());
  const base = `http://127.0.0.1:${site.address().port}`;
  const server = await start(0, process.env.PACK ? 'packed' : 'pool', base);
  t.after(() => server.close());
  assert.ok((await (await fetch(server.url + '/status')).json()).value.ready);
  const drivers = await Promise.all(
    [0, 1].map(() => new Builder().forBrowser('chrome').usingServer(server.url).build()),
  );
  const [d, b] = drivers;
  const sid = (await d.getSession()).getId();
  const endpoint = `${server.url}/session/${sid}`;
  try {
    // @provenance verifies: rule_mw_pack_renderers_origin_isolation
    await t.test('concurrent isolation', async () => {
      await Promise.all(
        drivers.map(async (x, i) => {
          await x.get(base);
          await x.manage().addCookie({ name: 'user', value: String(i) });
          await x.executeScript('localStorage.u=arguments[0]', i);
        }),
      );
      for (const [i, x] of drivers.entries()) {
        assert.equal((await x.manage().getCookie('user')).value, String(i));
        assert.equal(await x.executeScript('return localStorage.u'), String(i));
        assert.equal((await x.getAllWindowHandles()).length, 1);
      }
      await d.manage().deleteAllCookies();
      await assert.rejects(d.manage().getCookie('user'), error.NoSuchCookieError);
      assert.equal((await b.manage().getCookie('user')).value, '1');
      await b.manage().deleteCookie('user');
      assert.deepEqual(await b.manage().getCookies(), []);
    });
    await t.test('elements, input and script round trip', async () => {
      assert.equal(await d.getTitle(), 'Example');
      const q = await d.findElement(By.css('#q'));
      await q.sendKeys('abcd');
      assert.equal(await q.getAttribute('value'), 'abcd');
      await q.clear();
      await q.sendKeys('done');
      const btn = await d.findElement(By.xpath('//button'));
      assert.ok(await btn.isDisplayed());
      await btn.click();
      assert.equal(await btn.getText(), 'done');
      assert.equal(await (await d.executeScript('return arguments[0]', q)).getId(), await q.getId());
      assert.equal(await d.executeAsyncScript('arguments[0](42)'), 42);
      assert.equal(Buffer.from(await d.takeScreenshot(), 'base64').toString('ascii', 1, 4), 'PNG');
    });
    await t.test('locators, states, rects and basic Actions', async () => {
      const links = await d.findElements(By.partialLinkText('Read'));
      assert.equal(links.length, 1);
      assert.equal(await d.findElement(By.linkText('Read more')).getTagName(), 'a');
      assert.equal((await d.findElements(By.tagName('input'))).length, 2);
      assert.ok(await d.findElement(By.css('[type=checkbox]')).isSelected());
      const q = await d.findElement(By.id('q'));
      assert.ok(await q.isEnabled());
      assert.equal(await q.getDomAttribute('id'), 'q');
      assert.ok((await q.getRect()).width > 0);
      const raw = await fetch(`${endpoint}/element/${await q.getId()}/displayed`);
      assert.equal((await raw.json()).value, true);
      await q.clear();
      await q.click();
      await d.actions().sendKeys('abc').perform();
      await d.actions().clear();
      assert.equal(await q.getProperty('value'), 'abc');
      await d.manage().window().setRect({ width: 800, height: 600 });
      assert.equal((await d.manage().window().getRect()).width, 800);
    });
    await t.test('history and timeouts', async () => {
      await d.get(base + '/next');
      await d.navigate().back();
      assert.equal(await d.getCurrentUrl(), base + '/');
      await d.navigate().forward();
      assert.equal(await d.getCurrentUrl(), base + '/next');
      await d.manage().setTimeouts({ implicit: 250 });
      assert.equal((await d.manage().getTimeouts()).implicit, 250);
      await d.executeScript("setTimeout(()=>document.body.append(document.createElement('aside')), 50)");
      await d.findElement(By.css('aside'));
    });
    await t.test('frames and errors', async () => {
      await d.switchTo().frame(await d.findElement(By.css('iframe')));
      assert.equal(await d.findElement(By.css('b')).getText(), 'inner');
      await d.switchTo().defaultContent();
      await d.switchTo().frame(0);
      await d.switchTo().parentFrame();
      await assert.rejects(async () => await d.findElement(By.css('[')), error.InvalidSelectorError);
      await assert.rejects(async () => await d.findElement(By.css('missing')), error.NoSuchElementError);
      const old = await d.findElement(By.css('button'));
      await d.navigate().refresh();
      await assert.rejects(old.getText(), error.StaleElementReferenceError);
      await d.manage().setTimeouts({ script: 100 });
      await assert.rejects(d.executeAsyncScript(''), error.ScriptTimeoutError);
      await d.manage().setTimeouts({ pageLoad: 100 });
      await assert.rejects(d.get(base + '/slow'), error.TimeoutError);
    });
  } finally {
    await Promise.all(drivers.map((x) => x.quit()));
  }
  assert.equal(
    (await (await fetch(server.url + '/session/' + sid + '/title')).json()).value.error,
    'invalid session id',
  );
});

test('two clean sessions load one upstream HTTPS asset through the pinned proxy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'webdriver-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      join(dir, 'key'),
      '-subj',
      '/CN=fixture',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  // Only the proxy's Node upstream client trusts the fixture, not Chromium.
  const previous = tls.getCACertificates();
  tls.setDefaultCACertificates([...previous, cert.toString()]);
  t.after(() => tls.setDefaultCACertificates(previous));
  let fetches = 0;
  const site = https
    .createServer({ key: readFileSync(join(dir, 'key')), cert }, (req, res) => {
      if (req.url === '/test.js') {
        fetches++;
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'public,max-age=3600,immutable',
        });
        res.end('document.title="loaded"');
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<script src="/test.js"></script>');
      }
    })
    .listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => site.close());
  const base = `https://127.0.0.1:${site.address().port}`;
  process.env.MILLWRIGHT_HTTPS_CACHE_ORIGIN = base;
  t.after(() => {
    delete process.env.MILLWRIGHT_HTTPS_CACHE_ORIGIN;
  });
  const wd = await start(0, 'pool');
  t.after(() => wd.close());
  for (let i = 0; i < 2; i++) {
    const d = await new Builder().forBrowser('chrome').usingServer(wd.url).build();
    try {
      await d.get(base);
      assert.equal(await d.getTitle(), 'loaded');
    } finally {
      await d.quit();
    }
  }
  assert.equal(fetches, 1);
});

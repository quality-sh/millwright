const assert = require('node:assert/strict');
const mw = process.argv[2] === 'mw';
if (mw) {
  process.env.MILLWRIGHT_LAZY_PAINT = '1';
  require('../../../packages/millwright/src/patchLoader.js');
}
const { chromium, expect } = require('@playwright/test');
(async () => {
  const { startSpaServer } = await import('../../spa-wait/spa-server.mjs');
  const browser = await chromium.launch({
    executablePath: process.env.SHELL_PATH,
    args: mw ? ['--enable-begin-frame-control','--run-all-compositor-stages-before-draw','--disable-threaded-animation'] : []
  });
  const { server, baseUrl } = await startSpaServer(0);
  try {
    const p = await browser.newPage();
    const raw = p._connection.toImpl(p).delegate._mainFrameSession._client._connection;
    const send = raw._rawSend.bind(raw);
    let counts = {};
    raw._rawSend = (session, method, params) => {
      counts[method] = (counts[method] || 0) + 1;
      return send(session, method, params);
    };
    const cdp = await browser.newBrowserCDPSession();
    const cpu = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo.reduce((n,x) => n + x.cpuTime,0);
    const log = data => console.log(JSON.stringify({mw, smart: process.env.MILLWRIGHT_SMART_WAIT === '1',...data}));
    await p.addInitScript(() => new MutationObserver(() => {
      const status = document.querySelector('#project-count')?.textContent;
      if (status && status !== window.last) {
        window.last = status;
        window.readyAt = Date.now();
      }
    }).observe(document,{childList:true, subtree:true, characterData:true}));
    await p.goto(baseUrl+'/app');
    await p.getByLabel('Email').fill('test@example.org');
    await p.getByText('Continue').click();
    await p.waitForURL('**/app');
    async function measure(label, fn) {
      const start = Date.now();
      await fn();
      const end = Date.now();
      const tail = end - await p.evaluate(() => window.readyAt);
      log({label,ms:end-start,tail});
      return tail;
    }
    const status = p.getByRole('status');
    await measure('load',()=>expect(status).toHaveText('1 projects'));
    await p.getByLabel('Project name').fill('probe');
    await p.getByText('Add Project').click();
    await measure('refresh',()=>expect(status).toHaveText('2 projects'));
    await p.setContent('<main></main>');
    for (const parked of ['network','expect']) {
      const c = await cpu(), node = process.cpuUsage(), start = Date.now();
      counts = {};
      if (parked === 'network')
        await p.waitForResponse('**/never',{timeout:2500}).catch(e=>assert.equal(e.name,'TimeoutError'));
      else
        await assert.rejects(expect(p.locator('aside')).toBeVisible({timeout:2600}),/Timeout|timed out/i);
      const ms = Date.now()-start, used = process.cpuUsage(node), commands = counts;
      counts = {};
      log({parked,ms,commands,nodeMs:(used.user+used.system)/1000,chromeMs:Math.round(1000*((await cpu())-c))});
    }
    const tails = [];
    for (const label of ['visible','waitFor','click','fill']) {
      await p.evaluate(()=> {
        document.body.innerHTML = '';
        setTimeout(()=> {
          document.body.innerHTML='<input>';
          window.readyAt=Date.now();
        },410);
      });
      const l = p.locator('input');
      tails.push(await measure(label,()=>label==='visible'?expect(l).toBeVisible():label==='fill'?l.fill('ok'):l[label]()));
    }
    if (process.env.MILLWRIGHT_SMART_WAIT === '1')
      assert.ok(tails.every(n=>n<200), JSON.stringify(tails));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});

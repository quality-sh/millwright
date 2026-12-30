import { test, expect } from '@playwright/test';
import { PNG } from 'pngjs';

test.use({ launchOptions: { args: ['--enable-automation'] } });

// @provenance verification: examples
// @provenance rule: rule_mw_render_capture
test('lazy paint captures fresh grid surfaces', async ({ browser }) => {
  const session = await browser.newBrowserCDPSession();
  const { arguments: args } = await session.send('Browser.getBrowserCommandLine');
  await session.detach();
  expect(args).toContain('--remote-debugging-pipe=cbor');
  expect(args).toContain('--enable-begin-frame-control');
  for (let i = 0; i < 4; i++) {
    const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
    try {
      await page.setContent(`<style>body{margin:0;display:grid;grid-template-columns:1fr 1fr;height:100vh}</style>
        <div style="background:rgb(${40*i},128,255)"></div><div style="background:red"></div>`);
      const { data } = PNG.sync.read(await page.screenshot());
      expect([...data.subarray(0, 4)]).toEqual([40*i, 128, 255, 255]);
      expect([...data.subarray(400, 404)]).toEqual([255, 0, 0, 255]);
    } finally {
      await page.close();
    }
  }
});

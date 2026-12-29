// @provenance verifies: rule_mw_render_geometry
// @provenance verifies: rule_mw_render_input
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

test('stock rendering, input and recording', async ({ browser }, info) => {
  expect(browser.version()).toBe('151.0.7922.34');
  const context = await browser.newContext({ viewport: { width: 400, height: 300 }, recordVideo: { dir: info.outputDir } });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  await page.setContent(`<style>body{margin:0;height:2500px;background:white}div{width:111px;height:100px;background:#abc}</style><div></div><input>`);
  const shot = await page.screenshot();
  const reference = path.join(__dirname, 'reference.png');
  if (process.env.MW_REFERENCE) fs.writeFileSync(reference, shot);
  expect(shot.equals(fs.readFileSync(reference))).toBe(true);
  await expect(page).toHaveScreenshot('page.png', { maxDiffPixels: 0, threshold: 0 });
  expect(await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    gl.clearColor(1,0,1,1); gl.clear(gl.COLOR_BUFFER_BIT);
    const pixel = new Uint8Array(4);
    gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
    return [...pixel];
  })).toEqual([255,0,255,255]);
  const cdp = await context.newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'div' });
  await page.evaluate(() => {
    const div = document.querySelector('div');
    new ResizeObserver(() => requestAnimationFrame(() => div.style.width='160px')).observe(div);
    document.querySelector('input').onfocus = () => window.focusWidth = div.offsetWidth;
  });
  if (process.env.MW_REFERENCE) await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.locator('input').focus();
  expect(await page.evaluate(() => window.focusWidth)).toBe(160);
  expect((await cdp.send('DOM.getBoxModel', { nodeId })).model.width).toBe(160);
  await page.mouse.wheel(0, 300);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  await cdp.detach();
  const video = page.video();
  const trace = info.outputPath('trace.zip');
  await context.tracing.stop({ path: trace });
  await context.close();
  expect(fs.statSync(trace).size).toBeGreaterThan(1000);
  await video.saveAs(info.outputPath('video.webm'));
  expect(fs.statSync(info.outputPath('video.webm')).size).toBeGreaterThan(1000);
});

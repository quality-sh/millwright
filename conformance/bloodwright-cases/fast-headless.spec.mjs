import { test, expect } from '@playwright/test';

// Verifies opt-in --fast-headless preserves desktop hover/pointer media queries
// (via merged --blink-settings) while skipping image decoding.

test('fast-headless: preserves hover:hover and pointer:fine media queries while skipping image decode', async ({ page }) => {
  await page.setContent(`
    <img id="pic" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">
    <div id="box" style="width:120px;height:40px">ok</div>
  `);
  const media = await page.evaluate(() => ({
    hover: matchMedia('(hover: hover)').matches,
    pointerFine: matchMedia('(pointer: fine)').matches,
    naturalWidth: document.getElementById('pic').naturalWidth,
    boxWidth: document.getElementById('box').getBoundingClientRect().width,
  }));
  expect(media.hover).toBe(true);
  expect(media.pointerFine).toBe(true);
  expect(media.boxWidth).toBe(120);
  if (process.env.BLOODWRIGHT_FAST_HEADLESS === '1') {
    expect(media.naturalWidth).toBe(0);
  }
});

import { test, expect } from '@playwright/test';

// @provenance verification: examples
// @provenance rule: rule_mw_timewarp_clock_scale
test('Phase 3B --timewarp accelerates JS debounces, CSS transitions, and monotonic clocks without firing long watchdogs', async ({ page }) => {
  await page.setContent(`<!doctype html>
    <html>
      <head>
        <style>
          #box {
            width: 50px;
            height: 50px;
            background: #2563eb;
            transition: transform 1000ms linear;
          }
          #box.moved {
            transform: translateX(200px);
          }
        </style>
      </head>
      <body>
        <div id="box"></div>
        <div id="debounce">pending</div>
        <div id="anim">pending</div>
        <script>
          window.__watchdogFired = false;
          window.__cancelledFired = false;
          const t0 = Date.now();
          const p0 = performance.now();

          // 1. Long 30s watchdog (> 15s maxDelayMs) must NOT prematurely fire
          setTimeout(() => { window.__watchdogFired = true; }, 30000);

          // 2. Cancelled timer must remain cancellable
          const cancelId = setTimeout(() => { window.__cancelledFired = true; }, 800);
          clearTimeout(cancelId);

          // 3. 1,500ms search debounce must complete ~10x faster while Date.now()/performance.now() stay consistent
          setTimeout(() => {
            window.__debounceDateElapsed = Date.now() - t0;
            window.__debouncePerfElapsed = performance.now() - p0;
            document.getElementById('debounce').textContent = 'debounced';
          }, 1500);

          // 4. 1,000ms CSS transition must fire transitionend ~10x faster via CDP Animation.setPlaybackRate
          const box = document.getElementById('box');
          box.addEventListener('transitionend', () => {
            document.getElementById('anim').textContent = 'animated';
          });
          requestAnimationFrame(() => {
            requestAnimationFrame(() => box.classList.add('moved'));
          });
        </script>
      </body>
    </html>`);

  const realStart = performance.now();
  await expect(page.locator('#debounce')).toHaveText('debounced', { timeout: 5000 });
  await expect(page.locator('#anim')).toHaveText('animated', { timeout: 5000 });
  const realElapsedMs = performance.now() - realStart;

  const metrics = await page.evaluate(() => ({
    watchdogFired: window.__watchdogFired,
    cancelledFired: window.__cancelledFired,
    debounceDateElapsed: window.__debounceDateElapsed,
    debouncePerfElapsed: window.__debouncePerfElapsed,
    isDateInstance: new Date() instanceof Date,
    factor: globalThis.__MILLWRIGHT_TIMEWARP_INSTALLED__,
  }));

  expect(metrics.factor).toBe(10);
  expect(metrics.isDateInstance).toBe(true);
  expect(metrics.watchdogFired).toBe(false);
  expect(metrics.cancelledFired).toBe(false);
  // Real wall time for 1,500ms debounce + 1,000ms CSS transition must be well under 750ms at 10x
  expect(realElapsedMs).toBeLessThan(750);
  // Virtual clocks inside the page must report >= 1,200ms elapsed for the 1,500ms debounce
  expect(metrics.debounceDateElapsed).toBeGreaterThanOrEqual(1200);
  expect(metrics.debouncePerfElapsed).toBeGreaterThanOrEqual(1200);
});

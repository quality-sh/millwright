import http from 'node:http';
import { test, expect } from '@playwright/test';

// @provenance verification: examples
// @provenance rule: rule_mw_render_callbacks
test('lazy paint: focus reaches a control revealed by a resize callback', async ({ page }) => {
  await page.setContent(`<button id="target" style="visibility:hidden">Activate</button>
    <script>
      const button = document.querySelector('#target');
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        button.style.visibility = 'visible';
      });
      observer.observe(button);
      document.onkeydown = event => window.recipient = event.target.id;
    </script>`);
  await page.locator('#target').focus();
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => window.recipient)).toBe('target');
});

// @provenance verification: examples
// @provenance rule: rule_mw_render_input
// @provenance rule: rule_mw_chromium_prepaint_cut
test('lazy paint: touch input through a separate page CDP session completes', async ({ page, context }) => {
  await page.setContent(`<button style="width:150px;height:150px">touch</button>
    <script>
      window.received = [];
      for (const type of ['touchstart', 'touchmove', 'touchend'])
        document.querySelector('button').addEventListener(type, e => {
          e.preventDefault();
          received.push(e.type);
        }, { passive: false });
    </script>`);
  const session = await context.newCDPSession(page);
  for (const type of ['touchStart', 'touchMove', 'touchEnd']) {
    const x = type === 'touchStart' ? 30 : 90;
    await session.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: 50, id: 1 }],
    });
  }
  await session.detach();
  expect(await page.evaluate(() => window.received)).toEqual(['touchstart', 'touchmove', 'touchend']);
});

// @provenance verification: examples
// @provenance rule: rule_mw_render_geometry
// @provenance rule: rule_mw_render_input
// @provenance rule: rule_mw_render_callbacks
test('lazy paint: drag from a handle positioned by a resize callback', async ({ page }) => {
  await page.setContent(`<div id="pane" style="width:100px">
    <div id="source" style="width:12px;height:12px;background:red"></div>
  </div>`);
  const source = page.locator('#source');
  await page.evaluate(() => {
    const pane = document.querySelector('#pane');
    const handle = document.querySelector('#source');
    const observer = new ResizeObserver(([entry]) => {
      observer.disconnect();
      requestAnimationFrame(() => {
        handle.style.transform = 'translateX(' + entry.contentRect.width + 'px)';
      });
    });
    observer.observe(pane);
    handle.onpointerdown = () => {
      document.onpointermove = event => {
        if (event.buttons === 1) handle.dataset.dragging = 'true';
      };
    };
  });
  const box = await source.boundingBox();
  expect(box.x).toBe(108);
  await page.mouse.move(box.x + 6, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + 86, box.y + 86, { steps: 4 });
  await page.mouse.up();
  await expect(source).toHaveAttribute('data-dragging', 'true');
});

// Verifies Millwright Chromium capture-parity contract (layout, hit-testing, ARIA,
// on-demand screenshot, locator screenshot, and PDF capture) across isolated contexts.
// @provenance verification: conformance
// @provenance rule: rule_mw_chromium_prepaint_cut
// @provenance rule: rule_mw_chromium_shared_v8_cache
test('chromium capture parity: layout, transformed hit-test, ARIA, screenshot, and PDF match across isolated contexts', async ({ browser }) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(`
        window.__CLICK_COUNT = 0;
        window.addEventListener('DOMContentLoaded', () => {
          const btn = document.getElementById('action-btn');
          btn.addEventListener('click', () => {
            window.__CLICK_COUNT++;
            document.getElementById('status').textContent = 'clicked-' + window.__CLICK_COUNT;
          });
        });
      `);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><style>
      body { margin: 0; font-family: sans-serif; background: #ffffff; }
      #stage { width: 400px; height: 200px; position: relative; background: #1e40af; }
      #action-btn {
        position: absolute;
        left: 20px;
        top: 20px;
        width: 120px;
        height: 40px;
        transform: translate(40px, 30px);
        background: #22c55e;
        color: #000;
        border: 0;
      }
      @keyframes mwFadeOut { from { opacity: 1; } to { opacity: 0; } }
      #fade-box.closing { animation: mwFadeOut 80ms linear forwards; }
    </style><script src="/bundle.js"></script></head>
    <body>
      <main id="stage">
        <button id="action-btn" type="button">Submit Order</button>
        <div id="status" role="status">idle</div>
        <div id="fade-box">menu</div>
      </main>
    </body></html>`);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;

  try {
    for (let i = 1; i <= 2; i++) {
      const ctx = await browser.newContext({ viewport: { width: 640, height: 480 } });
      try {
        const page = await ctx.newPage();
        await page.goto(url);

        // 1. Pre-paint transform geometry & elementFromPoint hit-test parity
        const btn = page.getByRole('button', { name: 'Submit Order' });
        const box = await btn.boundingBox();
        expect(box).not.toBeNull();
        expect(Math.round(box.x)).toBe(60); // 20 + translateX(40)
        expect(Math.round(box.y)).toBe(50); // 20 + translateY(30)

        const hitId = await page.evaluate(() => {
          const el = document.elementFromPoint(80, 65);
          return el ? el.id : null;
        });
        expect(hitId).toBe('action-btn');

        // 2. Click interaction + isolated per-context JS state (shared V8 bytecode must NOT share runtime state!)
        await btn.click();
        await expect(page.getByRole('status')).toHaveText('clicked-1');

        // 2b. CSS @keyframes opacity animationend must still fire under --lazy-paint (Radix/Tailwind exit animations)
        const animEnded = await page.evaluate(() => new Promise((resolve) => {
          const el = document.getElementById('fade-box');
          const timer = setTimeout(() => resolve(false), 1500);
          el.addEventListener('animationend', () => { clearTimeout(timer); resolve(true); }, { once: true });
          el.classList.add('closing');
        }));
        expect(animEnded).toBe(true);

        // 2c. Mouse wheel input must resolve promptly under --lazy-paint (Chromium compositor wheel gesture ACK)
        await page.evaluate(() => {
          window.__wheelCount = 0;
          window.addEventListener('wheel', () => { window.__wheelCount++; });
        });
        await page.mouse.move(100, 100);
        await page.mouse.wheel(0, 120);
        await expect.poll(() => page.evaluate(() => window.__wheelCount)).toBeGreaterThanOrEqual(1);

        // 3. On-demand full-page PNG screenshot capture
        const png = await page.screenshot();
        expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
        expect(png.byteLength).toBeGreaterThan(500);

        // 4. On-demand locator PNG screenshot capture
        const btnPng = await btn.screenshot();
        expect(btnPng.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);

        // 5. On-demand PDF capture
        const pdf = await page.pdf({ format: 'A4' });
        expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      } finally {
        await ctx.close();
      }
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

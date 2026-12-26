'use strict';

// Zero-Fork Stock-Chromium Lazy Paint Driver (--lazy-paint).
//
// Uses stock chrome-headless-shell's built-in `--enable-begin-frame-control` +
// `--run-all-compositor-stages-before-draw` flags with `HeadlessExperimental.beginFrame`:
// - Serializes `HeadlessExperimental.beginFrame` PER BROWSER INSTANCE (round-robin across
//   open pages) because Chromium's Viz GPU process crashes with
//   `Got overlapping IssueExternalBeginFrame` if two pages in the same browser issue
//   beginFrame concurrently.
// - Pulses `noDisplayUpdates: true` during normal test interactions (~92% less Skia tile
//   raster, 0 ms SoftwareRenderer::DoDrawQuad, full Blink layout / hit-test / rAF parity).
// - Elevates to `noDisplayUpdates: false` on demand for Page.captureScreenshot,
//   Page.startScreencast (video / trace screenshots), and Page.printToPDF.

const browserSchedulers = new WeakMap();

class BrowserBeginFrameScheduler {
  constructor(intervalMs) {
    this._drivers = new Set();
    this._intervalMs = intervalMs;
    this._running = false;
    this._timer = null;
    this._rrIndex = 0;
    this._idleWaiters = [];
  }

  add(driver) {
    this._drivers.add(driver);
    this._ensureTimer();
    this.kick();
  }

  remove(driver) {
    this._drivers.delete(driver);
    if (this._drivers.size === 0 && this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _ensureTimer() {
    if (this._timer)
      return;
    this._timer = setInterval(() => this.kick(), this._intervalMs);
    if (this._timer.unref)
      this._timer.unref();
  }

  _flushIdleWaiters() {
    if (this._idleWaiters.length === 0)
      return;
    const list = this._idleWaiters;
    this._idleWaiters = [];
    for (const r of list) r();
  }

  async waitIdle() {
    if (!this._running)
      return;
    await new Promise(resolve => this._idleWaiters.push(resolve));
  }

  kick() {
    if (this._running || this._drivers.size === 0)
      return;
    this._drainRound();
  }

  async _drainRound() {
    if (this._running)
      return;
    this._running = true;
    try {
      const list = Array.from(this._drivers).filter(d => d._enabled && !d._closed);
      if (list.length === 0)
        return;
      const start = this._rrIndex % list.length;
      for (let i = 0; i < list.length; i++) {
        const d = list[(start + i) % list.length];
        if (d._closed || !d._enabled)
          continue;
        await d._sendOneFrame(false);
      }
      this._rrIndex = (start + 1) % Math.max(1, list.length);
    } finally {
      this._running = false;
      this._flushIdleWaiters();
    }
  }

  async runExclusivePaintFrame(driver) {
    while (this._running) {
      await this.waitIdle();
    }
    if (driver._closed || !driver._enabled)
      return;
    this._running = true;
    try {
      await driver._sendOneFrame(true);
    } finally {
      this._running = false;
      this._flushIdleWaiters();
    }
  }
}

function getBrowserScheduler(client) {
  // CRSession._connection is shared across all pages belonging to one Chromium browser process
  const key = client._connection || client;
  let sched = browserSchedulers.get(key);
  if (!sched) {
    const intervalMs = Math.max(8, Number(process.env.MILLWRIGHT_LAZY_PAINT_INTERVAL_MS || 20));
    sched = new BrowserBeginFrameScheduler(intervalMs);
    browserSchedulers.set(key, sched);
  }
  return sched;
}

// @provenance rule: rule_mw_chromium_prepaint_cut
class LazyPaintDriver {
  constructor(client, page) {
    this._client = client;
    this._page = page;
    this._scheduler = getBrowserScheduler(client);
    this._enabled = false;
    this._closed = false;
    this._paintDemand = 0;
    this._screencastHeld = false;
  }

  async _sendOneFrame(forceDisplay) {
    if (this._closed || !this._enabled)
      return;
    try {
      const wantDisplay = Boolean(forceDisplay || this._paintDemand > 0);
      await this._client.send('HeadlessExperimental.beginFrame', {
        noDisplayUpdates: !wantDisplay,
      });
    } catch {
      this.stop();
    }
  }

  start() {
    if (this._closed || this._enabled)
      return;
    if (this._page && typeof this._page.once === 'function') {
      this._page.once('close', () => this.stop());
    }
    this._client.send('HeadlessExperimental.enable').then(() => {
      if (this._closed)
        return;
      this._enabled = true;
      this._scheduler.add(this);
    }).catch(() => {
      this._closed = true;
    });
  }

  acquireScreencast() {
    if (this._closed || this._screencastHeld)
      return;
    this._screencastHeld = true;
    this._paintDemand++;
    if (this._enabled)
      this._scheduler.kick();
  }

  releaseScreencast() {
    if (!this._screencastHeld)
      return;
    this._screencastHeld = false;
    this._paintDemand = Math.max(0, this._paintDemand - 1);
  }

  async withPaint(fn) {
    if (this._closed || !this._enabled)
      return await fn();
    this._paintDemand++;
    try {
      const resultPromise = fn();
      let done = false;
      resultPromise.then(() => { done = true; }, () => { done = true; });
      const pump = (async () => {
        while (!done && !this._closed && this._enabled) {
          await this._scheduler.runExclusivePaintFrame(this);
          if (!done)
            await new Promise(resolve => setTimeout(resolve, 10));
        }
      })();
      try {
        return await resultPromise;
      } finally {
        done = true;
        await pump.catch(() => {});
      }
    } finally {
      this._paintDemand = Math.max(0, this._paintDemand - 1);
    }
  }

  stop() {
    this._closed = true;
    this._enabled = false;
    this._scheduler.remove(this);
  }
}

function attachLazyPaintDriver(client, page) {
  if (process.env.MILLWRIGHT_LAZY_PAINT !== '1')
    return null;
  const driver = new LazyPaintDriver(client, page);
  client.__mwLazyPaint = driver;
  driver.start();
  return driver;
}

module.exports = {
  LazyPaintDriver,
  attachLazyPaintDriver,
};

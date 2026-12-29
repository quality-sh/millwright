type CommandParams = { type?: string; [key: string]: unknown };
interface Session {
  _connection?: object;
  __mwLazyPaint?: LazyPaintDriver;
  send(method: string, params?: CommandParams): Promise<{ hasDamage?: boolean }>;
  on(event: string, callback: () => void): void;
}
interface PaintPage {
  mainFrame(): { utilityContext(): Promise<{ evaluate<T>(fn: () => Promise<T>): Promise<T> }> };
  once(event: 'close', callback: () => void): void;
}

// Zero-Fork Stock-Chromium Lazy Paint Driver (--lazy-paint).
//
// Uses stock chrome-headless-shell's built-in `--enable-begin-frame-control` +
// `--run-all-compositor-stages-before-draw` flags with `HeadlessExperimental.beginFrame`:
// - Serializes `HeadlessExperimental.beginFrame` PER BROWSER INSTANCE (round-robin across
//   open pages) because Chromium's Viz GPU process crashes with
//   `Got overlapping IssueExternalBeginFrame` if two pages in the same browser issue
//   beginFrame concurrently.
// - Damage-adaptive & activity-driven pacing: ticks quickly (default 12ms) while a page has
//   active CDP commands or pending visual damage, and backs off (120ms) while a page is idle
//   waiting on network/API I/O to eliminate wasted CDP chatter.
// - Pulses `noDisplayUpdates: true` during normal test interactions (~92% less Skia tile
//   raster, 0 ms SoftwareRenderer::DoDrawQuad, full Blink layout / hit-test / rAF parity).
// - Elevates to `noDisplayUpdates: false` on demand for Page.captureScreenshot,
//   Page.startScreencast (video / trace screenshots), and Page.printToPDF.

const browserSchedulers = new WeakMap<object, BrowserBeginFrameScheduler>();

class BrowserBeginFrameScheduler {
  _drivers;
  _activeIntervalMs;
  _idleIntervalMs;
  _running;
  _timer: NodeJS.Timeout | null;
  _rrIndex;
  _idleWaiters: (() => void)[];

  constructor(activeIntervalMs: number, idleIntervalMs: number) {
    this._drivers = new Set<LazyPaintDriver>();
    this._activeIntervalMs = activeIntervalMs;
    this._idleIntervalMs = idleIntervalMs;
    this._running = false;
    this._timer = null;
    this._rrIndex = 0;
    this._idleWaiters = [];
  }

  add(driver: LazyPaintDriver) {
    this._drivers.add(driver);
    this._ensureTimer();
    this.kick();
  }

  remove(driver: LazyPaintDriver) {
    this._drivers.delete(driver);
    if (this._drivers.size === 0 && this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _ensureTimer() {
    if (this._timer)
      return;
    this._timer = setInterval(() => this.kick(), this._activeIntervalMs);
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
    await new Promise<void>(resolve => this._idleWaiters.push(resolve));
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
      const now = Date.now();
      const list = Array.from(this._drivers).filter(d => d._enabled && !d._closed && d._isDue(now, this._activeIntervalMs, this._idleIntervalMs));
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

  async runExclusiveFrame(driver: LazyPaintDriver, forceDisplay: boolean) {
    while (this._running) {
      await this.waitIdle();
    }
    if (driver._closed || !driver._enabled)
      return;
    this._running = true;
    try {
      await driver._sendOneFrame(forceDisplay);
    } finally {
      this._running = false;
      this._flushIdleWaiters();
    }
  }
}

function getBrowserScheduler(client: Session) {
  const key = client._connection || client;
  let sched = browserSchedulers.get(key);
  if (!sched) {
    // Keep idle cadence fast (32ms ~ 30Hz) so Playwright's 2-rAF click stability checks
    // and framework hydration never stall waiting for an external BeginFrame tick.
    const activeMs = Math.max(8, Number(process.env.MILLWRIGHT_LAZY_PAINT_INTERVAL_MS || 10));
    const idleMs = Math.max(activeMs, Number(process.env.MILLWRIGHT_LAZY_PAINT_IDLE_MS || 32));
    sched = new BrowserBeginFrameScheduler(activeMs, idleMs);
    browserSchedulers.set(key, sched);
  }
  return sched;
}

const COMPOSITOR_COMMIT_INPUT_METHODS = new Set([
  'Input.dispatchTouchEvent',
  'Input.emulateTouchFromMouseEvent',
]);

function requiresCompositorCommit(method: string, params?: CommandParams) {
  if (typeof method !== 'string')
    return false;
  if (COMPOSITOR_COMMIT_INPUT_METHODS.has(method))
    return true;
  if (method === 'Input.dispatchMouseEvent' && params && params.type === 'mouseWheel')
    return true;
  return false;
}

// @provenance rule: rule_mw_chromium_prepaint_cut
class LazyPaintDriver {
  _client;
  _page;
  _scheduler;
  _enabled;
  _closed;
  _paintDemand;
  _screencastHeld;
  _idleStreak;
  _lastFrameAt;
  _lastActivityAt;
  _origSend: Session['send'] | null;

  constructor(client: Session, page: PaintPage) {
    this._client = client;
    this._page = page;
    this._scheduler = getBrowserScheduler(client);
    this._enabled = false;
    this._closed = false;
    this._paintDemand = 0;
    this._screencastHeld = false;
    this._idleStreak = 0;
    this._lastFrameAt = 0;
    this._lastActivityAt = Date.now();
    this._origSend = null;
  }

  noteActivity() {
    this._lastActivityAt = Date.now();
    this._idleStreak = 0;
  }

  _isDue(now: number, activeMs: number, idleMs: number) {
    if (this._paintDemand > 0)
      return (now - this._lastFrameAt) >= activeMs;
    const recentlyActive = (now - this._lastActivityAt) < 500;
    const interval = (recentlyActive || this._idleStreak < 5) ? activeMs : idleMs;
    return (now - this._lastFrameAt) >= interval;
  }

  async _sendOneFrame(forceDisplay: boolean) {
    if (this._closed || !this._enabled)
      return;
    this._lastFrameAt = Date.now();
    try {
      const wantDisplay = Boolean(forceDisplay || this._paintDemand > 0);
      const sendFn = this._origSend || this._client.send.bind(this._client);
      const res = await sendFn('HeadlessExperimental.beginFrame', {
        noDisplayUpdates: !wantDisplay,
      });
      if (res && res.hasDamage)
        this._idleStreak = 0;
      else
        this._idleStreak++;
    } catch {
      this.stop();
    }
  }

  // @provenance rule: rule_mw_render_geometry
  // @provenance rule: rule_mw_render_callbacks
  // @provenance rule: rule_mw_render_input
  async _flushGeometry() {
    // ResizeObserver runs after animation callbacks. A layout adjustment it
    // schedules with requestAnimationFrame therefore needs the following frame.
    // Do this before Playwright reads coordinates, never after the mouse moves.
    // A BeginFrame acknowledgement doesn't guarantee a renderer animation
    // tick. Observe both ticks in Playwright's isolated world, so page scripts
    // and mocked clocks cannot replace the frame callback.
    const utility = await this._page.mainFrame().utilityContext();
    await this.withPaint(() => utility.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    })));
  }

  // Explicit context.newCDPSession(page) channels have their own send path.
  // Share the page's existing frame scheduler; never drive a second frame loop.
  wrapSession(client: Session) {
    const orig = client.send.bind(client);
    client.send = (method, params) => {
      if (typeof method === 'string' && !method.startsWith('HeadlessExperimental.')) {
        this.noteActivity();
        if (method === 'DOM.getBoxModel' && this._enabled && !this._closed)
          return this._flushGeometry().then(() => orig(method, params));
        if (requiresCompositorCommit(method, params))
          return this.withPaint(() => orig(method, params));
      }
      return orig(method, params);
    };
    return orig;
  }

  start() {
    if (this._closed || this._enabled)
      return;
    if (this._page && typeof this._page.once === 'function') {
      this._page.once('close', () => this.stop());
    }
    // Wrap client.send lightly to wake adaptive pacing on any page-level CDP activity,
    // and elevate to withPaint() for wheel/touch input events whose Chromium compositor
    // gesture queues require a display commit ACK before resolving.
    if (typeof this._client.send === 'function' && !this._origSend)
      this._origSend = this.wrapSession(this._client);
    // Also wake immediately on browser-pushed navigation/network/DOM events so hydration
    // and requestAnimationFrame ticks never wait on idle backoff after server responses.
    if (typeof this._client.on === 'function') {
      const wake = () => this.noteActivity();
      for (const evt of [
        'Page.frameNavigated',
        'Page.domContentEventFired',
        'Page.loadEventFired',
        'Network.loadingFinished',
        'Runtime.executionContextCreated',
      ]) {
        this._client.on(evt, wake);
      }
    }
    const sendFn = this._origSend || this._client.send.bind(this._client);
    sendFn('HeadlessExperimental.enable').then(() => {
      if (this._closed)
        return;
      this._enabled = true;
      this.noteActivity();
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
    this.noteActivity();
    if (this._enabled)
      this._scheduler.kick();
  }

  releaseScreencast() {
    if (!this._screencastHeld)
      return;
    this._screencastHeld = false;
    this._paintDemand = Math.max(0, this._paintDemand - 1);
  }

  // @provenance rule: rule_mw_render_capture
  async withPaint<T>(fn: () => Promise<T>) {
    if (this._closed || !this._enabled)
      return await fn();
    this._paintDemand++;
    this.noteActivity();
    try {
      const resultPromise = fn();
      let done = false;
      resultPromise.then(() => { done = true; }, () => { done = true; });
      const pump = (async () => {
        while (!done && !this._closed && this._enabled) {
          await this._scheduler.runExclusiveFrame(this, true);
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

function attachLazyPaintDriver(client: Session, page: PaintPage) {
  if (process.env.MILLWRIGHT_LAZY_PAINT !== '1')
    return null;
  const driver = new LazyPaintDriver(client, page);
  client.__mwLazyPaint = driver;
  driver.start();
  return driver;
}

export {
  LazyPaintDriver,
  attachLazyPaintDriver,
};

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

// Chromium Viz rejects overlapping BeginFrame calls even across pages in one browser.
const browserSchedulers = new WeakMap<object, BrowserBeginFrameScheduler>();

class BrowserBeginFrameScheduler {
  private readonly _drivers = new Set<LazyPaintDriver>();
  private _running = false;
  private _timer: NodeJS.Timeout | null = null;
  private _rrIndex = 0;
  private _idleWaiters: (() => void)[] = [];
  constructor(
    private readonly _activeIntervalMs: number,
    private readonly _idleIntervalMs: number,
  ) {}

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
    if (this._timer) {
      return;
    }
    this._timer = setInterval(() => this.kick(), this._activeIntervalMs);
    if (this._timer.unref) {
      this._timer.unref();
    }
  }

  _flushIdleWaiters() {
    if (this._idleWaiters.length === 0) {
      return;
    }
    const list = this._idleWaiters;
    this._idleWaiters = [];
    for (const r of list) {
      r();
    }
  }

  async waitIdle() {
    if (!this._running) {
      return;
    }
    await new Promise<void>((resolve) => this._idleWaiters.push(resolve));
  }

  kick() {
    if (this._running || this._drivers.size === 0) {
      return;
    }
    void this._drainRound();
  }

  async _drainRound() {
    if (this._running) {
      return;
    }
    this._running = true;
    try {
      const now = Date.now();
      const list = [];
      for (const driver of this._drivers) {
        if (driver.active && driver._isDue(now, this._activeIntervalMs, this._idleIntervalMs)) {
          list.push(driver);
        }
      }
      if (list.length === 0) {
        return;
      }
      const start = this._rrIndex % list.length;
      for (let i = 0; i < list.length; i++) {
        await list[(start + i) % list.length]._sendOneFrame(false);
      }
      this._rrIndex = (start + 1) % list.length;
    } finally {
      this._running = false;
      this._flushIdleWaiters();
    }
  }

  async runExclusiveFrame(driver: LazyPaintDriver, forceDisplay: boolean) {
    while (this._running) {
      await this.waitIdle();
    }
    if (!driver.active) {
      return;
    }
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
    const activeMs = Math.max(8, Number(process.env.MILLWRIGHT_LAZY_PAINT_INTERVAL_MS || 10));
    const idleMs = Math.max(activeMs, Number(process.env.MILLWRIGHT_LAZY_PAINT_IDLE_MS || 32));
    sched = new BrowserBeginFrameScheduler(activeMs, idleMs);
    browserSchedulers.set(key, sched);
  }
  return sched;
}

const COMPOSITOR_COMMIT_INPUT_METHODS = new Set(['Input.dispatchTouchEvent', 'Input.emulateTouchFromMouseEvent']);

function requiresCompositorCommit(method: string, params?: CommandParams) {
  return (
    COMPOSITOR_COMMIT_INPUT_METHODS.has(method) ||
    (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseWheel')
  );
}

// @provenance rule: rule_mw_chromium_prepaint_cut
class LazyPaintDriver {
  get active() {
    return this._enabled && !this._closed;
  }
  private readonly _scheduler: BrowserBeginFrameScheduler;
  private _origSend: Session['send'] | null = null;
  private _enabled = false;
  private _closed = false;
  private _paintDemand = 0;
  private _screencastHeld = false;
  private _idleStreak = 0;
  private _lastFrameAt = 0;
  private _lastActivityAt = Date.now();
  constructor(
    private readonly _client: Session,
    private readonly _page: PaintPage,
  ) {
    this._scheduler = getBrowserScheduler(_client);
  }

  noteActivity() {
    this._lastActivityAt = Date.now();
    this._idleStreak = 0;
  }

  _isDue(now: number, activeMs: number, idleMs: number) {
    if (this._paintDemand > 0) {
      return now - this._lastFrameAt >= activeMs;
    }
    const recentlyActive = now - this._lastActivityAt < 500;
    const interval = recentlyActive || this._idleStreak < 5 ? activeMs : idleMs;
    return now - this._lastFrameAt >= interval;
  }

  async _sendOneFrame(forceDisplay: boolean) {
    if (this._closed || !this._enabled) {
      return;
    }
    this._lastFrameAt = Date.now();
    try {
      const wantDisplay = Boolean(forceDisplay || this._paintDemand > 0);
      const sendFn = this._origSend || this._client.send.bind(this._client);
      const res = await sendFn('HeadlessExperimental.beginFrame', {
        noDisplayUpdates: !wantDisplay,
      });
      if (res && res.hasDamage) {
        this._idleStreak = 0;
      } else {
        this._idleStreak++;
      }
    } catch {
      this.stop();
    }
  }

  // @provenance rule: rule_mw_render_geometry
  // @provenance rule: rule_mw_render_callbacks
  // @provenance rule: rule_mw_render_input
  async _flushGeometry() {
    // ResizeObserver can schedule a layout change for the following animation frame.
    const utility = await this._page.mainFrame().utilityContext();
    await this.withPaint(() =>
      utility.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          }),
      ),
    );
  }

  wrapSession(client: Session) {
    const orig = client.send.bind(client);
    client.send = (method, params) => {
      if (typeof method === 'string' && !method.startsWith('HeadlessExperimental.')) {
        this.noteActivity();
        if (method === 'DOM.getBoxModel' && this._enabled && !this._closed) {
          return this._flushGeometry().then(() => orig(method, params));
        }
        if (requiresCompositorCommit(method, params)) {
          return this.withPaint(() => orig(method, params));
        }
      }
      return orig(method, params);
    };
    return orig;
  }

  start() {
    if (this._closed || this._enabled) {
      return;
    }
    if (this._page && typeof this._page.once === 'function') {
      this._page.once('close', () => this.stop());
    }
    if (typeof this._client.send === 'function' && !this._origSend) {
      this._origSend = this.wrapSession(this._client);
    }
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
    sendFn('HeadlessExperimental.enable')
      .then(() => {
        if (this._closed) {
          return;
        }
        this._enabled = true;
        this.noteActivity();
        this._scheduler.add(this);
      })
      .catch(() => {
        this._closed = true;
      });
  }

  acquireScreencast() {
    if (this._closed || this._screencastHeld) {
      return;
    }
    this._screencastHeld = true;
    this._paintDemand++;
    this.noteActivity();
    if (this._enabled) {
      this._scheduler.kick();
    }
  }

  releaseScreencast() {
    if (!this._screencastHeld) {
      return;
    }
    this._screencastHeld = false;
    this._paintDemand = Math.max(0, this._paintDemand - 1);
  }

  // @provenance rule: rule_mw_render_capture
  async withPaint<T>(fn: () => Promise<T>) {
    if (this._closed || !this._enabled) {
      return await fn();
    }
    this._paintDemand++;
    this.noteActivity();
    try {
      const resultPromise = fn();
      let done = false;
      resultPromise.then(
        () => {
          done = true;
        },
        () => {
          done = true;
        },
      );
      const pump = (async () => {
        while (!done && !this._closed && this._enabled) {
          await this._scheduler.runExclusiveFrame(this, true);
          if (!done) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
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
  if (process.env.MILLWRIGHT_LAZY_PAINT !== '1') {
    return null;
  }
  const driver = new LazyPaintDriver(client, page);
  client.__mwLazyPaint = driver;
  driver.start();
  return driver;
}

export { LazyPaintDriver, attachLazyPaintDriver };

'use strict';

// Phase 3B: Opt-In Deterministic Clock & Animation Acceleration (--timewarp[=factor]).
//
// Accelerates client-side waits (JS setTimeout/setInterval debounces, CSS transitions,
// Web Animations, and virtual Date/performance clocks) by a constant scale factor (default 10x)
// on stock Chromium without any C++ browser fork:
// 1. CDP Animation.setPlaybackRate({ playbackRate: factor }) speeds up CSS transitions and
//    Web Animations in lockstep while still firing `transitionend` / `animationend` events.
// 2. A monotonic browser init script scales `setTimeout` / `setInterval` delays (up to
//    maxDelayMs, default 15s, so long session watchdogs are untouched) and advances
//    `Date.now()`, `new Date()`, and `performance.now()` at the same rate so elapsed-time
//    checks inside app debounces/throttles stay internally consistent.
//
// Strictly opt-in because accelerating client wall-clock time can affect TOTP/JWT clock-skew
// checks or tests that assert exact real-world elapsed durations.

function getTimewarpFactor() {
  const raw = process.env.MILLWRIGHT_TIMEWARP;
  if (!raw || raw === '0' || raw === 'false')
    return 0;
  if (raw === '1' || raw === 'true')
    return 10;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 1)
    return 0;
  return Math.min(n, 1000);
}

function getTimewarpMaxDelayMs() {
  const n = Number(process.env.MILLWRIGHT_TIMEWARP_MAX_DELAY_MS || 15000);
  return Number.isFinite(n) && n > 0 ? n : 15000;
}

// @provenance rule: rule_mw_timewarp_clock_scale
/** @param {import('playwright').CDPSession} client */
function attachTimewarpCDP(client) {
  const factor = getTimewarpFactor();
  if (!factor || !client || typeof client.send !== 'function')
    return;
  client.send('Animation.enable').then(() => {
    return client.send('Animation.setPlaybackRate', { playbackRate: factor });
  }).catch(() => {
    // Ignore if target closed before Animation domain enabled
  });
}

function getTimewarpInitScript(factor = getTimewarpFactor(), maxDelayMs = getTimewarpMaxDelayMs()) {
  if (!factor || factor <= 1)
    return null;
  return `(() => {
    if (globalThis.__MILLWRIGHT_TIMEWARP_INSTALLED__) return;
    globalThis.__MILLWRIGHT_TIMEWARP_INSTALLED__ = ${factor};
    const FACTOR = ${factor};
    const MAX_DELAY = ${maxDelayMs};

    const OrigDate = globalThis.Date;
    const origDateNow = OrigDate.now.bind(OrigDate);
    const origPerfNow = globalThis.performance && typeof globalThis.performance.now === 'function'
      ? globalThis.performance.now.bind(globalThis.performance)
      : null;
    const baseRealDate = origDateNow();
    const baseRealPerf = origPerfNow ? origPerfNow() : 0;

    function virtualDateNow() {
      return Math.floor(baseRealDate + (origDateNow() - baseRealDate) * FACTOR);
    }
    function virtualPerfNow() {
      return baseRealPerf + (origPerfNow() - baseRealPerf) * FACTOR;
    }

    function TimewarpedDate(...args) {
      if (!(this instanceof TimewarpedDate)) {
        return new OrigDate(virtualDateNow()).toString();
      }
      if (args.length === 0) {
        return new OrigDate(virtualDateNow());
      }
      return new OrigDate(...args);
    }
    TimewarpedDate.prototype = OrigDate.prototype;
    Object.setPrototypeOf(TimewarpedDate, OrigDate);
    TimewarpedDate.now = virtualDateNow;
    TimewarpedDate.parse = OrigDate.parse;
    TimewarpedDate.UTC = OrigDate.UTC;
    try {
      globalThis.Date = TimewarpedDate;
    } catch {}

    if (origPerfNow) {
      try {
        Object.defineProperty(globalThis.performance, 'now', {
          configurable: true,
          writable: true,
          value: virtualPerfNow,
        });
      } catch {}
    }

    const origSetTimeout = globalThis.setTimeout.bind(globalThis);
    const origSetInterval = globalThis.setInterval.bind(globalThis);

    function scaleDelay(delay) {
      const ms = Number(delay);
      if (!Number.isFinite(ms) || ms <= 0) return delay;
      if (ms > MAX_DELAY) return ms;
      return Math.max(1, Math.round(ms / FACTOR));
    }

    globalThis.setTimeout = function millwrightSetTimeout(fn, delay, ...rest) {
      return origSetTimeout(fn, scaleDelay(delay), ...rest);
    };
    globalThis.setInterval = function millwrightSetInterval(fn, delay, ...rest) {
      return origSetInterval(fn, scaleDelay(delay), ...rest);
    };
  })();`;
}

module.exports = {
  getTimewarpFactor,
  getTimewarpMaxDelayMs,
  attachTimewarpCDP,
  getTimewarpInitScript,
};

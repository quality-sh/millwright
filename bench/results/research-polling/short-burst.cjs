// Diagnostic preload only. Simulate a 60ms active window instead of 500ms.
// Preserve damage, paint demand, scheduler and idle cadence. No runtime patch shipped.
const { LazyPaintDriver } = require('../../../packages/millwright/src/lazyPaintDriver.js');
const original = LazyPaintDriver.prototype.noteActivity;
LazyPaintDriver.prototype.noteActivity = function() {
  original.call(this);
  this._lastActivityAt -= 440;
};

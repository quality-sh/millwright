'use strict';

// Diagnostic only: count main-thread CPU around the codec, not pipe I/O,
// Playwright dispatch or time spent waiting for Chromium.
const codec = require('./crdtp.cjs');
const { writeSync } = require('node:fs');
const stats = {
  encode: { calls: 0, cpuUs: 0, bytes: 0 },
  framing: { calls: 0, cpuUs: 0, bytes: 0 },
  decode: { calls: 0, cpuUs: 0 },
};

function measure(phase, operation, argument) {
  const start = process.threadCpuUsage();
  const result = operation(argument);
  const { user, system } = process.threadCpuUsage(start);
  phase.cpuUs += user + system;
  phase.calls++;
  return result;
}

exports.encode = message => {
  const bytes = measure(stats.encode, codec.encode, message);
  stats.encode.bytes += bytes.length;
  return bytes;
};

exports.createReader = schedule => {
  // The transport schedules each decode on the next task. Framing includes
  // scheduling that task but never includes decoding its message.
  const feed = codec.createReader(decode => schedule(() => measure(stats.decode, decode)));
  return chunk => {
    stats.framing.bytes += chunk.length;
    measure(stats.framing, feed, chunk);
  };
};

process.once('exit', () => {
  if (stats.encode.calls) writeSync(2, `[codec] ${JSON.stringify(stats)}\n`);
});

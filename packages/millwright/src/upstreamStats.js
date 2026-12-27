const sockets = new WeakSet();
/** @type {number[]} */
const times = [];
/** @type {Record<string, number>} */
const errors = {};
/** @type {Record<string, number>} */
const statuses = {};
const stats = { sockets: 0, tls: 0, reused: 0, h1: 0, h2: 0, errors, statuses };
/** @param {import('node:net').Socket} s */
function socket(s) {
  if (sockets.has(s)) return;
  sockets.add(s);
  stats.sockets++;
  s.once('secureConnect', () => stats.tls++);
  s.once('error', err => error(err, 'socket'));
}
/** @param {unknown} err */
function error(err, kind = 'request') {
  const key = `${kind}:${err instanceof Error && 'code' in err ? err.code : 'closed'}`;
  stats.errors[key] = (stats.errors[key] || 0) + 1;
}
/** @param {string | undefined} method @param {number} status @param {number} start */
function response(method, status, start) {
  times.push(performance.now() - start);
  const key = `${method}:${status}`;
  stats.statuses[key] = (stats.statuses[key] || 0) + 1;
}
/** @param {'h1'|'h2'} protocol @param {boolean} reused */
function request(protocol, reused) {
  stats[protocol]++;
  if (reused) stats.reused++;
}
process.once('exit', () => {
  times.sort((a, b) => a - b);
  /** @param {number} p */
  const pct = p => times[Math.ceil(p * times.length) - 1];
  console.error('[upstream]', JSON.stringify({ ...stats, responses: times.length, p50: pct(.5), p95: pct(.95) }));
});
module.exports = { socket, request, response, error };

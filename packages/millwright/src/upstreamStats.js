const sockets = new WeakSet();
const times = [];
const stats = { sockets: 0, tls: 0, reused: 0, h1: 0, h2: 0, errors: {}, statuses: {} };
function socket(s) {
  if (sockets.has(s)) return;
  sockets.add(s);
  stats.sockets++;
  s.once('secureConnect', () => stats.tls++);
  s.once('error', err => error(err, 'socket'));
}
function error(err, kind = 'request') {
  const key = `${kind}:${err?.code || 'closed'}`;
  stats.errors[key] = (stats.errors[key] || 0) + 1;
}
function response(method, status, start) {
  times.push(performance.now() - start);
  const key = `${method}:${status}`;
  stats.statuses[key] = (stats.statuses[key] || 0) + 1;
}
function request(protocol, reused) {
  stats[protocol]++;
  if (reused) stats.reused++;
}
process.once('exit', () => {
  times.sort((a, b) => a - b);
  const pct = p => times[Math.ceil(p * times.length) - 1];
  console.error('[upstream]', JSON.stringify({ ...stats, responses: times.length, p50: pct(.5), p95: pct(.95) }));
});
module.exports = { socket, request, response, error };

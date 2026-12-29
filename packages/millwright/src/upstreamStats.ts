import type { Socket } from 'node:net';
import type { UpstreamProtocol, UpstreamStats } from './types/contracts.js';

const sockets = new WeakSet<Socket>();
const times: number[] = [];
const stats: UpstreamStats = { sockets: 0, tls: 0, reused: 0, h1: 0, h2: 0, errors: {}, statuses: {} };
function socket(s: Socket) {
  if (sockets.has(s)) {
    return;
  }
  sockets.add(s);
  stats.sockets++;
  s.once('secureConnect', () => stats.tls++);
  s.once('error', (err) => error(err, 'socket'));
}

function error(err: unknown, kind = 'request') {
  const key = `${kind}:${err instanceof Error && 'code' in err ? String(err.code) : 'closed'}`;
  stats.errors[key] = (stats.errors[key] || 0) + 1;
}
// @provenance rule: rule_mw_upstream_stats
function response(method: string | undefined, status: number, start: number) {
  times.push(performance.now() - start);
  const key = `${method}:${status}`;
  stats.statuses[key] = (stats.statuses[key] || 0) + 1;
}

function request(protocol: UpstreamProtocol, reused: boolean) {
  stats[protocol]++;
  if (reused) {
    stats.reused++;
  }
}
if (process.env.MILLWRIGHT_UPSTREAM_STATS === '1') {
  process.once('exit', () => {
    times.sort((a, b) => a - b);
    const pct = (p: number) => times[Math.ceil(p * times.length) - 1];
    console.error(
      '[upstream]',
      JSON.stringify({ ...stats, responses: times.length, p50: pct(0.5), p95: pct(0.95) }),
    );
  });
}

export { socket, request, response, error };

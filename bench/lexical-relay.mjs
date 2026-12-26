// The playground helper uses an absolute http://localhost:4000 URL. Forward
// bytes only: no local asset serving, redirects, response cache or retries.
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function relay(origin) {
  const transport = origin.protocol === 'https:' ? https : http;
  return http.createServer((req, res) => {
    const headers = { ...req.headers, host: origin.host };
    delete headers.connection;
    const upstream = transport.request(origin, { method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', error => res.destroy(error));
      reply.pipe(res);
    });
    upstream.on('error', error => res.destroy(error));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = new URL(process.env.TARGET_URL);
  if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/$/.test(origin.href)) throw Error('Invalid tunnel');
  const server = relay(origin);
  server.listen(4000, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  server.close();
  server.closeAllConnections();
  process.exitCode = code ?? 1;
}

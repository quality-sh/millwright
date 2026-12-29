const net = require('node:net');
const tls = require('node:tls');
const { readFileSync: read } = require('node:fs');
const { once } = require('node:events');
const { join } = require('node:path');
function splice(a, b) {
  a.on('error', () => b.destroy());
  b.on('error', (error) => {
    console.error(error.message);
    a.destroy();
  });
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b).pipe(a);
}
const files = '/tmp/tunnel-handoff';
if (require.main === module) {
  const server = tls.createServer(
    {
      key: read('/tmp/site.key'),
      cert: read(files + '/site.crt'),
      ca: read('/tmp/key/client.crt'),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (client) => splice(client, net.connect(3000, '127.0.0.1')),
  );
  server.listen(3443, '127.0.0.1');
}
module.exports = async function bridge() {
  const port = Number(read(files + '/port', 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 7835) {
    throw Error('Invalid relay port');
  }
  const context = tls.createSecureContext({
    key: read(join(process.env.RUNNER_TEMP, 'client.key')),
    cert: read('/tmp/public/client.crt'),
    ca: read(files + '/site.crt'),
  });
  const bridge = net.createServer((client) =>
    splice(
      client,
      tls.connect({
        host: 'bore.pub',
        port,
        servername: 'grafana.test',
        secureContext: context,
        rejectUnauthorized: true,
      }),
    ),
  );
  bridge.listen(4343, '127.0.0.1');
  await once(bridge, 'listening');
  return bridge;
};

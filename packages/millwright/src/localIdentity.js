'use strict';

const { execFileSync } = require('node:child_process');
const { X509Certificate, createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
let identity;

function localIdentity(hostname) {
  if (identity?.hostname === hostname) return identity;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-tls-'));
  try {
    const issue = (...args) => execFileSync('openssl', [
      'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', ...args,
    ], { cwd: dir, stdio: 'pipe' });
    const ca = issue('-x509', '-keyout', 'ca.key', '-subj', '/CN=Millwright ephemeral CA',
      '-addext', 'basicConstraints=critical,CA:TRUE');
    fs.writeFileSync(path.join(dir, 'ca.pem'), ca);
    const leaf = issue('-CA', 'ca.pem', '-CAkey', 'ca.key', '-keyout', 'leaf.key',
      '-subj', '/CN=Millwright asset proxy', '-addext', 'basicConstraints=critical,CA:FALSE',
      '-addext', `subjectAltName=${net.isIP(hostname) ? 'IP' : 'DNS'}:${hostname}`);
    const key = fs.readFileSync(path.join(dir, 'leaf.key'));
    const spki = new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' });
    identity = {
      hostname,
      pin: createHash('sha256').update(spki).digest('base64'),
      context: tls.createSecureContext({ key, cert: Buffer.concat([leaf, ca]) }),
    };
    return identity;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { localIdentity };

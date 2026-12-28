import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-upstream-'));
const cert = path.join(dir, 'cert.pem');
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', cert + '.key', '-out', cert]);
  execFileSync(process.execPath, ['../packages/millwright/bin/millwright.mjs', '--no-config',
    '--worker-isolation=virtual', '--pack-renderers', '--renderer-limit=2', '--asset-cache',
    '--lazy-paint', 'test', '-c', 'playwright-millwright.config.mjs', 'packed-https.spec.js',
    '--workers=4', '--output=runs/packed-https'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
  });
  execFileSync(process.execPath, ['--test', '--test-name-pattern=packed concurrent', 'packed-v8cc.test.mjs'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, PACKED_TLS_FIXTURE: cert },
  });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

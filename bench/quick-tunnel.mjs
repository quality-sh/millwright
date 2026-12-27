import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const quickTunnel = /^https:\/\/[a-z0-9-]+(?:\.z\d+)?\.trycloudflare\.com$/i;

export function findTunnel(log) {
  return log.split(/\s+/).find(token => quickTunnel.test(token));
}

export function tunnelOrigin(value) {
  const url = value.trim();
  if (!quickTunnel.test(url)) throw Error('Invalid tunnel');
  return new URL(url);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(tunnelOrigin(fs.readFileSync(process.argv[2], 'utf8')).origin);

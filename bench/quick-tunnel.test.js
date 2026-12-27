import assert from 'node:assert/strict';
import test from 'node:test';
import { findTunnel, tunnelOrigin } from './quick-tunnel.mjs';

test('Cloudflare handoff accepts plain and zone-qualified quick tunnel URLs', () => {
  for (const zone of ['', 'z1.', 'z12.']) {
    const url = `https://equality-ccd-commercial-bridal.${zone}trycloudflare.com`;
    assert.equal(findTunnel(`INF |  ${url}   |\nINF Registered tunnel connection`), url);
    assert.equal(tunnelOrigin(url + '\n').origin, url);
  }
});

test('rejects partial URLs, appended domains and paths outside the handoff contract', () => {
  for (const bad of ['http://x.trycloudflare.com', 'https://x.z1.trycloudflare.com.example.org',
    'https://x.trycloudflare.com/path', 'https://x.trycloudflare.com@other.com', 'https://x.z1.trycloudflare']) {
    assert.equal(findTunnel(`INF | ${bad} |`), undefined);
    assert.throws(() => tunnelOrigin(bad), /Invalid tunnel/);
  }
});

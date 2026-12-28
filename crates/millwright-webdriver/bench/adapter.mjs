import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import cache from 'millwright/src/assetCache.js';

// @provenance verifies: rule_mw_webdriver_context
// Only replace start/close in the pinned suite. Keep the TLS fixture's trust
// store in the same Node process as its upstream proxy.
export async function start() {
  const env = { ...process.env, PORT: '0' };
  if (env.MILLWRIGHT_HTTPS_CACHE_ORIGIN) {
    process.env.MILLWRIGHT_ASSET_CACHE = '1';
    env.MILLWRIGHT_SHARED_PROXY_URL = await cache.sharedAssetProxy.ensureStarted();
    env.MILLWRIGHT_SHARED_PROXY_PIN = cache.sharedAssetProxy.launchPin();
  }
  const child = spawn(env.RUST_WD, [], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const [url] = await Promise.race([once(createInterface({input: child.stdout}), 'line'), exit]);
  if (typeof url !== 'string') throw Error('Rust server failed to start');
  return { url, async close() {
    child.kill();
    await exit;
    await cache.sharedAssetProxy.close();
  }};
}

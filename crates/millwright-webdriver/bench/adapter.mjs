import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export async function start() {
  const env = { ...process.env, PORT: '0' };
  const origin = env.MILLWRIGHT_HTTPS_CACHE_ORIGIN;
  const args = origin ? ['--asset-cache', `--sut-origin=${origin}`] : [];
  const child = spawn(env.RUST_WD, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const [url] = await Promise.race([once(createInterface({input: child.stdout}), 'line'), exit]);
  if (typeof url !== 'string') throw Error('Rust server failed to start');
  return { url, async close() {
    child.kill();
    await exit;
  }};
}

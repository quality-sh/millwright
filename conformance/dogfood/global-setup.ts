import fs from 'node:fs';
import path from 'node:path';

export default async function globalSetup() {
  const dir = process.env.DOGFOOD_TMP_DIR;
  if (!dir)
    throw new Error('DOGFOOD_TMP_DIR not set');
  fs.mkdirSync(dir, { recursive: true });
  process.env.DOGFOOD_GLOBAL_TAG = 'global-setup-ok';
  fs.appendFileSync(path.join(dir, 'global-setup.marker'), `started:${process.pid}\n`);
}

import fs from 'node:fs';
import path from 'node:path';

export default async function globalTeardown() {
  const dir = process.env.DOGFOOD_TMP_DIR;
  if (!dir)
    return;
  fs.appendFileSync(path.join(dir, 'global-teardown.marker'), `finished:${process.pid}\n`);
}

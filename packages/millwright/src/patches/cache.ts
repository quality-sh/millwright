import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hash = () => createHash('sha256');

type Patch<Settings> = (source: string, settings: Settings) => string;

export function cacheCorePatches<T>(
  loader: string,
  patch: Patch<T>,
): (content: string, settings: T, filename: string) => string {
  let cacheDir: string;
  let loaderHash: string;
  try {
    const result = Module.enableCompileCache();
    const directory = Module.getCompileCacheDir?.() ?? result.directory;
    if (!directory) {
      return patch;
    }
    cacheDir = directory;
    const digest = hash().update(fs.readFileSync(loader));
    for (const name of fs.readdirSync(__dirname).sort()) {
      if (name.endsWith('.js')) {
        digest.update(name).update(fs.readFileSync(path.join(__dirname, name)));
      }
    }
    loaderHash = digest.digest('hex');
  } catch {
    return patch;
  }

  // @provenance rule: rule_mw_patch_disk
  function cachedCoreBundle(content: string, settings: T, filename: string) {
    const config = JSON.stringify([loaderHash, loader, filename, settings]);
    const key = hash().update(config).update(content, 'utf16le').digest('hex');
    const checksum = (body: Buffer) => hash().update(key).update(body).digest();
    const file = path.join(cacheDir, key + '.mwpatch');
    try {
      const entry = fs.readFileSync(file);
      const body = entry.subarray(32);
      if (checksum(body).equals(entry.subarray(0, 32))) {
        return body.toString('utf16le');
      }
    } catch {
      /* A missing or unreadable cache entry is a miss. */
    }
    const patched = patch(content, settings);
    const temp = file + '.' + randomUUID();
    try {
      const body = Buffer.from(patched, 'utf16le');
      fs.writeFileSync(temp, Buffer.concat([checksum(body), body]), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {
      try {
        fs.unlinkSync(temp);
      } catch {
        return patched;
      }
    }
    return patched;
  }
  return cachedCoreBundle;
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';

export function entries(path) {
  const b = Buffer.isBuffer(path) ? path : readFileSync(path),
    files = new Map();
  let i = 0;
  while (b.readUInt32LE(i) === 0x04034b50) {
    const start = i + 30 + b.readUInt16LE(i + 26),
      data = start + b.readUInt16LE(i + 28);
    const name = b.toString('utf8', i + 30, start),
      bytes = b.subarray(data, data + b.readUInt32LE(i + 18));
    const body = b.readUInt16LE(i + 8) === 8 ? inflateRawSync(bytes) : bytes;
    assert.equal(crc32(body), b.readUInt32LE(i + 14));
    assert.ok(!files.has(name));
    files.set(name, body);
    i = data + bytes.length;
  }
  assert.equal(b.readUInt32LE(i), 0x02014b50);
  assert.equal(b.readUInt16LE(b.length - 12), files.size);
  assert.equal(b.readUInt32LE(b.length - 6), i);
  return files;
}

export function read(text) {
  const report = JSON.parse(text);
  function collect({ specs, suites = [] }) {
    return specs
      .flatMap((spec) =>
        spec.tests.flatMap((test) =>
          test.results.map((r) => ({
            ...r,
            title: spec.title,
            project: { name: test.projectName },
            tags: spec.tags.map((tag) => '@' + tag),
            errors: r.errors.map(({ message }, i) => ({
              message:
                i === 0
                  ? r.error?.message.replace(/^\w*Error: /, '')
                  : message.split('\n')[0].replace(/^\w*Error: /, ''),
            })),
          })),
        ),
      )
      .concat(suites.flatMap(collect));
  }
  return { ...report, results: report.suites.flatMap(collect).sort((a, b) => a.attemptId - b.attemptId) };
}

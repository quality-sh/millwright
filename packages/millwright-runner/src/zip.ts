import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Values } from './dsl.ts';
const titles: Record<string, string> = {
  newPage: 'Create page', goto: 'Navigate to ', setContent: 'Set content', waitForEvent: 'Wait for event ',
  click: 'Click ', fill: 'Fill ', check: 'Check ', uncheck: 'Uncheck ', press: 'Press ',
};
function linker(events: Values[]) {
  const ends = new Map(events.filter(e => e.type === 'after').map(e => [e.callId, Number(e.endTime)]));
  const calls = new Set(events.filter(e => e.method === 'pw:api'));
  return (line: string) => {
    if (!line) return line;
    const event = JSON.parse(line), prefix = titles[event.method];
    if (event.type !== 'before' || !prefix) return line;
    const matches = [...calls].filter(e => String(e.title).startsWith(prefix) &&
      Number(e.startTime) <= event.startTime && event.startTime <= (ends.get(e.callId) ?? 0));
    if (matches.length !== 1) return line;
    calls.delete(matches[0]);
    return JSON.stringify({ ...event, stepId: matches[0].stepId });
  };
}
export class Zip {
  files: Buffer[] = [];
  directory: Buffer[] = [];
  names = new Set<string>();
  offset = 0;
  link: ReturnType<typeof linker>;
  constructor(events: Values[]) { this.link = linker(events); }
  add(name: string, data: Buffer, method = 0, size = data.length, checksum = crc32(data)) {
    if (this.names.has(name)) return;
    this.names.add(name);
    const key = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(key.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(this.offset, 42);
    this.files.push(local, key, data);
    this.directory.push(central, key);
    this.offset += 30 + key.length + data.length;
  }
  text(name: string, text: string) {
    const data = Buffer.from(text);
    this.add(name, deflateRawSync(data), 8, data.length, crc32(data));
  }
  merge(zip: Buffer, index: number) {
    const end = zip.lastIndexOf(Buffer.from([80, 75, 5, 6]));
    if (end < 0 || end + 22 > zip.length || end + 22 + zip.readUInt16LE(end + 20) !== zip.length) throw Error('Invalid trace ZIP');
    let i = zip.readUInt32LE(end + 16);
    for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
      if (i + 46 > end || zip.readUInt32LE(i) !== 0x02014b50) throw Error('Invalid trace directory');
      const nameEnd = i + 46 + zip.readUInt16LE(i + 28), next = nameEnd + zip.readUInt16LE(i + 30) + zip.readUInt16LE(i + 32);
      if (next > end) throw Error('Invalid trace directory');
      this.entry(zip, i, end, zip.toString('utf8', i + 46, nameEnd), index);
      i = next;
    }
  }
  private entry(zip: Buffer, i: number, end: number, name: string, index: number) {
    const local = zip.readUInt32LE(i + 42), method = zip.readUInt16LE(i + 10), size = zip.readUInt32LE(i + 20);
    if (/^\/|(^|\/)\.\.(\/|$)|\\/.test(name) || local + 30 > end || zip.readUInt32LE(local) !== 0x04034b50) throw Error('Invalid trace entry');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + size > end || (method !== 0 && method !== 8)) throw Error('Invalid trace entry');
    const data = zip.subarray(start, start + size), key = name.startsWith('resources/') ? name : `${index}-${name}`;
    if (key.endsWith('.trace') && !key.startsWith('resources/'))
      this.text(key, (method === 8 ? inflateRawSync(data) : data).toString().split('\n').map(this.link).join('\n'));
    else this.add(key, data, method, zip.readUInt32LE(i + 24), zip.readUInt32LE(i + 16));
  }
  finish() {
    const end = Buffer.alloc(22), directory = Buffer.concat(this.directory);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(this.names.size, 8);
    end.writeUInt16LE(this.names.size, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.offset, 16);
    return Buffer.concat([...this.files, directory, end]);
  }
}

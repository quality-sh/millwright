'use strict';

// Diagnostic codec for Chromium 151's local CDP pipe, not general-purpose CBOR.
// See third_party/inspector_protocol/crdtp/cbor.h. Each container is wrapped
// in tag 24 + byte string with a 32-bit big-endian length.
class Writer {
  buffer = Buffer.allocUnsafe(8192);
  offset = 0;

  reserve(count) {
    if (this.offset + count <= this.buffer.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, this.offset + count));
    this.buffer.copy(next, 0, 0, this.offset);
    this.buffer = next;
  }

  header(type, n) {
    const b = this.buffer;
    if (n < 24) {
      b[this.offset++] = type + n;
    } else if (n < 256) {
      b[this.offset++] = type + 24;
      b[this.offset++] = n;
    } else if (n < 65536) {
      b[this.offset++] = type + 25;
      this.offset = b.writeUInt16BE(n, this.offset);
    } else {
      b[this.offset++] = type + 26;
      this.offset = b.writeUInt32BE(n, this.offset);
    }
  }

  string(value) {
    const utf16 = !value.isWellFormed();
    const encoding = utf16 ? 'utf16le' : 'utf8';
    const size = Buffer.byteLength(value, encoding);
    this.reserve(size + 5);
    this.header(utf16 ? 0x40 : 0x60, size);
    this.offset += this.buffer.write(value, this.offset, size, encoding);
  }

  write(value) {
    if (typeof value === 'string') return this.string(value);
    this.reserve(9);
    if (value == null || typeof value === 'boolean') {
      this.buffer[this.offset++] = value == null ? 0xf6 : value ? 0xf5 : 0xf4;
    } else if (typeof value === 'number') {
      if ((value | 0) === value) {
        this.header(value < 0 ? 0x20 : 0, value < 0 ? -1 - value : value);
      } else if (Number.isFinite(value)) {
        this.buffer[this.offset++] = 0xfb;
        this.offset = this.buffer.writeDoubleBE(value, this.offset);
      } else {
        this.buffer[this.offset++] = 0xf6;
      }
    } else {
      const start = this.offset;
      this.buffer.writeUIntBE(0xd8185a, start, 3);
      this.offset += 7;
      if (Array.isArray(value)) {
        this.buffer[this.offset++] = 0x9f;
        for (const item of value) this.write(item);
      } else {
        this.buffer[this.offset++] = 0xbf;
        for (const key of Object.keys(value)) {
          const item = value[key];
          if (item === undefined) continue;
          this.string(key);
          this.write(item);
        }
      }
      this.reserve(1);
      this.buffer[this.offset++] = 0xff;
      this.buffer.writeUInt32BE(this.offset - start - 7, start + 3);
    }
  }
}

function encode(message) {
  const writer = new Writer();
  writer.write(message);
  return writer.buffer.subarray(0, writer.offset);
}

function decode(bytes) {
  let pos = 0;
  function read() {
    let tag = bytes[pos++];
    if (tag === 0xd8) {
      if (bytes[pos] === 24) pos++;
      if (bytes[pos++] !== 0x5a) throw Error('Invalid CRDTP envelope');
      const end = pos + 4 + bytes.readUInt32BE(pos);
      pos += 4;
      const value = read();
      if (pos !== end) throw Error('Invalid CRDTP container size');
      return value;
    }
    if (tag === 0xbf) {
      const object = {};
      while (bytes[pos] !== 0xff) {
        const key = read();
        if (typeof key !== 'string') throw Error('Invalid CRDTP key');
        const value = read();
        if (key === '__proto__')
          Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
        else object[key] = value;
      }
      pos++;
      return object;
    }
    if (tag === 0x9f) {
      const array = [];
      while (bytes[pos] !== 0xff) array.push(read());
      pos++;
      return array;
    }
    if (tag === 0xf4) return false;
    if (tag === 0xf5) return true;
    if (tag === 0xf6) return null;
    if (tag === 0xfb) {
      pos += 8;
      return bytes.readDoubleBE(pos - 8);
    }
    const binary = tag === 0xd6;
    if (binary) tag = bytes[pos++];
    if (tag === undefined || tag >= 0x80) throw Error(`Unexpected CRDTP tag ${tag}`);
    let n = tag & 31;
    if (n === 24) n = bytes[pos++];
    else if (n === 25) { n = bytes.readUInt16BE(pos); pos += 2; }
    else if (n === 26) { n = bytes.readUInt32BE(pos); pos += 4; }
    else if (n > 26) throw Error(`Unexpected CRDTP length ${n}`);
    if (tag < 0x20) return n;
    if (tag < 0x40) return -1 - n;
    const encoding = binary ? 'base64' : tag < 0x60 ? 'utf16le' : 'utf8';
    pos += n;
    return bytes.toString(encoding, pos - n, pos);
  }
  const result = read();
  if (pos !== bytes.length) throw Error('Trailing CRDTP data');
  return result;
}

// Preserve Playwright's one-task-per-message delivery. Accumulate fragments
// only until the frame completes, then concatenate once for large responses.
function createReader(schedule) {
  const header = Buffer.allocUnsafe(7);
  let size = 0, received = 0, parts = [];
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!size) {
        const count = Math.min(7 - received, chunk.length - offset);
        chunk.copy(header, received, offset, offset + count);
        if (received + count >= 7) {
          const prefix = header[1] === 24 ? 7 : 6;
          if (header[0] !== 0xd8 || header[prefix - 5] !== 0x5a)
            throw Error('Invalid CRDTP envelope');
          size = prefix + header.readUInt32BE(prefix - 4);
          if (size < prefix + 2) throw Error('Empty CRDTP envelope');
        }
      }
      const end = size ? Math.min(chunk.length, offset + size - received) : chunk.length;
      const part = chunk.subarray(offset, end);
      received += part.length;
      offset = end;
      if (received !== size) {
        parts.push(part);
        continue;
      }
      const frame = parts.length ? Buffer.concat([...parts, part], size) : part;
      parts = [];
      size = received = 0;
      schedule(() => decode(frame));
    }
  };
}

module.exports = { encode, createReader };

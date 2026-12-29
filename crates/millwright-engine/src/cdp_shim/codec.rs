use anyhow::{bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;

pub fn encode(v: &Value) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    write(v, &mut out)?;
    Ok(out)
}
fn write(v: &Value, out: &mut Vec<u8>) -> Result<()> {
    // CRDTP requires sized envelopes around indefinite-length maps and arrays.
    if v.is_object() || v.is_array() {
        out.extend([0xd8, 24, 0x5a]);
        let pos = out.len();
        out.extend([0; 4]);
        if let Some(map) = v.as_object() {
            out.push(0xbf);
            for (key, item) in map {
                ciborium::into_writer(key, &mut *out)?;
                write(item, out)?;
            }
        } else if let Some(items) = v.as_array() {
            out.push(0x9f);
            for item in items {
                write(item, out)?;
            }
        }
        out.push(0xff);
        let size = u32::try_from(out.len() - pos - 4)?;
        out[pos..pos + 4].copy_from_slice(&size.to_be_bytes());
    } else if let Some(n) = v
        .as_f64()
        .filter(|_| v.as_i64().and_then(|x| i32::try_from(x).ok()).is_none())
    {
        out.push(0xfb);
        out.extend(n.to_be_bytes());
    } else {
        ciborium::into_writer(v, out)?;
    }
    Ok(())
}
// CRDTP uses tag 24 for length-delimited containers. Advance a borrowed
// cursor through each envelope rather than allocating a nested CBOR tree.
struct Cursor<'a>(&'a [u8]);
impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let Some((v, tail)) = self.0.split_at_checked(n) else {
            bail!("truncated CDP item")
        };
        self.0 = tail;
        Ok(v)
    }
    fn head(&mut self) -> Result<(u8, usize)> {
        let b = self.take(1)?[0];
        let n = match b & 31 {
            n @ 0..=23 => n as usize,
            24 => self.take(1)?[0] as usize,
            25 => u16::from_be_bytes(self.take(2)?.try_into()?) as usize,
            26 => u32::from_be_bytes(self.take(4)?.try_into()?) as usize,
            27 => usize::try_from(u64::from_be_bytes(self.take(8)?.try_into()?))?,
            31 if matches!(b, 0xbf | 0x9f) => usize::MAX,
            _ => bail!("unsupported CBOR head"),
        };
        Ok((b, n))
    }
    fn string(&mut self, b: u8, n: usize, out: &mut Vec<u8>) -> Result<()> {
        let data = self.take(n)?;
        match b >> 5 {
            3 => serde_json::to_writer(out, std::str::from_utf8(data)?)?,
            2 if n.is_multiple_of(2) => {
                out.push(b'"');
                for pair in data.as_chunks::<2>().0 {
                    use std::io::Write;
                    write!(out, "\\u{:04x}", u16::from_le_bytes(*pair))?;
                }
                out.push(b'"');
            }
            _ => bail!("invalid CRDTP string"),
        };
        Ok(())
    }
    fn value(&mut self, out: &mut Vec<u8>, depth: usize) -> Result<()> {
        let (b, n) = self.head()?;
        match b {
            0..=0x1b => serde_json::to_writer(out, &n)?,
            0x20..=0x3b => serde_json::to_writer(out, &(-1 - n as i128))?,
            0x40..=0x7b => self.string(b, n, out)?,
            0x80..=0xbf => {
                if depth >= 128 {
                    bail!("CDP nesting limit")
                };
                let map = b >= 0xa0;
                out.push(if map { b'{' } else { b'[' });
                for i in 0..n {
                    if n == usize::MAX && self.0.first() == Some(&0xff) {
                        self.take(1)?;
                        break;
                    }
                    if i > 0 {
                        out.push(b',');
                    }
                    if map {
                        let (k, len) = self.head()?;
                        self.string(k, len, out)?;
                        out.push(b':');
                    }
                    self.value(out, depth + 1)?;
                }
                out.push(if map { b'}' } else { b']' });
            }
            0xd6 | 0xd8 if n == 22 || n == 24 => {
                let (t, len) = self.head()?;
                if t >> 5 != 2 {
                    bail!("expected CBOR byte string")
                };
                let bytes = self.take(len)?;
                if n == 22 {
                    out.push(b'"');
                    let start = out.len();
                    out.resize(start + bytes.len().div_ceil(3) * 4, 0);
                    STANDARD.encode_slice(bytes, &mut out[start..])?;
                    out.push(b'"');
                } else {
                    if !matches!(bytes.first(), Some(0x80..=0xbf)) {
                        bail!("invalid envelope payload")
                    };
                    let mut payload = Cursor(bytes);
                    payload.value(out, depth)?;
                    if !payload.0.is_empty() {
                        bail!("trailing envelope data")
                    }
                }
            }
            0xf4 => out.extend(b"false"),
            0xf5 => out.extend(b"true"),
            0xf6 => out.extend(b"null"),
            0xfb => serde_json::to_writer(out, &f64::from_bits(n as u64))?,
            _ => bail!("unsupported CBOR token {b:x}"),
        };
        Ok(())
    }
}
pub fn transcode(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut cursor = Cursor(bytes);
    cursor.value(&mut out, 0)?;
    if !cursor.0.is_empty() {
        bail!("trailing bytes")
    };
    Ok(out)
}
pub fn decode(bytes: &[u8]) -> Result<Value> {
    Ok(serde_json::from_slice(&transcode(bytes)?)?)
}

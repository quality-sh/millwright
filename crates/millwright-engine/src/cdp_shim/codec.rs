use anyhow::{bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;

pub fn encode(v: &Value) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    write(v, &mut out, false)?;
    Ok(out)
}
fn preserve_escapes(input: &[u8]) -> Result<Value> {
    let mut escaped = Vec::with_capacity(input.len());
    let mut bytes = input.iter().copied();
    while let Some(b) = bytes.next() {
        escaped.push(b);
        if b == b'\\' {
            match bytes.next() {
                Some(b'u') => escaped.extend_from_slice(br#"\u"#),
                Some(b'\\') => escaped.extend([b'\\'; 3]),
                Some(other) => escaped.push(other),
                None => bail!("unterminated JSON escape"),
            }
        }
    }
    Ok(serde_json::from_slice(&escaped)?)
}
fn string(text: &str, out: &mut Vec<u8>, escaped: bool) -> Result<()> {
    if !escaped || !text.contains('\\') {
        ciborium::into_writer(text, out)?;
        return Ok(());
    }
    let mut bytes = Vec::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\' && chars.next() == Some('u') {
            let mut unit = 0u16;
            for _ in 0..4 {
                let Some(digit) = chars.next().and_then(|c| c.to_digit(16)) else {
                    bail!("invalid JSON unicode escape")
                };
                unit = (unit << 4) | digit as u16;
            }
            bytes.extend(unit.to_le_bytes());
        } else {
            for unit in c.encode_utf16(&mut [0; 2]) {
                bytes.extend(unit.to_le_bytes());
            }
        }
    }
    ciborium::into_writer(&ciborium::value::Value::Bytes(bytes), out)?;
    Ok(())
}
pub(super) fn escaped_command(input: &[u8]) -> Result<Vec<u8>> {
    let value = preserve_escapes(input)?;
    let mut wire = Vec::new();
    write(&value, &mut wire, true)?;
    Ok(wire)
}
fn unit(input: &[u8]) -> Option<u16> {
    let hex = input.strip_prefix(br"\u")?.get(..4)?;
    u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
}
pub(super) fn scheduler_view(mut input: &[u8]) -> Result<Value> {
    let mut view = Vec::with_capacity(input.len());
    while let Some(i) = memchr::memchr(b'\\', input) {
        view.extend_from_slice(&input[..i]);
        input = &input[i..];
        let len = match unit(input) {
            Some(0xd800..=0xdbff) if matches!(unit(&input[6..]), Some(0xdc00..=0xdfff)) => 12,
            Some(0xd800..=0xdfff) => {
                view.push(b'\\');
                6
            }
            _ => 2,
        };
        let Some((escape, rest)) = input.split_at_checked(len) else {
            bail!("unterminated JSON escape")
        };
        view.extend_from_slice(escape);
        input = rest;
    }
    view.extend_from_slice(input);
    Ok(serde_json::from_slice(&view)?)
}
fn write(v: &Value, out: &mut Vec<u8>, escaped: bool) -> Result<()> {
    if v.is_object() || v.is_array() {
        out.extend([0xd8, 24, 0x5a]);
        let pos = out.len();
        out.extend([0; 4]);
        if let Some(map) = v.as_object() {
            out.push(0xbf);
            for (key, item) in map {
                string(key, out, escaped)?;
                write(item, out, escaped)?;
            }
        } else if let Some(items) = v.as_array() {
            out.push(0x9f);
            for item in items {
                write(item, out, escaped)?;
            }
        }
        out.push(0xff);
        let size = u32::try_from(out.len() - pos - 4)?;
        out[pos..pos + 4].copy_from_slice(&size.to_be_bytes());
    } else if let Some(text) = v.as_str() {
        string(text, out, escaped)?;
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
#[derive(Debug)]
struct StackLimit;
#[derive(Debug, thiserror::Error)]
#[error("CDP notification exceeds stack limit")]
struct DeepNotification;
impl std::fmt::Display for StackLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CBOR: stack limit exceeded")
    }
}
impl std::error::Error for StackLimit {}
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
            3 => match std::str::from_utf8(data) {
                Ok(text) => serde_json::to_writer(out, text)?,
                Err(_) => {
                    let text: String = data.utf8_chunks().map(|chunk| chunk.valid()).collect();
                    serde_json::to_writer(out, &text)?;
                }
            },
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
                if depth > 300 {
                    return Err(StackLimit.into());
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
                    let key_start = out.len();
                    if map {
                        let (k, len) = self.head()?;
                        self.string(k, len, out)?;
                        out.push(b':');
                    }
                    let params = depth == 0 && map && &out[key_start..] == br#""params":"#;
                    let result = depth == 0
                        && map
                        && &out[key_start..] == br#""result":"#
                        && self.0.starts_with(&[0xd8, 24]);
                    if let Err(error) = self.value(out, depth + 1) {
                        if params && error.is::<StackLimit>() {
                            return Err(DeepNotification.into());
                        }
                        if !result || !error.is::<StackLimit>() {
                            return Err(error);
                        }
                        out.truncate(key_start);
                        out.extend(br#""error":{"code":-32000,"message":"Failed to convert response to JSON: CBOR: stack limit exceeded"}"#);
                    }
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
pub fn transcode(bytes: &[u8]) -> Result<Option<Vec<u8>>> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut cursor = Cursor(bytes);
    if let Err(error) = cursor.value(&mut out, 0) {
        if error.is::<DeepNotification>() {
            return Ok(None);
        }
        return Err(error);
    }
    if !cursor.0.is_empty() {
        bail!("trailing bytes")
    };
    Ok(Some(out))
}
pub fn decode(bytes: &[u8]) -> Result<Value> {
    Ok(serde_json::from_slice(
        &transcode(bytes)?.ok_or(DeepNotification)?,
    )?)
}

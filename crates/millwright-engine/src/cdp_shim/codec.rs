use anyhow::{bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ciborium::Value as Cbor;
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
pub fn decode(bytes: &[u8]) -> Result<Value> {
    convert(ciborium::from_reader(bytes)?, 0)
}
fn convert(item: Cbor, d: usize) -> Result<Value> {
    if d > 128 {
        bail!("CDP nesting limit")
    }
    match item {
        Cbor::Tag(24, data) => convert(
            ciborium::from_reader(
                data.as_bytes()
                    .ok_or_else(|| anyhow::anyhow!("invalid envelope"))?
                    .as_slice(),
            )?,
            d + 1,
        ),
        Cbor::Tag(22, data) => Ok(Value::String(
            STANDARD.encode(
                data.as_bytes()
                    .ok_or_else(|| anyhow::anyhow!("invalid binary"))?,
            ),
        )),
        Cbor::Bytes(b) if b.len() % 2 == 0 => Ok(Value::String(String::from_utf16_lossy(
            &b.as_chunks::<2>()
                .0
                .iter()
                .map(|p| u16::from_le_bytes([p[0], p[1]]))
                .collect::<Vec<_>>(),
        ))),
        Cbor::Map(map) => Ok(Value::Object(
            map.into_iter()
                .map(|(k, v)| {
                    Ok((
                        k.into_text().map_err(|_| anyhow::anyhow!("bad key"))?,
                        convert(v, d + 1)?,
                    ))
                })
                .collect::<Result<_>>()?,
        )),
        Cbor::Array(a) => Ok(Value::Array(
            a.into_iter()
                .map(|v| convert(v, d + 1))
                .collect::<Result<_>>()?,
        )),
        other => Ok(serde_json::to_value(other)?),
    }
}

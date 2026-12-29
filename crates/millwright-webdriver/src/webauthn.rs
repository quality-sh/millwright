use crate::{actions, browser, invalid, json, text, Fault, Result, Value};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine,
};

fn binary(v: &Value) -> Result {
    let s = text(v)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(s)
        .or_else(|_| URL_SAFE.decode(s))
        .map_err(|_| invalid())?;
    Ok(json!(STANDARD.encode(bytes)))
}

fn options(b: &Value) -> Result {
    let (protocol, version) = match text(&b["protocol"])? {
        "ctap1/u2f" => ("u2f", "ctap2_0"),
        "ctap2" => ("ctap2", "ctap2_0"),
        "ctap2_1" => ("ctap2", "ctap2_1"),
        _ => return Err(invalid()),
    };
    let transport = text(&b["transport"])?;
    if !matches!(transport, "usb" | "ble" | "nfc" | "internal" | "hybrid") {
        return Err(invalid());
    }
    let mut o = json!({"protocol":protocol,"ctap2Version":version,"transport":transport,"automaticPresenceSimulation":true});
    for key in [
        "hasResidentKey",
        "hasUserVerification",
        "isUserConsenting",
        "isUserVerified",
    ] {
        if let Some(v) = b.get(key) {
            let field = if key == "isUserConsenting" {
                "automaticPresenceSimulation"
            } else {
                key
            };
            o[field] = json!(v.as_bool().ok_or_else(invalid)?);
        }
    }
    if let Some(ext) = b.get("extensions") {
        for item in ext.as_array().ok_or_else(invalid)? {
            let k = match text(item)? {
                "largeBlob" => "hasLargeBlob",
                "credBlob" => "hasCredBlob",
                "minPinLength" => "hasMinPinLength",
                "prf" => "hasPrf",
                _ => continue,
            };
            o[k] = json!(true)
        }
    }
    Ok(o)
}

const BINARY_FIELDS: [&str; 4] = ["credentialId", "privateKey", "userHandle", "largeBlob"];
#[test]
fn credential_encoding_and_required_fields() {
    let mut b = json!({"credentialId":"-_8","isResidentCredential":true,"signCount":1,"rpId":"example.com","privateKey":"AA"});
    assert!(credential(&b).is_err());
    b["userHandle"] = json!("YQ");
    let c = credential(&b).unwrap();
    assert_eq!(c["credentialId"], "+/8=");
    assert_eq!(decode(json!([c])).unwrap()[0], b);
}
fn credential(b: &Value) -> Result {
    let resident = b["isResidentCredential"].as_bool().ok_or_else(invalid)?;
    let count = actions::integer(&b["signCount"], 0, u32::MAX.into())?;
    let mut c = json!({"rpId":text(&b["rpId"])?,"isResidentCredential":resident,"signCount":count});
    for k in BINARY_FIELDS {
        if b.get(k).is_some()
            || matches!(k, "privateKey" | "credentialId")
            || k == "userHandle" && resident
        {
            c[k] = binary(&b[k])?;
        }
    }
    Ok(c)
}

fn decode(mut credentials: Value) -> Result {
    for c in credentials
        .as_array_mut()
        .ok_or_else(|| Fault::internal("missing credentials"))?
    {
        for k in BINARY_FIELDS {
            if let Some(s) = c[k].as_str() {
                c[k] = json!(URL_SAFE_NO_PAD.encode(STANDARD.decode(s).map_err(Fault::internal)?));
            }
        }
    }
    Ok(credentials)
}

pub async fn execute(page: &browser::Page, verb: &str, path: &[&str], b: &Value) -> Result {
    if verb == "POST" && path.is_empty() {
        let o = options(b)?;
        page.call("WebAuthn.enable", json!({})).await?;
        let r = page
            .call("WebAuthn.addVirtualAuthenticator", json!({"options":o}))
            .await?;
        return Ok(r["authenticatorId"].clone());
    }
    let Some((id, rest)) = path.split_first() else {
        return Err(Fault::new("unknown command"));
    };
    let mut p = json!({"authenticatorId":id});
    let method = match (verb, rest) {
        ("DELETE", []) => "removeVirtualAuthenticator",
        ("GET", ["credentials"]) => "getCredentials",
        ("DELETE", ["credentials"]) => "clearCredentials",
        ("POST", ["credential"]) => {
            p["credential"] = credential(b)?;
            "addCredential"
        }
        ("DELETE", ["credentials", cid]) => {
            p["credentialId"] = binary(&json!(cid))?;
            "removeCredential"
        }
        ("POST", ["uv"]) => {
            p["isUserVerified"] = json!(b["isUserVerified"].as_bool().ok_or_else(invalid)?);
            "setUserVerified"
        }
        ("POST", ["credentials", cid, "props"]) => {
            p["credentialId"] = binary(&json!(cid))?;
            for k in ["backupEligibility", "backupState"] {
                if let Some(v) = b.get(k) {
                    p[k] = json!(v.as_bool().ok_or_else(invalid)?);
                }
            }
            if let Some(n) = b.get("signCount") {
                p["signCount"] = json!(actions::integer(n, 0, u32::MAX.into())?);
            }
            "setCredentialProperties"
        }
        _ => return Err(Fault::new("unknown command")),
    };
    uuid::Uuid::parse_str(id).map_err(|_| invalid())?;
    let mut r = page.call(&format!("WebAuthn.{method}"), p).await?;
    if method == "getCredentials" {
        decode(r["credentials"].take())
    } else {
        Ok(Value::Null)
    }
}

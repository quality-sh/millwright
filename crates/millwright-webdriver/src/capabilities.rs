use crate::{actions, invalid, json, state, text, Fault, Result, Value};

pub fn timeouts(value: &Value, strict: bool) -> Result {
    let mut result = json!({});
    for (key, v) in value.as_object().ok_or_else(invalid)? {
        if !matches!(key.as_str(), "script" | "pageLoad" | "implicit") {
            if strict {
                return Err(invalid());
            }
            continue;
        }
        result[key] = if key == "script" && v.is_null() {
            Value::Null
        } else {
            json!(actions::integer(v, 0, actions::MAX)?)
        };
    }
    Ok(result)
}

fn proxy(v: &Value) -> Result<()> {
    let kind = text(&v["proxyType"])?;
    for (k, field) in v.as_object().ok_or_else(invalid)? {
        let valid = match k.as_str() {
            "proxyType" => matches!(kind, "pac" | "manual" | "direct" | "system" | "autodetect"),
            "proxyAutoconfigUrl" => kind == "pac" && url::Url::parse(text(field)?).is_ok(),
            "httpProxy" | "sslProxy" | "ftpProxy" | "socksProxy" => {
                kind == "manual" && field.is_string()
            }
            "noProxy" => {
                kind == "manual"
                    && field
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string))
            }
            "socksVersion" => kind == "manual" && field.as_u64().is_some_and(|n| n <= 255),
            _ => false,
        };
        if !valid {
            return Err(invalid());
        }
    }
    if kind == "pac" && v.get("proxyAutoconfigUrl").is_none()
        || v.get("socksProxy").is_some() != v.get("socksVersion").is_some()
    {
        return Err(invalid());
    }
    Ok(())
}

use crate::{browser::ContextOptions, chrome_options::ChromeOptions};
use std::path::Path;
pub fn context(v: &Value) -> Result<ContextOptions> {
    let mut result = ContextOptions::default();
    match v["proxyType"].as_str() {
        None | Some("system") => (),
        Some("direct") => result.proxy_server = Some("direct://".into()),
        Some("manual") => {
            let mut parts = Vec::new();
            for (key, scheme) in [
                ("httpProxy", "http"),
                ("sslProxy", "https"),
                ("ftpProxy", "ftp"),
                ("socksProxy", "socks"),
            ] {
                if let Some(addr) = v[key].as_str() {
                    let authority = addr
                        .parse::<axum::http::uri::Authority>()
                        .map_err(|_| invalid())?;
                    if authority.host().is_empty() || addr.contains(['@', ',', ';', '=']) {
                        return Err(invalid());
                    }
                    if scheme == "socks" {
                        let version = v["socksVersion"]
                            .as_u64()
                            .filter(|n| matches!(n, 4 | 5))
                            .ok_or_else(invalid)?;
                        parts.push(format!("socks=socks{version}://{addr}"));
                    } else {
                        parts.push(format!("{scheme}={addr}"));
                    }
                }
            }
            if parts.is_empty() {
                return Err(invalid());
            }
            result.proxy_server = Some(parts.join(";"));
            if let Some(list) = v["noProxy"].as_array() {
                result.bypass = list.iter().map(text).collect::<Result<Vec<_>>>()?.join(";");
            }
        }
        _ => return Err(invalid()),
    }
    Ok(result)
}
fn validate(v: &Value, root: Option<&Path>, packed: bool) -> Result {
    let mut out = json!({});
    for (key, value) in v.as_object().ok_or_else(invalid)? {
        if value.is_null() {
            continue;
        }
        match key.as_str() {
            "browserName" | "browserVersion" | "platformName" => {
                text(value)?;
            }
            "acceptInsecureCerts"
            | "strictFileInteractability"
            | "webSocketUrl"
            | "setWindowRect" => {
                value.as_bool().ok_or_else(invalid)?;
            }
            "pageLoadStrategy" if matches!(text(value)?, "normal" | "eager" | "none") => (),
            "proxy" => proxy(value)?,
            "timeouts" => {
                timeouts(value, true)?;
            }
            "unhandledPromptBehavior" => {
                state::behavior(value)?;
            }
            "goog:chromeOptions" => {
                ChromeOptions::parse(v, root, packed)?;
            }
            k if k.contains(':') => (),
            _ => return Err(invalid()),
        }
        out[key] = value.clone();
    }
    Ok(out)
}

#[cfg(test)]
pub fn select(caps: &Value, version: &str) -> Result {
    select_for(caps, version, None, false).map(|v| v.0)
}
pub fn select_for(
    caps: &Value,
    version: &str,
    root: Option<&Path>,
    packed: bool,
) -> Result<(Value, ChromeOptions, ContextOptions)> {
    let caps = caps.as_object().ok_or_else(invalid)?;
    let always = validate(caps.get("alwaysMatch").unwrap_or(&json!({})), root, packed)?;
    if packed && always["webSocketUrl"] == true {
        return Err(invalid());
    }
    let default = json!([{}]);
    let choices = caps
        .get("firstMatch")
        .unwrap_or(&default)
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(invalid)?;
    let mut selected = None;
    for choice in choices {
        let mut merged = match validate(choice, root, packed) {
            Ok(v) => v,
            Err(_)
                if choices.len() > 1
                    && choice.get("goog:chromeOptions").is_some()
                    && ChromeOptions::parse(choice, root, packed).is_err() =>
            {
                continue
            }
            Err(e) => return Err(e),
        };
        for (k, v) in always.as_object().unwrap() {
            if merged.get(k).is_some() {
                return Err(invalid());
            }
            merged[k] = v.clone();
        }
        let (Ok(options), Ok(context)) = (
            ChromeOptions::parse(&merged, root, packed),
            context(&merged["proxy"]),
        ) else {
            if choices.len() == 1 {
                return Err(invalid());
            }
            continue;
        };
        if selected.is_none()
            && merged["setWindowRect"] != false
            && merged["browserName"].as_str().is_none_or(|s| s == "chrome")
            && merged["platformName"]
                .as_str()
                .is_none_or(|s| s == std::env::consts::OS)
            && merged["browserVersion"]
                .as_str()
                .is_none_or(|s| s == version)
        {
            selected = Some((merged, options, context))
        }
    }
    selected.ok_or_else(|| Fault::new("session not created"))
}

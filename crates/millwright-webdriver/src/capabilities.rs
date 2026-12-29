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

fn validate(v: &Value) -> Result {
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
            k if k.contains(':') => (),
            _ => return Err(invalid()),
        }
        out[key] = value.clone();
    }
    Ok(out)
}

pub fn select(caps: &Value, version: &str) -> Result {
    let caps = caps.as_object().ok_or_else(invalid)?;
    let always = validate(caps.get("alwaysMatch").unwrap_or(&json!({})))?;
    let default = json!([{}]);
    let choices = caps
        .get("firstMatch")
        .unwrap_or(&default)
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(invalid)?;
    let mut selected = None;
    for choice in choices {
        let mut merged = validate(choice)?;
        for (k, v) in always.as_object().unwrap() {
            if merged.get(k).is_some() {
                return Err(invalid());
            }
            merged[k] = v.clone();
        }
        if selected.is_none()
            && merged["browserName"].as_str().is_none_or(|s| s == "chrome")
            && merged["platformName"]
                .as_str()
                .is_none_or(|s| s.eq_ignore_ascii_case(std::env::consts::OS))
            && merged["browserVersion"]
                .as_str()
                .is_none_or(|s| s == version)
        {
            selected = Some(merged)
        }
    }
    selected.ok_or_else(|| Fault::new("session not created"))
}

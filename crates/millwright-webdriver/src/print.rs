use crate::{actions, browser, invalid, json, text, Result, Value};

fn range(v: &Value) -> Result<String> {
    let number = |s: &str| {
        s.parse::<u32>()
            .ok()
            .filter(|n| *n > 0 && s.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(invalid)
    };
    if v.is_number() {
        return Ok(actions::integer(v, 1, u32::MAX.into())?.to_string());
    }
    let s = text(v)?;
    if let Some((a, b)) = s.split_once('-') {
        let start = if a.is_empty() { 1 } else { number(a)? };
        let end = if b.is_empty() { u32::MAX } else { number(b)? };
        if start > end || s == "-" {
            return Err(invalid());
        }
    } else {
        number(s)?;
    }
    Ok(s.into())
}

fn options(b: &Value) -> Result {
    let mut p = json!({});
    for (key, v) in b.as_object().ok_or_else(invalid)? {
        match key.as_str() {
            "orientation" => {
                p["landscape"] = json!(match text(v)? {
                    "portrait" => false,
                    "landscape" => true,
                    _ => return Err(invalid()),
                })
            }
            "background" => p["printBackground"] = json!(v.as_bool().ok_or_else(invalid)?),
            "shrinkToFit" => p["preferCSSPageSize"] = json!(!v.as_bool().ok_or_else(invalid)?),
            "scale" => {
                p["scale"] = json!(v
                    .as_f64()
                    .filter(|s| (0.1..=2.).contains(s))
                    .ok_or_else(invalid)?)
            }
            "pageRanges" => {
                p["pageRanges"] = json!(v
                    .as_array()
                    .ok_or_else(invalid)?
                    .iter()
                    .map(range)
                    .collect::<Result<Vec<_>>>()?
                    .join(","))
            }
            "page" | "margin" if !v.is_object() => return Err(invalid()),
            _ => (),
        }
    }
    for (group, key, field, default) in [
        ("page", "width", "paperWidth", 21.59),
        ("page", "height", "paperHeight", 27.94),
        ("margin", "top", "marginTop", 1.),
        ("margin", "bottom", "marginBottom", 1.),
        ("margin", "left", "marginLeft", 1.),
        ("margin", "right", "marginRight", 1.),
    ] {
        let cm = b[group]
            .get(key)
            .map(|v| v.as_f64().ok_or_else(invalid))
            .transpose()?
            .unwrap_or(default);
        if cm < 0. || group == "page" && cm < 2.54 / 72. {
            return Err(invalid());
        }
        p[field] = json!(cm / 2.54);
    }
    Ok(p)
}

#[test]
fn print_units_and_ranges() {
    let p = options(&json!({"page":{"width":25.4},"pageRanges":[1,"3-","-2"]})).unwrap();
    assert_eq!(p["paperWidth"], 10.);
    assert_eq!(p["pageRanges"], "1,3-,-2");
    for value in [
        json!({"pageRanges":["4-2"]}),
        json!({"page":false}),
        json!({"scale":0}),
        json!({"background":1}),
    ] {
        assert!(options(&value).is_err());
    }
}

pub async fn execute(page: &browser::Page, b: &Value) -> Result {
    let pdf = page
        .call("Page.printToPDF", options(b)?)
        .await
        .map_err(|e| {
            if e.1.contains("Invalid") || e.1.contains("range") {
                invalid()
            } else {
                e
            }
        })?;
    Ok(pdf["data"].clone())
}

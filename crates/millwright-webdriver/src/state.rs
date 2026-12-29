use crate::{invalid, json, Result, Value};
pub fn behavior(v: &Value) -> Result<Value> {
    if v.is_null() {
        return Ok(json!("dismiss and notify"));
    }
    let valid = |v: &Value| {
        matches!(
            v.as_str(),
            Some("accept" | "dismiss" | "ignore" | "accept and notify" | "dismiss and notify")
        )
    };
    if valid(v)
        || v.as_object().is_some_and(|o| {
            o.iter().all(|(k, v)| {
                matches!(
                    k.as_str(),
                    "default" | "alert" | "confirm" | "beforeUnload" | "prompt" | "file"
                ) && valid(v)
            })
        })
    {
        Ok(v.clone())
    } else {
        Err(invalid())
    }
}

#[test]
fn invalid_prompt() {
    assert!(behavior(&json!("perhaps")).is_err());
}

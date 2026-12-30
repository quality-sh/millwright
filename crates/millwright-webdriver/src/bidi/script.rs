use super::events::{display, primitive};
use millwright_engine::{browser::Page, invalid, text, Fault, Result};
use serde_json::{json, Value};
use time::{format_description::well_known::Iso8601, Date, OffsetDateTime, PrimitiveDateTime};
use uuid::Uuid;

fn valid_date(value: &str) -> bool {
    if value.contains('T') {
        OffsetDateTime::parse(value, &Iso8601::DEFAULT).is_ok()
            || PrimitiveDateTime::parse(value, &Iso8601::DEFAULT).is_ok()
    } else {
        Date::parse(value, &Iso8601::DEFAULT).is_ok()
    }
}
fn valid_bigint(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    !digits.is_empty() && digits.bytes().all(|c| c.is_ascii_digit())
}

fn remote(value: &Value, context: &str) -> Value {
    let mut result = json!({"type":value["type"]});
    if let Some(reference) = value.get("weakLocalObjectReference") {
        result["internalId"] = json!(reference.to_string());
    }
    let Some(v) = value.get("value") else {
        return result;
    };
    result["value"] = match value["type"].as_str() {
        Some("array" | "set" | "nodelist" | "htmlcollection") => Value::Array(
            v.as_array()
                .into_iter()
                .flatten()
                .map(|item| remote(item, context))
                .collect(),
        ),
        Some("object" | "map") => Value::Array(
            v.as_array()
                .into_iter()
                .flatten()
                .map(|pair| {
                    let key = if pair[0].is_string() {
                        pair[0].clone()
                    } else {
                        remote(&pair[0], context)
                    };
                    json!([key, remote(&pair[1], context)])
                })
                .collect(),
        ),
        Some("node") => {
            let mut node = v.clone();
            if let Some(id) = node.as_object_mut().and_then(|o| o.remove("backendNodeId")) {
                result["sharedId"] = json!(format!("{context}:{id}"));
            }
            if let Some(children) = node["children"].as_array() {
                node["children"] =
                    Value::Array(children.iter().map(|c| remote(c, context)).collect());
            }
            if node["shadowRoot"].is_object() {
                node["shadowRoot"] = remote(&node["shadowRoot"], context)
            }
            node
        }
        Some("window") => json!({"context":v["context"]}),
        _ => v.clone(),
    };
    result
}

fn local(arg: &Value, context: &str, nodes: &mut Vec<u64>) -> Result<String> {
    if let Some(shared) = arg.get("sharedId") {
        let (target, id) = text(shared)?
            .rsplit_once(':')
            .ok_or_else(|| Fault::new("no such node"))?;
        if target != context {
            return Err(Fault::new("no such node"));
        }
        let index = nodes.len();
        nodes.push(id.parse().map_err(|_| Fault::new("no such node"))?);
        return Ok(format!("arguments[{index}]"));
    }
    let v = &arg["value"];
    Ok(match text(&arg["type"])? {
        "undefined" => "undefined".into(),
        "null" => "null".into(),
        "string" if v.is_string() => v.to_string(),
        "boolean" if v.is_boolean() => v.to_string(),
        "number" if v.is_number() => v.to_string(),
        "number" if matches!(v.as_str(), Some("Infinity" | "-Infinity" | "NaN" | "-0")) => {
            text(v)?.into()
        }
        "bigint" if v.as_str().is_some_and(valid_bigint) => format!("BigInt({v})"),
        "date" if v.as_str().is_some_and(valid_date) => format!("new Date({v})"),
        "array" | "set" => {
            let items = v
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .map(|item| local(item, context, nodes))
                .collect::<Result<Vec<_>>>()?
                .join(",");
            if arg["type"] == "set" {
                format!("new Set([{items}])")
            } else {
                format!("[{items}]")
            }
        }
        "object" | "map" => {
            let entries = v
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .map(|pair| {
                    if !pair.as_array().is_some_and(|items| items.len() == 2) {
                        return Err(invalid());
                    }
                    let key = if pair[0].is_string() {
                        pair[0].to_string()
                    } else {
                        local(&pair[0], context, nodes)?
                    };
                    Ok(format!("[{key},{}]", local(&pair[1], context, nodes)?))
                })
                .collect::<Result<Vec<_>>>()?
                .join(",");
            if arg["type"] == "map" {
                format!("new Map([{entries}])")
            } else {
                format!("Object.fromEntries([{entries}])")
            }
        }
        _ => return Err(invalid()),
    })
}

pub enum Operation {
    Evaluate,
    CallFunction,
}

async fn run(page: &Page, method: Operation, p: &Value, group: &str, document: &str) -> Result {
    let options = &p["serializationOptions"];
    let mut params = json!({
        "objectGroup":group,
        "awaitPromise":p["awaitPromise"].as_bool().ok_or_else(invalid)?,
        "userGesture":p["userActivation"].as_bool().unwrap_or(false),
        "serializationOptions":{"serialization":"deep","maxDepth":options["maxObjectDepth"].as_u64().unwrap_or(32),
        "additionalParameters":{"maxNodeDepth":options["maxDomDepth"].as_u64().unwrap_or(0)}}
    });
    if matches!(method, Operation::Evaluate) {
        params["expression"] = json!(text(&p["expression"])?);
        return page.call("Runtime.evaluate", params).await;
    }
    let declaration = text(&p["functionDeclaration"])?;
    let mut nodes = Vec::new();
    let this = p
        .get("this")
        .map(|v| local(v, document, &mut nodes))
        .transpose()?
        .unwrap_or_else(|| "undefined".into());
    let mut args = Vec::new();
    if let Some(values) = p.get("arguments") {
        for arg in values.as_array().ok_or_else(invalid)? {
            args.push(local(arg, document, &mut nodes)?)
        }
    }
    let global = page
        .call(
            "Runtime.evaluate",
            json!({"expression":"globalThis","objectGroup":group}),
        )
        .await?;
    params["objectId"] = global["result"]["objectId"].clone();
    params["functionDeclaration"] = json!(format!(
        "function(){{return Reflect.apply(({declaration}\n),{this},[{}])}}",
        args.join(",")
    ));
    let mut arguments = Vec::new();
    for node in nodes {
        let object = page
            .call(
                "DOM.resolveNode",
                json!({"backendNodeId":node,"objectGroup":group}),
            )
            .await
            .map_err(|_| Fault::new("no such node"))?;
        let id = object["object"]["objectId"]
            .as_str()
            .ok_or_else(|| Fault::new("no such node"))?;
        arguments.push(json!({"objectId":id}));
    }
    params["arguments"] = Value::Array(arguments);
    page.call("Runtime.callFunctionOn", params).await
}

struct Group<'a> {
    page: &'a Page,
    id: String,
}
impl Drop for Group<'_> {
    fn drop(&mut self) {
        let Ok(page) = self.page.isolated_view() else {
            return;
        };
        let id = std::mem::take(&mut self.id);
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                page.call("Runtime.releaseObjectGroup", json!({"objectGroup":id})),
            )
            .await;
        });
    }
}
pub async fn execute(page: &Page, method: Operation, p: &Value) -> Result {
    if let Some(sandbox) = p["target"].get("sandbox") {
        text(sandbox)?;
        return Err(Fault::new("unsupported operation"));
    }
    let realm = page.loader().unwrap_or_else(|| page.handle.clone());
    let document = format!("{}:{realm}", page.handle);
    let group = Group {
        page,
        id: Uuid::new_v4().to_string(),
    };
    let response = run(page, method, p, &group.id, &document).await?;
    if let Some(details) = response.get("exceptionDetails") {
        let thrown = &details["exception"];
        let message = if thrown.is_object() {
            display(thrown)
        } else {
            details["text"].as_str().unwrap_or_default().into()
        };
        let exception = if let Some(deep) = thrown.get("deepSerializedValue") {
            remote(deep, &document)
        } else if thrown.is_object() {
            primitive(thrown)
        } else {
            json!({"type":"error"})
        };
        return Ok(json!({"type":"exception","realm":realm,"exceptionDetails":{
            "text":message,"lineNumber":details["lineNumber"],"columnNumber":details["columnNumber"],
            "stackTrace":{"callFrames":details["stackTrace"]["callFrames"].as_array().cloned().unwrap_or_default()},
            "exception":exception}}));
    }
    let value = &response["result"]["deepSerializedValue"];
    if !value.is_object() {
        return Err(Fault::internal("Missing serialized result"));
    }
    Ok(json!({"type":"success","realm":realm,"result":remote(value,&document)}))
}

#[cfg(test)]
mod tests {
    use super::local;
    use serde_json::json;
    #[test]
    fn reject_invalid_local_values_and_foreign_nodes() {
        for arg in [
            json!({"type":"bigint","value":"1n"}),
            json!({"type":"date","value":"2025-02-29"}),
            json!({"type":"object","value":[["x",{"type":"null"},1]]}),
            json!({"type":"map","value":[["bad"]]}),
        ] {
            assert_eq!(
                local(&arg, "a:loader", &mut vec![]).unwrap_err().0,
                "invalid argument"
            );
        }
        for shared in ["b:loader:1", "a:old:1"] {
            assert_eq!(
                local(&json!({"sharedId":shared}), "a:loader", &mut vec![])
                    .unwrap_err()
                    .0,
                "no such node"
            );
        }
        assert!(local(&json!({"sharedId":"a:loader:1"}), "a:loader", &mut vec![]).is_ok());
    }
}

use crate::{bidi::script, Session};
use millwright_engine::{
    browser::{LoadStrategy, Page},
    invalid, text, Fault, Result,
};
use serde_json::{json, Value};
use std::time::Duration;

fn info(tree: &Value, depth: u64) -> Value {
    let frame = &tree["frame"];
    let children = (depth > 0).then(|| {
        tree["childFrames"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|child| info(child, depth - 1))
            .collect::<Vec<_>>()
    });
    json!({"context":frame["id"],"url":frame["url"],"children":children,"userContext":"default","clientWindow":frame["id"],"originalOpener":null})
}

pub async fn tree(page: &mut Page, p: &Value) -> Result {
    let depth = p
        .get("maxDepth")
        .map(|d| d.as_u64().ok_or_else(invalid))
        .transpose()?
        .unwrap_or(u64::MAX);
    let handles = match p.get("root") {
        Some(root) => vec![text(root)?.to_owned()],
        None => page.handles(),
    };
    let mut contexts = Vec::new();
    for handle in handles {
        let target = page.target(&handle).await?;
        let tree = target.call("Page.getFrameTree", json!({})).await?;
        let mut root = info(&tree["frameTree"], depth);
        root["parent"] = Value::Null;
        contexts.push(root);
    }
    Ok(json!({"contexts":contexts}))
}

pub async fn create(session: &mut Session, p: &Value) -> Result {
    let window = match text(&p["type"])? {
        "tab" => false,
        "window" => true,
        _ => return Err(invalid()),
    };
    if let Some(reference) = p.get("referenceContext") {
        if !session
            .page
            .handles()
            .contains(&text(reference)?.to_owned())
        {
            return Err(Fault::new("no such window"));
        }
    }
    let id = session.page.create(window).await?;
    let page = session.page.target(&id).await?;
    session.options.apply(&page).await?;
    Ok(json!({"context":id}))
}

pub enum Operation {
    Navigate,
    CaptureScreenshot,
    LocateNodes,
}

pub async fn command(mut page: Page, method: Operation, p: &Value) -> Result {
    match method {
        Operation::Navigate => {
            let url = text(&p["url"])?;
            url::Url::parse(url).map_err(|_| invalid())?;
            page.strategy = match p.get("wait").map(text).transpose()?.unwrap_or("none") {
                "none" => LoadStrategy::None,
                "interactive" => LoadStrategy::Eager,
                "complete" => LoadStrategy::Normal,
                _ => return Err(invalid()),
            };
            let params = json!({"url":url});
            let navigation = if page.strategy == LoadStrategy::None {
                let response = page.call("Page.navigate", params).await?;
                if let Some(error) = response["errorText"].as_str() {
                    return Err(Fault::internal(error));
                }
                response["loaderId"].clone()
            } else {
                page.navigate("Page.navigate", params, Duration::from_secs(55))
                    .await?;
                json!(page.loader())
            };
            Ok(json!({"navigation":navigation,"url":url}))
        }
        Operation::CaptureScreenshot => {
            let format = match p["format"]["type"].as_str().unwrap_or("image/png") {
                "image/png" => "png",
                "image/jpeg" => "jpeg",
                "image/webp" => "webp",
                _ => return Err(invalid()),
            };
            let mut options = json!({"format":format});
            if let Some(q) = p["format"].get("quality") {
                let q = q
                    .as_f64()
                    .filter(|v| (0.0..=1.0).contains(v))
                    .ok_or_else(invalid)?;
                options["quality"] = json!((100.0 * q).round() as u32);
            }
            if p["origin"] == "document" {
                let metrics = page.call("Page.getLayoutMetrics", json!({})).await?;
                options["clip"] = metrics["cssContentSize"].clone();
                options["clip"]["scale"] = json!(1);
                options["captureBeyondViewport"] = json!(true);
            }
            page.call("Page.captureScreenshot", options).await
        }
        Operation::LocateNodes => {
            let locator = &p["locator"];
            let selector = json!(text(&locator["value"])?);
            let max = p
                .get("maxNodeCount")
                .map(|n| n.as_u64().filter(|v| *v > 0).ok_or_else(invalid))
                .transpose()?
                .unwrap_or(u64::MAX);
            let expression=match text(&locator["type"])?{
                "css"=>format!("Array.from(document.querySelectorAll({selector})).slice(0,{max})"),
                "xpath"=>format!("(()=>{{const s=document.evaluate({selector},document,null,7);return Array.from({{length:Math.min(s.snapshotLength,{max})}},(_,i)=>s.snapshotItem(i))}})()"),
                _=>return Err(Fault::new("unsupported operation"))
            };
            let result = script::execute(
                &page,
                script::Operation::Evaluate,
                &json!({"expression":expression,"awaitPromise":false}),
            )
            .await?;
            if result["type"] == "exception" {
                return Err(Fault::new("invalid selector"));
            }
            Ok(json!({"nodes":result["result"]["value"]}))
        }
    }
}

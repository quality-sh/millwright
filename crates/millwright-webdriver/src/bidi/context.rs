use crate::{bidi::script, chrome_options::ChromeOptions};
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

pub async fn target(page: &Page, options: &ChromeOptions, handle: &str) -> Result<Page> {
    let target = page.target(handle).await?;
    options.apply(&target).await?;
    Ok(target)
}
pub async fn tree(page: &Page, options: &ChromeOptions, p: &Value) -> Result {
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
        let target = target(page, options, &handle).await?;
        let tree = target.call("Page.getFrameTree", json!({})).await?;
        let mut root = info(&tree["frameTree"], depth);
        root["parent"] = Value::Null;
        contexts.push(root);
    }
    Ok(json!({"contexts":contexts}))
}

pub async fn create(page: &Page, options: &ChromeOptions, p: &Value) -> Result {
    let window = match text(&p["type"])? {
        "tab" => false,
        "window" => true,
        _ => return Err(invalid()),
    };
    if let Some(reference) = p.get("referenceContext") {
        if !page.handles().contains(&text(reference)?.to_owned()) {
            return Err(Fault::new("no such window"));
        }
    }
    let id = page.create(window).await?;
    target(page, options, &id).await?;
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
            let tree = page.call("Page.getFrameTree", json!({})).await?;
            let frame = &tree["frameTree"]["frame"];
            let url = if navigation.is_null() || navigation == frame["loaderId"] {
                format!(
                    "{}{}",
                    text(&frame["url"])?,
                    frame["urlFragment"].as_str().unwrap_or_default()
                )
            } else {
                url.to_owned()
            };
            Ok(json!({"navigation":navigation,"url":url}))
        }
        Operation::CaptureScreenshot => {
            let origin = p.get("origin").map(text).transpose()?.unwrap_or("viewport");
            if !matches!(origin, "document" | "viewport") {
                return Err(invalid());
            }
            let format = match p
                .get("format")
                .map(|f| text(&f["type"]))
                .transpose()?
                .unwrap_or("image/png")
            {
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
            if let Some(clip) = p.get("clip") {
                match text(&clip["type"])? {
                    "box" => {
                        let mut rect = json!({"scale":1});
                        for key in ["x", "y", "width", "height"] {
                            let n = clip[key].as_f64().ok_or_else(invalid)?;
                            if matches!(key, "width" | "height") && n <= 0.0 {
                                return Err(invalid());
                            }
                            rect[key] = json!(n);
                        }
                        if origin == "viewport" {
                            let metrics = page.call("Page.getLayoutMetrics", json!({})).await?;
                            for (key, offset) in [("x", "pageX"), ("y", "pageY")] {
                                rect[key] = json!(
                                    rect[key].as_f64().unwrap()
                                        + metrics["cssVisualViewport"][offset]
                                            .as_f64()
                                            .unwrap_or_default()
                                );
                            }
                        }
                        options["clip"] = rect;
                        options["captureBeyondViewport"] = json!(origin == "document");
                    }
                    "element" if clip["element"]["sharedId"].is_string() => {
                        return Err(Fault::new("unsupported operation"))
                    }
                    _ => return Err(invalid()),
                }
            } else if origin == "document" {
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
                "innerText"|"accessibility"|"context"=>return Err(Fault::new("unsupported operation")),
                _=>return Err(invalid())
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

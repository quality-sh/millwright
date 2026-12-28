use super::*;
use browser::Page;
use percent_encoding::percent_decode_str;
use tokio::time::{sleep, timeout, Instant};

pub struct Session {
    pub page: Page,
    pub timeouts: Value,
    frames: Vec<usize>,
    rect: Value,
    pointer: (f64, f64),
}
impl Session {
    pub fn new(mut page: Page) -> Self {
        page.start_paint();
        Self {
            page,
            timeouts: json!({"implicit":0,"pageLoad":300000,"script":30000}),
            frames: vec![],
            rect: json!({"x":0,"y":0,"width":800,"height":600}),
            pointer: (0., 0.),
        }
    }
    pub fn set_timeouts(&mut self, b: &Value) -> Result {
        let mut next = self.timeouts.clone();
        for (k, v) in b.as_object().ok_or_else(invalid)? {
            if !matches!(k.as_str(), "script" | "pageLoad" | "implicit")
                || v.as_u64().is_none_or(|n| n > 9007199254740991)
            {
                return Err(invalid());
            }
            next[k] = v.clone();
        }
        self.timeouts = next;
        Ok(Value::Null)
    }
    fn limit(&self, key: &str) -> Duration {
        Duration::from_millis(self.timeouts[key].as_u64().unwrap())
    }
    // A click can start a renderer swap between Selenium's URL polls.
    // History can expose a provisional entry, or have no active page during
    // the swap. Read the committed document and retry only this read.
    async fn current_url(&self) -> Result {
        let read = async {
            loop {
                let reply = self.page.call("Runtime.evaluate", json!({
                    "expression":"document.readyState === 'complete' ? location.href : null",
                    "returnByValue":true
                })).await;
                match reply {
                    Ok(r) if r["result"]["value"].is_string() => {
                        return Ok(r["result"]["value"].clone())
                    }
                    Ok(_) => (),
                    Err(e)
                        if [
                            "Not attached to an active page",
                            "context was destroyed",
                            "Cannot find context",
                            "Inspected target navigated",
                        ]
                        .iter()
                        .any(|msg| e.1.contains(msg)) => {}
                    Err(e) => return Err(e),
                }
                sleep(Duration::from_millis(15)).await;
            }
        };
        timeout(self.limit("pageLoad"), read)
            .await
            .map_err(|_| Fault::new("timeout"))?
    }
    async fn dom(&self, op: &str, b: &Value, id: &str, name: &str) -> Result {
        let frames = if matches!(op, "title" | "url") {
            &[][..]
        } else {
            &self.frames[..]
        };
        let args = json!([frames, op, b, id, name]);
        let expression = format!("window['{}'](...{})", self.page.slot, args);
        let reply=self.page.call("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true})).await?;
        if !reply["exceptionDetails"].is_null() {
            return Err(Fault::detail(
                "javascript error",
                &reply["exceptionDetails"],
            ));
        }
        let r = &reply["result"]["value"];
        if let Some(e) = r["error"].as_str() {
            return Err(Fault::detail(e, r["message"].as_str().unwrap_or(e)));
        }
        Ok(r["value"].clone())
    }
    async fn find(&self, op: &str, b: &Value, id: &str) -> Result {
        text(&b["using"])?;
        text(&b["value"])?;
        let until = Instant::now() + self.limit("implicit");
        loop {
            let result = self.dom(op, b, id, "").await?;
            if !result.is_null() && result.as_array().is_none_or(|a| !a.is_empty()) {
                return Ok(result);
            }
            if Instant::now() >= until {
                return if op == "elements" {
                    Ok(result)
                } else {
                    Err(Fault::new("no such element"))
                };
            }
            sleep(Duration::from_millis(25)).await;
        }
    }
    async fn navigation(&mut self, op: &str, b: &Value) -> Result {
        self.frames.clear();
        let (method, params) = match op {
            "url" => ("Page.navigate", json!({"url":text(&b["url"])?})),
            "refresh" => ("Page.reload", json!({})),
            _ => {
                let history = self
                    .page
                    .call("Page.getNavigationHistory", json!({}))
                    .await?;
                let index = history["currentIndex"].as_i64().ok_or_else(invalid)?
                    + if op == "back" { -1 } else { 1 };
                let entry = &history["entries"][index as usize]["id"];
                if entry.is_null() {
                    return Ok(Value::Null);
                }
                ("Page.navigateToHistoryEntry", json!({"entryId":entry}))
            }
        };
        self.page
            .navigate(method, params, self.limit("pageLoad"))
            .await
    }
    async fn cookie(&self, verb: &str, name: Option<&str>, b: &Value) -> Result {
        let url = self.dom("url", &Value::Null, "", "").await?;
        if verb == "POST" && name.is_none() {
            let mut c = b["cookie"].clone();
            text(&c["name"])?;
            text(&c["value"])?;
            c["url"] = url;
            if !c["expiry"].is_null() {
                c["expires"] = c["expiry"].take();
            }
            if c["path"].is_null() {
                c["path"] = json!("/")
            }
            let result = self.page.call("Network.setCookie", c).await?;
            if result["success"] != true {
                return Err(Fault::new("unable to set cookie"));
            }
            return Ok(Value::Null);
        }
        let response = self
            .page
            .call("Network.getCookies", json!({"urls":[url]}))
            .await?;
        let mut list = vec![];
        for c in response["cookies"].as_array().ok_or_else(invalid)? {
            if name.is_some_and(|n| c["name"] != n) {
                continue;
            }
            if verb == "DELETE" {
                self.page
                    .call(
                        "Network.deleteCookies",
                        json!({"name":c["name"],"domain":c["domain"],"path":c["path"]}),
                    )
                    .await?;
            } else {
                let mut cookie = json!({});
                for field in [
                    "name", "value", "domain", "path", "secure", "httpOnly", "sameSite",
                ] {
                    if !c[field].is_null() {
                        cookie[field] = c[field].clone()
                    }
                }
                if c["session"] == false {
                    cookie["expiry"] = json!(c["expires"].as_f64().unwrap_or_default() as u64);
                }
                if name.is_some() {
                    return Ok(cookie);
                }
                list.push(cookie);
            }
        }
        if verb == "DELETE" {
            Ok(Value::Null)
        } else if name.is_some() {
            Err(Fault::new("no such cookie"))
        } else {
            Ok(json!(list))
        }
    }
    async fn mouse(&self, kind: &str) -> Result {
        let (x, y) = self.pointer;
        self.page.call("Input.dispatchMouseEvent",json!({"type":kind,"x":x,"y":y,"button":if kind=="mouseMoved"{"none"}else{"left"},"clickCount":1})).await?;
        Ok(Value::Null)
    }
    async fn key(&self, key: &str, down: bool) -> Result {
        let (name, code, t) = match key {
            "\u{e003}" => ("Backspace", 8, ""),
            "\u{e004}" => ("Tab", 9, ""),
            "\u{e006}" | "\u{e007}" => ("Enter", 13, "\r"),
            "\u{e00c}" => ("Escape", 27, ""),
            "\u{e00d}" => (" ", 32, " "),
            _ => (key, 0, key),
        };
        self.page.call("Input.dispatchKeyEvent",json!({"type":if down{"keyDown"}else{"keyUp"},"key":name,"windowsVirtualKeyCode":code,"text":if down{t}else{""}})).await?;
        Ok(Value::Null)
    }
    async fn actions(&mut self, b: &Value) -> Result {
        let sources = b["actions"].as_array().ok_or_else(invalid)?;
        let mut tick = 0usize;
        loop {
            let mut any = false;
            let mut pause = 0;
            for s in sources {
                let Some(a) = s["actions"].get(tick) else {
                    continue;
                };
                any = true;
                match text(&a["type"])? {
                    "pause" => pause = pause.max(a["duration"].as_u64().unwrap_or_default()),
                    "keyDown" | "keyUp" => {
                        self.key(text(&a["value"])?, a["type"] == "keyDown").await?;
                    }
                    "pointerMove" => {
                        let (x, y) = if let Some(id) =
                            a["origin"]["element-6066-11e4-a52e-4f735466cecf"].as_str()
                        {
                            let p = self.dom("click", b, id, "").await?;
                            (
                                p["x"].as_f64().ok_or_else(invalid)?,
                                p["y"].as_f64().ok_or_else(invalid)?,
                            )
                        } else if a["origin"] == "pointer" {
                            self.pointer
                        } else {
                            (0., 0.)
                        };
                        self.pointer = (
                            x + a["x"].as_f64().unwrap_or_default(),
                            y + a["y"].as_f64().unwrap_or_default(),
                        );
                        self.mouse("mouseMoved").await?;
                    }
                    "pointerDown" => {
                        self.mouse("mousePressed").await?;
                    }
                    "pointerUp" => {
                        self.mouse("mouseReleased").await?;
                    }
                    _ => return Err(invalid()),
                }
            }
            if !any {
                break;
            }
            if pause > 0 {
                sleep(Duration::from_millis(pause)).await
            }
            tick += 1usize;
        }
        Ok(Value::Null)
    }
    pub async fn command(&mut self, verb: &str, path: &[&str], b: Value) -> Result {
        let p = &self.page;
        match (verb, path) {
            ("POST", [op @ ("url" | "refresh" | "back" | "forward")]) => {
                self.navigation(op, &b).await
            }
            ("GET", ["url"]) => self.current_url().await,
            ("GET", [op @ ("source" | "title")]) => self.dom(op, &b, "", "").await,
            ("GET", ["timeouts"]) => Ok(self.timeouts.clone()),
            ("POST", ["timeouts"]) => self.set_timeouts(&b),
            ("POST", ["execute", op @ ("sync" | "async")]) => {
                text(&b["script"])?;
                if !b["args"].is_array() {
                    return Err(invalid());
                }
                timeout(self.limit("script"), self.dom(op, &b, "", ""))
                    .await
                    .map_err(|_| Fault::new("script timeout"))?
            }
            ("POST", ["frame"]) => {
                if b["id"].is_null() {
                    self.frames.clear()
                } else {
                    let i = self.dom("frame", &b, "", "").await?;
                    self.frames.push(i.as_u64().ok_or_else(invalid)? as usize)
                }
                Ok(Value::Null)
            }
            ("POST", ["frame", "parent"]) => {
                self.frames.pop();
                Ok(Value::Null)
            }
            ("GET", ["window", "handles"]) => Ok(json!([p.handle])),
            ("GET", ["window"]) => Ok(json!(p.handle)),
            ("POST", ["window"]) => {
                if b["handle"] != p.handle {
                    return Err(Fault::new("no such window"));
                }
                self.frames.clear();
                Ok(Value::Null)
            }
            ("GET", ["window", "rect"]) => Ok(self.rect.clone()),
            ("POST", ["window", "rect"]) => {
                let mut r = self.rect.clone();
                for k in ["width", "height", "x", "y"] {
                    if !b[k].is_null() {
                        r[k] = json!(b[k].as_i64().ok_or_else(invalid)?)
                    }
                }
                p.call("Emulation.setDeviceMetricsOverride",json!({"width":r["width"],"height":r["height"],"deviceScaleFactor":1,"mobile":false})).await?;
                self.rect = r;
                Ok(self.rect.clone())
            }
            ("GET", ["screenshot"]) => p.screenshot().await,
            ("POST", ["actions"]) => self.actions(&b).await,
            ("DELETE", ["actions"]) => {
                self.pointer = (0., 0.);
                Ok(Value::Null)
            }
            ("GET" | "POST" | "DELETE", ["cookie"]) => self.cookie(verb, None, &b).await,
            ("GET" | "DELETE", ["cookie", name]) => {
                self.cookie(
                    verb,
                    Some(&percent_decode_str(name).decode_utf8_lossy()),
                    &b,
                )
                .await
            }
            ("POST", [op @ ("element" | "elements")]) => self.find(op, &b, "").await,
            ("POST", ["element", id, op @ ("element" | "elements")]) => self.find(op, &b, id).await,
            ("GET", ["element", id, op @ ("css" | "attribute" | "property"), name]) => {
                self.dom(op, &b, id, &percent_decode_str(name).decode_utf8_lossy())
                    .await
            }
            (
                "GET",
                ["element", id, op @ ("displayed" | "enabled" | "selected" | "text" | "name" | "rect")],
            )
            | ("POST", ["element", id, op @ "clear"]) => self.dom(op, &b, id, "").await,
            ("POST", ["element", id, "click"]) => {
                let pos = self.dom("click", &b, id, "").await?;
                self.pointer = (
                    pos["x"].as_f64().ok_or_else(invalid)?,
                    pos["y"].as_f64().ok_or_else(invalid)?,
                );
                self.mouse("mousePressed").await?;
                self.mouse("mouseReleased").await
            }
            ("POST", ["element", id, "value"]) => {
                self.dom("value", &b, id, "").await?;
                let input = text(&b["text"])?;
                for part in input.split_inclusive(|c| ('\u{e000}'..='\u{f8ff}').contains(&c)) {
                    let last = part.chars().next_back().unwrap();
                    let special = ('\u{e000}'..='\u{f8ff}').contains(&last);
                    let plain = if special {
                        &part[..part.len() - last.len_utf8()]
                    } else {
                        part
                    };
                    if !plain.is_empty() {
                        p.call("Input.insertText", json!({"text":plain})).await?;
                    }
                    if special {
                        for down in [true, false] {
                            self.key(&last.to_string(), down).await?;
                        }
                    }
                }
                Ok(Value::Null)
            }
            _ => Err(Fault::new("unknown command")),
        }
    }
}

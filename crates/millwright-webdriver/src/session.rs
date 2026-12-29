use crate::{
    actions, browser, capabilities, input, invalid, json, print, references, text, webauthn,
    Duration, Fault, HashMap, Result, Value,
};
use browser::Page;
use percent_encoding::percent_decode_str;
use tokio::time::{sleep, timeout, Instant};
mod nodes;

pub struct Session {
    pub session_end: Option<tokio::sync::oneshot::Sender<()>>,
    pub page: Page,
    pub timeouts: Value,
    frames: Vec<usize>,
    refs: references::References,
    sources: HashMap<String, String>,
    input: input::Input,
    pub prompt: Value,
    prompt_text: Option<String>,
    uploads: Vec<tempfile::TempDir>,
}
impl Session {
    pub fn new(page: Page) -> Self {
        Self {
            page,
            session_end: None,
            timeouts: json!({"implicit":0,"pageLoad":300000,"script":30000}),
            frames: vec![],
            refs: Default::default(),
            sources: Default::default(),
            input: Default::default(),
            prompt: Value::Null,
            prompt_text: None,
            uploads: vec![],
        }
    }
    pub fn set_timeouts(&mut self, b: &Value) -> Result {
        for (k, v) in capabilities::timeouts(b, false)?.as_object().unwrap() {
            self.timeouts[k] = v.clone();
        }
        Ok(Value::Null)
    }
    fn limit(&self, key: &str) -> Duration {
        Duration::from_millis(self.timeouts[key].as_u64().unwrap_or(actions::MAX as u64))
    }
    // A click can start a renderer swap between Selenium's URL polls.
    // History can expose a provisional entry, or have no active page during
    // the swap. Read the committed document and retry only this read.
    async fn current_url(&self) -> Result {
        let read = async {
            loop {
                let reply = self
                    .page
                    .call(
                        "Runtime.evaluate",
                        json!({
                            "expression":"location.href",
                            "returnByValue":true
                        }),
                    )
                    .await;
                match reply {
                    Ok(r) if r["result"]["value"].is_string() => {
                        let url = text(&r["result"]["value"])?;
                        return Ok(json!(match &self.page.site {
                            Some(site) => site.unwrap_url(url)?,
                            None => url.to_owned(),
                        }));
                    }
                    Ok(_) if self.page.dialog().is_some() => {
                        return Err(Fault::new("unexpected alert open"))
                    }
                    Ok(_) => return Err(Fault::internal("missing current document URL")),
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
        let frames = if matches!(op, "title" | "url" | "viewport") {
            &[][..]
        } else {
            &self.frames[..]
        };
        let reply = if matches!(op, "sync" | "async") {
            let expression = frames
                .iter()
                .fold("window".to_owned(), |path, i| format!("{path}.frames[{i}]"));
            let window = self
                .page
                .call("Runtime.evaluate", json!({"expression":expression}))
                .await?;
            let object =
                text(&window["result"]["objectId"]).map_err(|_| Fault::new("no such frame"))?;
            let script = text(&b["script"])?;
            let declaration=format!("function(args){{return this['{}']([],'{op}',{{args}},'','',function(){{\n{script}\n}})}}",self.page.slot);
            let result=self.page.call("Runtime.callFunctionOn",json!({"objectId":object,"functionDeclaration":declaration,"arguments":[{"value":b["args"]}],"awaitPromise":true,"returnByValue":true,"userGesture":true})).await;
            if self.page.dialog().is_none() {
                let _ = self
                    .page
                    .call("Runtime.releaseObject", json!({"objectId":object}))
                    .await;
            }
            result?
        } else {
            let args = json!([frames, op, b, id, name]);
            let expression = format!("window['{}'](...{})", self.page.slot, args);
            self.page.call("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true})).await?
        };
        if !reply["exceptionDetails"].is_null() {
            return Err(Fault::detail(
                "javascript error",
                &reply["exceptionDetails"],
            ));
        }
        self.refs
            .result(&self.page.handle, frames, &reply["result"]["value"])
    }
    async fn find(&self, op: &str, b: &Value, id: &str, scope: &str) -> Result {
        text(&b["using"])?;
        text(&b["value"])?;
        let until = Instant::now() + self.limit("implicit");
        loop {
            let result = self.dom(op, b, id, scope).await?;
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
            "url" => {
                let url = text(&b["url"])?;
                let url = match &self.page.site {
                    Some(site) => site.wrap(url)?,
                    None => url.to_owned(),
                };
                ("Page.navigate", json!({"url":url}))
            }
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
        let result = self
            .page
            .navigate(method, params, self.limit("pageLoad"))
            .await;
        self.refs.navigated(&self.page.handle);
        result
    }
    async fn cookie(&self, verb: &str, name: Option<&str>, b: &Value) -> Result {
        let url = self.dom("url", &Value::Null, "", "").await?;
        if let Some(site) = &self.page.site {
            site.unwrap_url(text(&url)?)?;
        }
        if verb == "POST" && name.is_none() {
            let mut c = b["cookie"].clone();
            if let Some(site) = &self.page.site {
                if c["domain"]
                    .as_str()
                    .is_some_and(|v| v.trim_start_matches('.') != site.host())
                {
                    return Err(Fault::new("invalid cookie domain"));
                }
                c.as_object_mut().ok_or_else(invalid)?.remove("domain");
            }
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
                if let Some(site) = &self.page.site {
                    cookie["domain"] = json!(site.host());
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
    async fn upload(&mut self, b: Value) -> Result {
        let (dir, path) = tokio::task::spawn_blocking(move || Self::extract(&b))
            .await
            .map_err(Fault::internal)??;
        self.uploads.push(dir);
        Ok(path)
    }
    fn extract(b: &Value) -> Result<(tempfile::TempDir, Value)> {
        use base64::Engine;
        use std::io::{Cursor, Read};
        let data = base64::engine::general_purpose::STANDARD
            .decode(text(&b["file"])?.replace(['\r', '\n'], ""))
            .map_err(|_| invalid())?;
        let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(|_| invalid())?;
        if zip.len() != 1 {
            return Err(invalid());
        }
        let file = zip.by_index(0).map_err(|_| invalid())?;
        let name = file.enclosed_name().ok_or_else(invalid)?;
        let dir = tempfile::tempdir().map_err(Fault::internal)?;
        let path = dir.path().join(name.file_name().ok_or_else(invalid)?);
        let mut out = std::fs::File::create(&path).map_err(Fault::internal)?;
        let max = 32 * 1024 * 1024;
        if std::io::copy(&mut file.take(max + 1), &mut out).map_err(Fault::internal)? > max {
            return Err(invalid());
        }
        Ok((dir, json!(path)))
    }
    async fn files(&self, id: &str, input: &str, multiple: bool) -> Result {
        let files: Vec<_> = input.split('\n').collect();
        if (!multiple && files.len() != 1)
            || files.iter().any(|f| !std::path::Path::new(f).is_file())
        {
            return Err(invalid());
        }
        let object = self.node(id).await?;
        let result = self
            .page
            .call(
                "DOM.setFileInputFiles",
                json!({"objectId":object,"files":files}),
            )
            .await;
        self.page
            .call("Runtime.releaseObject", json!({"objectId":object}))
            .await?;
        result?;
        Ok(Value::Null)
    }
    async fn handle_prompt(&mut self, accept: bool) -> Result {
        let mut params = json!({"accept":accept});
        if let Some(t) = self.prompt_text.take() {
            if accept {
                params["promptText"] = json!(t);
            }
        }
        self.page.handle_dialog(params).await?;
        Ok(Value::Null)
    }
    async fn target_position(&self, a: &Value) -> Result<(f64, f64)> {
        let (x, y) = if let Some(id) = a["origin"][references::ELEMENT].as_str() {
            let p = self.dom("move", a, id, "").await?;
            (
                p["x"].as_f64().ok_or_else(invalid)?,
                p["y"].as_f64().ok_or_else(invalid)?,
            )
        } else if a["origin"] == "pointer" {
            self.input.position
        } else {
            (0., 0.)
        };
        let end = (
            x + a["x"].as_f64().ok_or_else(invalid)?,
            y + a["y"].as_f64().ok_or_else(invalid)?,
        );
        let viewport = self.dom("viewport", &Value::Null, "", "").await?;
        for (coord, size) in [(end.0, &viewport[0]), (end.1, &viewport[1])] {
            if coord < 0. || coord > size.as_f64().ok_or_else(invalid)? {
                return Err(Fault::new("move target out of bounds"));
            }
        }
        Ok(end)
    }
    async fn actions(&mut self, b: &Value) -> Result {
        let sources = b["actions"].as_array().ok_or_else(invalid)?;
        actions::validate(sources, &mut self.sources)?;
        let mut tick = 0usize;
        loop {
            let mut any = false;
            let mut pause = 0;
            let start = Instant::now();
            for s in sources {
                let Some(a) = s["actions"].get(tick) else {
                    continue;
                };
                any = true;
                let duration =
                    if matches!(a["type"].as_str(), Some("pause" | "pointerMove" | "scroll")) {
                        a["duration"].as_f64().unwrap_or_default() as u64
                    } else {
                        0
                    };
                pause = pause.max(duration);
                match text(&a["type"])? {
                    "pause" => (),
                    "pointerCancel" => {
                        self.input.release(&self.page).await?;
                    }
                    "keyDown" | "keyUp" => {
                        let mut chars = text(&a["value"])?.chars();
                        let c = chars.next().ok_or_else(invalid)?;
                        if chars.next().is_some() {
                            return Err(invalid());
                        }
                        self.input
                            .key(&self.page, c, a["type"] == "keyDown")
                            .await?;
                    }
                    "pointerMove" | "scroll" => {
                        let end = self.target_position(a).await?;
                        if a["type"] == "scroll" {
                            let delta = (
                                a["deltaX"].as_f64().ok_or_else(invalid)?,
                                a["deltaY"].as_f64().ok_or_else(invalid)?,
                            );
                            let old = self.input.position;
                            self.input.position = end;
                            self.input
                                .mouse(&self.page, "mouseWheel", 0, Some(delta))
                                .await?;
                            self.input.position = old;
                        } else {
                            self.input.move_to(&self.page, end, duration).await?;
                        }
                    }
                    "pointerDown" | "pointerUp" => {
                        let button = actions::integer(&a["button"], 0, 4)? as u8;
                        self.input
                            .mouse(
                                &self.page,
                                if a["type"] == "pointerDown" {
                                    "mousePressed"
                                } else {
                                    "mouseReleased"
                                },
                                button,
                                None,
                            )
                            .await?;
                    }
                    _ => return Err(invalid()),
                }
            }
            if !any {
                break;
            }
            if pause > 0 {
                sleep(Duration::from_millis(pause).saturating_sub(start.elapsed())).await
            }
            tick += 1usize;
        }
        Ok(Value::Null)
    }
    pub async fn command(&mut self, verb: &str, path: &[&str], b: Value) -> Result {
        match (verb, path) {
            ("GET", ["window"]) if self.page.handles().contains(&self.page.handle) => {
                return Ok(json!(self.page.handle))
            }
            ("POST", ["timeouts"]) => return self.set_timeouts(&b),
            ("GET", ["window", "handles"]) => return Ok(json!(self.page.handles())),
            ("POST", ["window"]) => {
                self.page.switch(text(&b["handle"])?).await?;
                self.frames.clear();
                return Ok(Value::Null);
            }
            ("POST", ["se", "file"]) => return self.upload(b).await,
            _ => (),
        }
        if !self.page.handles().contains(&self.page.handle) {
            return Err(Fault::new("no such window"));
        }
        let dialog = self.page.dialog();
        if let ["alert", op] = path {
            let d = dialog.ok_or_else(|| Fault::new("no such alert"))?;
            return match (verb, *op) {
                ("GET", "text") => Ok(d["message"].clone()),
                ("POST", "text") if d["type"] == "prompt" => {
                    self.prompt_text = Some(text(&b["text"])?.into());
                    Ok(Value::Null)
                }
                ("POST", "text") => Err(Fault::new("element not interactable")),
                ("POST", "accept" | "dismiss") => self.handle_prompt(*op == "accept").await,
                _ => Err(Fault::new("unknown command")),
            };
        }
        if let Some(d) = dialog {
            // CDP spells beforeUnload in lowercase. Classic's string fallback
            // applies only to other prompt types, not navigation confirmations.
            let action = if d["type"] == "beforeunload" {
                self.prompt["beforeUnload"]
                    .as_str()
                    .or_else(|| self.prompt["default"].as_str())
                    .unwrap_or("accept")
            } else {
                self.prompt
                    .as_str()
                    .or_else(|| self.prompt[d["type"].as_str()?].as_str())
                    .or_else(|| self.prompt["default"].as_str())
                    .unwrap_or("dismiss and notify")
            }
            .to_owned();
            if action != "ignore" {
                self.handle_prompt(action.starts_with("accept")).await?;
            }
            if action == "ignore" || action.ends_with("notify") {
                return Err(Fault::detail("unexpected alert open", text(&d["message"])?));
            }
        }
        let p = &self.page;
        match (verb, path) {
            ("POST", [op @ ("url" | "refresh" | "back" | "forward")]) => {
                self.navigation(op, &b).await
            }
            ("GET", ["url"]) => self.current_url().await,
            ("GET", ["timeouts"]) => Ok(self.timeouts.clone()),
            ("GET", [op @ ("source" | "title")]) => self.dom(op, &b, "", "").await,
            ("POST", ["print"]) => print::execute(p, &b).await,
            (_, ["webauthn", "authenticator", rest @ ..]) => {
                webauthn::execute(p, verb, rest, &b).await
            }
            ("POST", ["execute", op @ ("sync" | "async")]) => {
                text(&b["script"])?;
                if !b["args"].is_array() {
                    return Err(invalid());
                }
                references::validate(&b["args"])?;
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
            ("GET", ["element", "active"]) => self.dom("active", &b, "", "").await,
            ("POST", ["window", "new"]) => {
                let window = b["type"] == "window";
                Ok(json!({"handle":p.create(window).await?,"type":if window{"window"}else{"tab"}}))
            }
            ("DELETE", ["window"]) => {
                let result = p.close_window().await?;
                self.refs.closed(&p.handle);
                Ok(result)
            }
            ("GET", ["window", "rect"]) => p.geometry("get", &b).await,
            ("POST", ["window", op @ ("rect" | "maximize" | "minimize" | "fullscreen")]) => {
                p.geometry(op, &b).await
            }
            ("GET", ["screenshot"]) => p.screenshot(None).await,
            ("GET", ["element", id, "screenshot"]) => {
                p.screenshot(Some(self.dom("clip", &b, id, "").await?))
                    .await
            }
            ("POST", ["actions"]) => self.actions(&b).await,
            ("DELETE", ["actions"]) => {
                self.sources.clear();
                self.input.release(p).await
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
            ("POST", [op @ ("element" | "elements")]) => self.find(op, &b, "", "").await,
            ("POST", [scope @ ("element" | "shadow"), id, op @ ("element" | "elements")]) => {
                self.find(op, &b, id, scope).await
            }
            ("GET", ["element", id, op @ ("shadow" | "computedlabel" | "computedrole")]) => {
                self.inspect(id, op).await
            }
            ("GET", ["element", id, op @ ("css" | "attribute" | "property"), name]) => {
                self.dom(op, &b, id, &percent_decode_str(name).decode_utf8_lossy())
                    .await
            }
            (
                "GET",
                ["element", id, op @ ("displayed" | "enabled" | "selected" | "text" | "name" | "tagname" | "rect")],
            )
            | ("POST", ["element", id, op @ "clear"]) => self.dom(op, &b, id, "").await,
            ("POST", ["element", id, "click"]) => {
                let pos = self.dom("click", &b, id, "").await?;
                if pos.is_null() {
                    return Ok(Value::Null);
                }
                let point = (
                    pos["x"].as_f64().ok_or_else(invalid)?,
                    pos["y"].as_f64().ok_or_else(invalid)?,
                );
                self.input.move_to(p, point, 0).await?;
                self.input.mouse(p, "mousePressed", 0, None).await?;
                self.input.mouse(p, "mouseReleased", 0, None).await?;
                p.settle(self.limit("pageLoad")).await
            }
            ("POST", ["element", id, "value"]) => {
                let input = text(&b["text"])?;
                let info = self.dom("value", &b, id, "").await?;
                if info["file"] == true {
                    return self.files(id, input, info["multiple"] == true).await;
                }
                self.input.type_text(p, input).await?;
                p.settle(self.limit("pageLoad")).await
            }
            _ => Err(Fault::new("unknown command")),
        }
    }
}

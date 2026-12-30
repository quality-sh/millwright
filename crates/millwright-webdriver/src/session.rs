use crate::{
    actions, browser, capabilities, input, invalid, json, print, references, text, webauthn,
    Duration, Fault, HashMap, Result, Value,
};
use browser::Page;
use percent_encoding::percent_decode_str;
use tokio::time::{sleep, timeout, Instant};
mod cookies;
mod frames;
mod nodes;

enum MotionKind {
    Move {
        from: (f64, f64),
        device: input::Pointer,
    },
    Scroll {
        delta: (f64, f64),
    },
}
struct Motion<'a> {
    source: &'a str,
    action: &'a Value,
    kind: MotionKind,
    target: (f64, f64),
    duration: u64,
}
#[derive(Default)]
struct Uploads(Vec<tempfile::TempDir>);

impl Drop for Uploads {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let dirs = std::mem::take(&mut self.0);
                handle.spawn_blocking(move || drop(dirs));
            }
        }
    }
}

pub struct Session {
    pub bidi: Option<crate::bidi::Endpoint>,
    pub ticket: browser::Ticket,
    loader: Option<String>,
    upload_bytes: u64,
    pub session_end: Option<tokio::sync::oneshot::Sender<()>>,
    pub page: Page,
    pub timeouts: Value,
    frames: Vec<String>,
    pub strict_files: bool,
    pub options: crate::chrome_options::ChromeOptions,
    refs: references::References,
    sources: HashMap<String, String>,
    input: input::Input,
    pub prompt: Value,
    prompt_text: Option<String>,
    uploads: Uploads,
}
impl Session {
    pub fn new(page: Page) -> Self {
        Self {
            bidi: None,
            ticket: Default::default(),
            loader: page.loader(),
            upload_bytes: 0,
            page,
            session_end: None,
            timeouts: json!({"implicit":0,"pageLoad":300000,"script":30000}),
            frames: vec![],
            strict_files: false,
            options: Default::default(),
            refs: Default::default(),
            sources: Default::default(),
            input: Default::default(),
            prompt: Value::Null,
            prompt_text: None,
            uploads: Uploads::default(),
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
        let expression = format!(
            "window['{}'].command({},{},{},{})",
            self.page.slot,
            json!(op),
            json!(b.to_string()),
            json!(id),
            json!(name)
        );
        let reply = self
            .page
            .frame_call(
                frames,
                "Runtime.evaluate",
                json!({
                    "expression":expression,
                    "returnByValue":true,
                    "awaitPromise":true,
                    "userGesture":true,
                    "allowUnsafeEvalBlockedByCSP":true
                }),
            )
            .await?;
        if !reply["exceptionDetails"].is_null() {
            return Err(Fault::detail(
                "javascript error",
                &reply["exceptionDetails"],
            ));
        }
        let mut value = self
            .refs
            .result(&self.page.handle, frames, &reply["result"]["value"])?;
        if let Some(contexts) = reply["result"]["value"]["contexts"].as_array() {
            if !contexts.is_empty() {
                self.resolve_context(frames, contexts, &mut value).await?;
            }
        }
        if matches!(op, "click" | "move" | "clip") && !value.is_null() {
            self.frame_offset(frames, &mut value, op == "clip").await?;
        }
        Ok(value)
    }
    async fn find(&self, op: &str, b: &Value, id: &str, scope: &str) -> Result {
        if !matches!(
            text(&b["using"])?,
            "css selector" | "tag name" | "link text" | "partial link text" | "xpath"
        ) {
            return Err(invalid());
        }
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
        self.prompt_text = None;
        let (method, params) = match op {
            "url" => {
                let url = text(&b["url"])?;
                url::Url::parse(url).map_err(|_| invalid())?;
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
                let Ok(index) = usize::try_from(index) else {
                    return Ok(Value::Null);
                };
                let entry = &history["entries"][index]["id"];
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
        result?;
        self.finish_navigation().await
    }
    async fn resolve_prompt(&mut self, d: Value) -> Result<()> {
        let action = if d["type"] == "beforeunload" {
            "accept"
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
        Ok(())
    }
    async fn finish_navigation(&mut self) -> Result {
        if let Some(d) = self.page.dialog().filter(|d| d["type"] == "beforeunload") {
            self.resolve_prompt(d).await?;
            self.page.settle(self.limit("pageLoad")).await?;
        }
        Ok(Value::Null)
    }
    async fn upload(&mut self, b: Value) -> Result {
        if self.uploads.0.len() >= 128 {
            return Err(invalid());
        }
        let (dir, path, size) = tokio::task::spawn_blocking(move || Self::extract(&b))
            .await
            .map_err(Fault::internal)??;
        if self.upload_bytes + size > 128 * 1024 * 1024 {
            return Err(invalid());
        }
        self.upload_bytes += size;
        self.uploads.0.push(dir);
        Ok(path)
    }
    fn extract(b: &Value) -> Result<(tempfile::TempDir, Value, u64)> {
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
        Ok((
            dir,
            json!(path),
            out.metadata().map_err(Fault::internal)?.len(),
        ))
    }
    async fn files(&self, id: &str, input: &str, multiple: bool) -> Result {
        let files: Vec<_> = input.split('\n').collect();
        for file in &files {
            if !tokio::fs::metadata(file).await.is_ok_and(|m| m.is_file()) {
                return Err(invalid());
            }
        }
        if !multiple && files.len() != 1 {
            return Err(invalid());
        }
        let object = self.node(id).await?;
        let result = self.set_files(&object, files, multiple).await;
        self.page
            .frame_call(
                &self.frames,
                "Runtime.releaseObject",
                json!({"objectId":object}),
            )
            .await?;
        result
    }
    async fn set_files(&self, object: &Value, files: Vec<&str>, multiple: bool) -> Result {
        let mut paths = Vec::new();
        if multiple {
            let group = &self.page.slot;
            let collect=async {
                let list=self.page.frame_call(&self.frames,"Runtime.callFunctionOn",json!({"objectId":object,"functionDeclaration":"function(){return Array.from(this.files)}","objectGroup":group})).await?;
                let props=self.page.frame_call(&self.frames,"Runtime.getProperties",json!({"objectId":list["result"]["objectId"],"ownProperties":true})).await?;
                for file in props["result"].as_array().ok_or_else(invalid)?.iter().filter(|v|v["enumerable"]==true){
                    let info=self.page.frame_call(&self.frames,"DOM.getFileInfo",json!({"objectId":file["value"]["objectId"]})).await?;
                    paths.push(info["path"].clone());
                }
                Ok::<(),Fault>(())
            }.await;
            self.page
                .frame_call(
                    &self.frames,
                    "Runtime.releaseObjectGroup",
                    json!({"objectGroup":group}),
                )
                .await?;
            collect?;
        }
        paths.extend(files.into_iter().map(Value::from));
        self.page
            .frame_call(
                &self.frames,
                "DOM.setFileInputFiles",
                json!({"objectId":object,"files":paths}),
            )
            .await?;
        Ok(Value::Null)
    }
    async fn handle_prompt(&mut self, accept: bool) -> Result {
        let mut params = json!({"accept":accept});
        if let Some(t) = self.prompt_text.take().or_else(|| {
            self.page
                .dialog()
                .and_then(|d| d["defaultPrompt"].as_str().map(str::to_owned))
        }) {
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
            self.input.current.position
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
    async fn dispatch_motions(&mut self, motions: &[Motion<'_>], start: Instant) -> Result<()> {
        let steps = motions
            .iter()
            .map(|m| m.duration.div_ceil(16).max(1))
            .max()
            .unwrap_or(0);
        for tick in 1..=steps {
            for m in motions {
                let count = m.duration.div_ceil(16).max(1);
                if tick > count {
                    continue;
                }
                let progress = tick as f64 / count as f64;
                match m.kind {
                    MotionKind::Scroll { delta: (dx, dy) } => {
                        let step = |d: f64| {
                            (d * progress).round() - (d * (tick - 1) as f64 / count as f64).round()
                        };
                        let delta = (step(dx), step(dy));
                        if delta == (0., 0.) && tick != count {
                            continue;
                        }
                        self.input
                            .pointer(Some(m.source), input::Pointer::Mouse, m.action);
                        let old = std::mem::replace(&mut self.input.current.position, m.target);
                        let reply = self
                            .input
                            .mouse(&self.page, "mouseWheel", 0, Some(delta))
                            .await;
                        self.input.current.position = old;
                        reply?;
                    }
                    MotionKind::Move {
                        from: (x, y),
                        device,
                    } => {
                        self.input.pointer(Some(m.source), device, m.action);
                        self.input.current.position = (
                            x + (m.target.0 - x) * progress,
                            y + (m.target.1 - y) * progress,
                        );
                        self.input.mouse(&self.page, "mouseMoved", 0, None).await?;
                    }
                }
            }
            if tick < steps {
                tokio::time::sleep_until(start + Duration::from_millis(16 * tick)).await;
            }
        }
        Ok(())
    }
    async fn actions(&mut self, b: &Value) -> Result {
        let sources = b["actions"].as_array().ok_or_else(invalid)?;
        actions::validate(sources, &mut self.sources)?;
        if self.page.packed() {
            self.page.call("Page.bringToFront", json!({})).await?;
        }
        self.input.begin_sequence();
        let mut released = false;
        let mut tick = 0usize;
        loop {
            let mut motions = Vec::new();
            let mut any = false;
            let mut pause = 0;
            let start = Instant::now();
            for s in sources {
                let Some(a) = s["actions"].get(tick) else {
                    continue;
                };
                any = true;
                let device = match s["parameters"]["pointerType"].as_str() {
                    Some("pen") => input::Pointer::Pen,
                    Some("touch") => input::Pointer::Touch,
                    _ => input::Pointer::Mouse,
                };
                if s["type"] == "pointer" || s["type"] == "wheel" {
                    self.input.pointer(Some(text(&s["id"])?), device, a);
                }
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
                        self.input.cancel(&self.page).await?;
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
                        let kind = if a["type"] == "scroll" {
                            MotionKind::Scroll {
                                delta: (
                                    a["deltaX"].as_f64().ok_or_else(invalid)?,
                                    a["deltaY"].as_f64().ok_or_else(invalid)?,
                                ),
                            }
                        } else {
                            MotionKind::Move {
                                from: self.input.current.position,
                                device,
                            }
                        };
                        motions.push(Motion {
                            source: text(&s["id"])?,
                            action: a,
                            kind,
                            target: end,
                            duration,
                        });
                    }
                    "pointerDown" | "pointerUp" => {
                        released |= a["type"] == "pointerUp";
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
            self.dispatch_motions(&motions, start).await?;
            if pause > 0 {
                sleep(Duration::from_millis(pause).saturating_sub(start.elapsed())).await
            }
            tick += 1usize;
        }
        if released && self.page.handles().contains(&self.page.handle) {
            self.page.settle(self.limit("pageLoad")).await?;
            self.finish_navigation().await?;
        }
        Ok(Value::Null)
    }
    pub async fn command(&mut self, verb: &str, path: &[&str], b: Value) -> Result {
        let loader = self.page.loader();
        if loader != self.loader {
            self.frames.clear();
            self.prompt_text = None;
            self.refs.navigated(&self.page.handle);
            self.loader = loader;
        }
        match (verb, path) {
            ("GET", ["window"]) if self.page.handles().contains(&self.page.handle) => {
                return Ok(json!(self.page.handle))
            }
            ("POST", ["timeouts"]) => return self.set_timeouts(&b),
            ("GET", ["window", "handles"]) => return Ok(json!(self.page.handles())),
            ("POST", ["window"]) => {
                let handle = text(&b["handle"])?;
                let fresh = !self.page.attached(handle);
                self.page.switch(handle).await?;
                if fresh {
                    self.options.apply(&self.page).await?;
                }
                self.loader = self.page.loader();
                self.prompt_text = None;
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
                ("POST", "accept" | "dismiss") => {
                    self.handle_prompt(*op == "accept").await?;
                    self.page.settle(self.limit("pageLoad")).await
                }
                _ => Err(Fault::new("unknown command")),
            };
        }
        if let Some(d) = dialog {
            self.resolve_prompt(d).await?;
        }
        let p = &self.page;
        match (verb, path) {
            ("POST", [op @ ("url" | "refresh" | "back" | "forward")]) => {
                self.navigation(op, &b).await
            }
            ("GET", ["url"]) => self.current_url().await,
            ("GET", ["timeouts"]) => Ok(self.timeouts.clone()),
            ("GET", [op @ ("source" | "title")]) => self.dom(op, &b, "", "").await,
            ("POST", ["permissions"]) => {
                if p.packed() || b.get("oneRealm").is_some_and(|v| !v.is_boolean()) {
                    return Err(invalid());
                }
                text(&b["descriptor"]["name"])?;
                if !matches!(text(&b["state"])?, "granted" | "denied" | "prompt") {
                    return Err(invalid());
                }
                let origin = self.dom("origin", &Value::Null, "", "").await?;
                p.context_command(
                    "Browser.setPermission",
                    json!({"permission":b["descriptor"],"setting":b["state"],"origin":origin}),
                )
                .await?;
                Ok(Value::Null)
            }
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
            ("POST", ["frame"]) => self.switch_frame(&b).await,
            ("POST", ["frame", "parent"]) => {
                self.frames.pop();
                Ok(Value::Null)
            }
            ("GET", ["element", "active"]) => self.dom("active", &b, "", "").await,
            ("POST", ["window", "new"]) => {
                if !b["type"].is_null() && !b["type"].is_string() {
                    return Err(invalid());
                }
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
                if *op != "rect" {
                    return p.geometry(op, &b).await;
                }
                let mut bounds = b;
                for key in ["x", "y", "width", "height"] {
                    if let Some(n) = bounds[key].as_f64() {
                        let min = if matches!(key, "width" | "height") {
                            0.
                        } else {
                            i32::MIN as f64
                        };
                        if !(min..=i32::MAX as f64).contains(&n) {
                            return Err(invalid());
                        }
                        bounds[key] = json!(n.floor() as i32);
                    }
                }
                p.geometry(op, &bounds).await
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
                if p.packed() {
                    p.call("Page.bringToFront", json!({})).await?;
                }
                let pos = self.dom("click", &b, id, "").await?;
                if pos.is_null() {
                    return Ok(Value::Null);
                }
                let point = (
                    pos["x"].as_f64().ok_or_else(invalid)?,
                    pos["y"].as_f64().ok_or_else(invalid)?,
                );
                self.input
                    .pointer(None, input::Pointer::Mouse, &Value::Null);
                self.input.move_to(p, point, 0).await?;
                self.input.mouse(p, "mousePressed", 0, None).await?;
                self.input.mouse(p, "mouseReleased", 0, None).await?;
                p.settle(self.limit("pageLoad")).await?;
                self.finish_navigation().await
            }
            ("POST", ["element", id, "value"]) => {
                let input = text(&b["text"])?;
                let info = self
                    .dom("value", &json!({"strict":self.strict_files}), id, "")
                    .await?;
                if info["file"] == true {
                    return self.files(id, input, info["multiple"] == true).await;
                }
                self.input.type_text(p, input).await?;
                p.settle(self.limit("pageLoad")).await?;
                self.finish_navigation().await
            }
            _ => Err(Fault::new("unknown command")),
        }
    }
}

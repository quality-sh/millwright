use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

use tokio::time::{Duration, Instant};
struct Flight {
    barrier: bool,
    id: i64,
    session: String,
    deadline: Instant,
}
struct Job {
    ticks: u8,
    command: Option<Command>,
}
pub(super) struct Command {
    pub message: Value,
    pub wire: Option<Vec<u8>>,
}
impl From<Value> for Command {
    fn from(message: Value) -> Self {
        Self {
            message,
            wire: None,
        }
    }
}
impl std::ops::Deref for Command {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.message
    }
}
fn fullscreen_transition(method: &str, params: &Value) -> bool {
    let changes_display = |source: &str| {
        source.contains(".requestFullscreen(") || source.contains(".exitFullscreen(")
    };
    match method {
        "Runtime.evaluate" => params["expression"].as_str().is_some_and(changes_display),
        "Runtime.callFunctionOn" => {
            params["functionDeclaration"]
                .as_str()
                .is_some_and(changes_display)
                || params["arguments"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|arg| arg["value"].as_str())
                    .any(changes_display)
        }
        _ => false,
    }
}
#[derive(Default)]
struct Activity {
    paused: bool,
    burst: u8,
    cast: bool,
    pending: HashSet<i64>,
    display_pending: HashSet<i64>,
    network: HashSet<String>,
    animations: HashMap<String, Instant>,
}
impl Activity {
    fn active(&self) -> bool {
        !self.paused
            && (self.burst > 0
                || self.cast
                || !self.pending.is_empty()
                || !self.network.is_empty()
                || self.animations.values().any(|t| *t > Instant::now()))
    }
}
#[derive(Default)]
pub(super) struct BrowserBeginFrameScheduler {
    pages: HashMap<String, Activity>,
    queues: HashMap<String, VecDeque<Job>>,
    ready: VecDeque<String>,
    deferred: Vec<String>,
    flight: Option<Flight>,
    serial: i64,
}
impl BrowserBeginFrameScheduler {
    pub fn id(&mut self) -> i64 {
        self.serial += 1;
        -999999 - self.serial
    }
    pub fn detach(&mut self, sid: &str) {
        self.pages.remove(sid);
        self.queues.remove(sid);
        self.ready.retain(|s| s != sid);
        self.deferred.retain(|s| s != sid);
        if self.flight.as_ref().is_some_and(|f| f.session == sid) {
            self.flight = None;
        }
    }
    pub fn complete(&mut self, id: i64) {
        if self.flight.as_ref().is_some_and(|f| f.id == id) {
            self.flight = None;
        }
        if id > -1000000 {
            for page in self.pages.values_mut() {
                page.pending.remove(&id);
                page.display_pending.remove(&id);
            }
        }
    }
    pub fn active(&self) -> bool {
        self.flight.is_some()
            || !self.deferred.is_empty()
            || self.pages.values().any(Activity::active)
    }
    fn retry(&mut self, busy: bool) {
        let flight = self.flight.take().unwrap();
        let sid = flight.session;
        if flight.barrier {
            self.queues.get_mut(&sid).unwrap()[0].ticks += 1;
            self.ready.retain(|s| s != &sid);
            if busy {
                self.deferred.push(sid);
            } else {
                self.ready.push_back(sid);
            }
        }
    }
    pub fn reply(&mut self, id: i64, busy: bool) {
        if busy && self.flight.as_ref().is_some_and(|f| f.id == id) {
            self.retry(true);
        }
        self.complete(id);
    }
    pub fn tick(&mut self) {
        let now = Instant::now();
        self.ready.extend(self.deferred.drain(..));
        if self.flight.as_ref().is_some_and(|f| f.deadline <= now) {
            self.retry(false);
        }
        for (sid, a) in &mut self.pages {
            a.animations.retain(|_, t| *t > now);
            if a.active()
                && !self.queues.contains_key(sid)
                && !self.flight.as_ref().is_some_and(|f| &f.session == sid)
            {
                a.burst = a.burst.saturating_sub(1);
                self.ready.push_back(sid.clone());
                self.queues.insert(
                    sid.clone(),
                    VecDeque::from([Job {
                        ticks: 1,
                        command: None,
                    }]),
                );
            }
        }
    }
    pub fn event(&mut self, msg: &Value) -> Option<String> {
        let p = &msg["params"];
        let sid = msg["sessionId"].as_str().unwrap_or_default();
        let method = msg["method"].as_str().unwrap_or_default();
        if let Some(id) = msg["id"].as_i64() {
            self.reply(id, msg["error"]["message"] == "Another frame is pending");
        }
        if method == "Target.detachedFromTarget" {
            self.detach(p["sessionId"].as_str()?);
            return None;
        }
        if method == "Target.attachedToTarget" && p["targetInfo"]["type"] == "page" {
            let id = p["sessionId"].as_str()?.to_owned();
            let page = self.pages.entry(id.clone()).or_default();
            page.paused = p["waitingForDebugger"] == true;
            page.burst = 3;
            return Some(id);
        }
        let a = self.pages.get_mut(sid)?;
        match method {
            "Network.requestWillBeSent" => {
                a.network.insert(p["requestId"].as_str()?.into());
            }
            "Network.loadingFinished" | "Network.loadingFailed" => {
                a.network.remove(p["requestId"].as_str()?);
                a.burst = 3;
            }
            "Animation.animationStarted" => {
                let animation = &p["animation"];
                let source = &animation["source"];
                let ms = (source["delay"].as_f64().unwrap_or_default()
                    + source["duration"].as_f64().unwrap_or(1000.)
                        * source["iterations"].as_f64().unwrap_or(1.))
                    / animation["playbackRate"]
                        .as_f64()
                        .unwrap_or(1.)
                        .abs()
                        .max(0.01);
                a.animations.insert(
                    animation["id"].as_str()?.into(),
                    Instant::now() + Duration::from_millis(ms.clamp(16., 60000.) as u64),
                );
            }
            "Animation.animationCanceled" => {
                a.animations.remove(p["id"].as_str()?);
            }
            "Page.frameNavigated" if p["frame"]["parentId"].is_null() => {
                a.network.clear();
                a.animations.clear();
                a.burst = 4;
            }
            "Page.loadEventFired" => a.burst = 4,
            _ => {}
        }
        None
    }
    pub fn queue(&mut self, msg: impl Into<Command>) -> Option<Command> {
        let msg = msg.into();
        let sid = msg["sessionId"].as_str().unwrap_or_default().to_owned();
        let method = msg["method"].as_str().unwrap_or_default();
        let mut ticks = match method {
            "DOM.getBoxModel" | "DOM.getContentQuads" | "DOM.scrollIntoViewIfNeeded" => 2,
            "Runtime.callFunctionOn"
                if msg["params"]["functionDeclaration"]
                    .as_str()
                    .is_some_and(|s| s.contains("focusNode(")) =>
            {
                2
            }
            "Page.captureScreenshot"
            | "Page.printToPDF"
            | "Page.startScreencast"
            | "Page.stopScreencast"
            | "Input.dispatchTouchEvent"
            | "Input.emulateTouchFromMouseEvent" => 1,
            "Input.dispatchMouseEvent" if msg["params"]["type"] == "mouseWheel" => 1,
            _ => 0,
        };
        if let Some(a) = self.pages.get_mut(&sid) {
            a.burst = 4;
            match method {
                "Runtime.runIfWaitingForDebugger" => a.paused = false,
                "Page.startScreencast" => a.cast = true,
                "Page.stopScreencast" => a.cast = false,
                _ => {}
            }
            if method.starts_with("Runtime.") || method.starts_with("Input.") || ticks > 0 {
                if let Some(n) = msg["id"].as_i64().filter(|n| *n > -1000000) {
                    a.pending.insert(n);
                    if ticks > 0 || fullscreen_transition(method, &msg["params"]) {
                        a.display_pending.insert(n);
                    }
                }
            }
        } else if sid.is_empty() {
            ticks = 0;
        }
        if matches!(
            method,
            "Page.handleJavaScriptDialog"
                | "Debugger.resume"
                | "Page.stopLoading"
                | "Runtime.runIfWaitingForDebugger"
        ) || (ticks == 0
            && method != "HeadlessExperimental.beginFrame"
            && !self
                .queues
                .get(&sid)
                .is_some_and(|q| q.iter().any(|j| j.command.is_some())))
        {
            return Some(msg);
        }
        let q = self.queues.entry(sid.clone()).or_default();
        if q.is_empty() {
            self.ready.push_back(sid);
        }
        q.push_back(Job {
            ticks,
            command: Some(msg),
        });
        None
    }
    // @provenance rule: rule_mw_render_capture
    pub fn next(&mut self) -> Option<Command> {
        if self.flight.is_some() {
            return None;
        }
        let sid = self.ready.pop_front()?;
        let q = self.queues.get_mut(&sid)?;
        let job = q.front_mut()?;
        let frame = job.ticks > 0;
        let barrier = frame && job.command.is_some();
        let display = barrier
            || self
                .pages
                .get(&sid)
                .is_some_and(|a| a.cast || !a.display_pending.is_empty());
        let cmd = if frame {
            job.ticks -= 1;
            if job.command.is_none() {
                q.pop_front();
            }
            None
        } else {
            q.pop_front()?.command
        };
        if q.is_empty() {
            self.queues.remove(&sid);
        } else if frame && q[0].ticks == 0 {
            self.ready.push_front(sid.clone());
        } else {
            self.ready.push_back(sid.clone());
        }
        let message = cmd.unwrap_or_else(|| {
            json!({
                "id": self.id(),
                "method": "HeadlessExperimental.beginFrame",
                "sessionId": sid,
                "params": {"noDisplayUpdates": !display}
            })
            .into()
        });
        if message["method"] == "HeadlessExperimental.beginFrame" {
            self.flight = Some(Flight {
                barrier,
                id: message["id"].as_i64()?,
                session: sid,
                deadline: Instant::now() + Duration::from_millis(500),
            });
        }
        Some(message)
    }
}

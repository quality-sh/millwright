use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

struct Job {
    session: String,
    ticks: u8,
    command: Option<Value>,
}
#[derive(Default)]
struct Activity {
    paused: bool,
    burst: u8,
    cast: bool,
    pending: HashSet<i64>,
    network: HashSet<String>,
    animations: HashSet<String>,
}
impl Activity {
    fn active(&self) -> bool {
        !self.paused
            && (self.burst > 0
                || self.cast
                || !self.pending.is_empty()
                || !self.network.is_empty()
                || !self.animations.is_empty())
    }
}
#[derive(Default)]
pub(super) struct BrowserBeginFrameScheduler {
    pages: HashMap<String, Activity>,
    queue: VecDeque<Job>,
    flight: Option<(i64, String)>,
    serial: i64,
}
impl BrowserBeginFrameScheduler {
    pub fn id(&mut self) -> i64 {
        self.serial += 1;
        -999999 - self.serial
    }
    pub fn detach(&mut self, sid: &str) {
        self.pages.remove(sid);
        self.queue.retain(|j| j.session != sid);
        if self.flight.as_ref().is_some_and(|(_, s)| s == sid) {
            self.flight = None;
        }
    }
    pub fn complete(&mut self, id: i64) {
        if self.flight.as_ref().is_some_and(|(n, _)| *n == id) {
            self.flight = None
        }
    }
    pub fn active(&self) -> bool {
        self.pages.values().any(Activity::active)
    }
    pub fn tick(&mut self) {
        for (sid, a) in &mut self.pages {
            if a.active()
                && !self.queue.iter().any(|j| &j.session == sid)
                && !self.flight.as_ref().is_some_and(|(_, s)| s == sid)
            {
                a.burst = a.burst.saturating_sub(1);
                self.queue.push_back(Job {
                    session: sid.clone(),
                    ticks: 1,
                    command: None,
                });
            }
        }
    }
    pub fn event(&mut self, msg: &Value) -> Option<String> {
        let p = &msg["params"];
        let sid = msg["sessionId"].as_str().unwrap_or_default();
        let method = msg["method"].as_str().unwrap_or_default();
        if let Some(id) = msg["id"].as_i64() {
            if self
                .flight
                .as_ref()
                .is_some_and(|(_, session)| session == sid)
            {
                self.complete(id);
            }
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
        if let Some(n) = msg["id"].as_i64() {
            a.pending.remove(&n);
        }
        match method {
            "Network.requestWillBeSent" => {
                a.network.insert(p["requestId"].as_str()?.into());
            }
            "Network.loadingFinished" | "Network.loadingFailed" => {
                a.network.remove(p["requestId"].as_str()?);
                a.burst = 3;
            }
            "Animation.animationStarted" => {
                a.animations.insert(p["animation"]["id"].as_str()?.into());
            }
            "Animation.animationCanceled" => {
                a.animations.remove(p["id"].as_str()?);
            }
            "Page.frameNavigated" | "Page.loadEventFired" => a.burst = 4,
            _ => {}
        }
        None
    }
    pub fn queue(&mut self, msg: Value) -> Option<Value> {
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
                if let Some(n) = msg["id"].as_i64() {
                    a.pending.insert(n);
                }
            }
        } else if sid.is_empty() {
            ticks = 0;
        }
        // An external frame can depend on a different renderer being resumed.
        // Only the requesting session's paint barrier may delay ordinary CDP.
        if ticks == 0
            && method != "HeadlessExperimental.beginFrame"
            && (method == "Runtime.runIfWaitingForDebugger"
                || !self
                    .queue
                    .iter()
                    .any(|j| j.session == sid && j.command.is_some()))
        {
            return Some(msg);
        }
        self.queue.push_back(Job {
            session: sid,
            ticks,
            command: Some(msg),
        });
        None
    }
    pub fn next(&mut self) -> Option<Value> {
        loop {
            let job = self.queue.front_mut()?;
            if job.ticks == 0 {
                if self.flight.is_some() && job.command.is_some() {
                    return None;
                }
                let ready = self.queue.pop_front()?;
                if let Some(cmd) = ready.command {
                    if cmd["method"] == "HeadlessExperimental.beginFrame" {
                        if let Some(id) = cmd["id"].as_i64() {
                            self.flight = Some((id, ready.session));
                        }
                    }
                    return Some(cmd);
                }
                continue;
            }
            if self.flight.is_some() {
                return None;
            }
            job.ticks -= 1;
            let sid = job.session.clone();
            let display = job.command.is_some()
                || self
                    .pages
                    .get(&sid)
                    .is_some_and(|a| a.cast || !a.pending.is_empty());
            if job.command.is_none() && job.ticks == 0 {
                self.queue.pop_front();
            }
            let id = self.id();
            self.flight = Some((id, sid.clone()));
            return Some(
                json!({"id":id,"method":"HeadlessExperimental.beginFrame","sessionId":sid,"params":{"noDisplayUpdates":!display}}),
            );
        }
    }
}

mod child;
pub mod websocket {
    pub use futures_util::{SinkExt, StreamExt};
    pub use hyper::upgrade;
    pub use hyper_util::rt::TokioIo;
    pub use tokio_tungstenite::{client_async, tungstenite, tungstenite::Message, WebSocketStream};
}
mod gateway;
pub use gateway::Ticket;
mod events;
use crate::{invalid, process, proxy, state, text, Fault, Result};
use child::Chrome;
use events::CdpEvent;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;
type Request = (Value, oneshot::Sender<Result>);
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex as SyncMutex, PoisonError,
};
use tokio::sync::{broadcast, OnceCell};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{connect_async_with_config, tungstenite::Message};

pub struct Observation {
    pub target: String,
    pub method: String,
    pub params: Value,
}

type Filter = dyn Fn(&str, &str) -> bool + Send + Sync;
struct Listener {
    tx: broadcast::Sender<Arc<Observation>>,
    accepts: Box<Filter>,
}
#[derive(Default)]
struct Observers {
    active: AtomicBool,
    by_owner: SyncMutex<HashMap<String, Arc<Vec<Arc<Listener>>>>>,
}
#[derive(Clone, Default)]
pub struct Events {
    loads: events::Events,
    observers: Arc<Observers>,
}
impl std::ops::Deref for Events {
    type Target = events::Events;
    fn deref(&self) -> &Self::Target {
        &self.loads
    }
}
impl Events {
    fn publish(&self, owner: &str, target: &str, method: &str, params: &Value) {
        let listeners = self
            .observers
            .by_owner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(owner)
            .cloned();
        let Some(listeners) = listeners else { return };
        let mut event = None;
        for listener in listeners.iter() {
            if listener.tx.receiver_count() > 0 && (listener.accepts)(target, method) {
                let observation = event.get_or_insert_with(|| {
                    Arc::new(Observation {
                        target: target.into(),
                        method: method.into(),
                        params: params.clone(),
                    })
                });
                let _ = listener.tx.send(observation.clone());
            }
        }
    }
}
pub struct Observer {
    context: String,
    observers: Arc<Observers>,
    listener: Arc<Listener>,
}
impl Drop for Observer {
    fn drop(&mut self) {
        let mut map = self
            .observers
            .by_owner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(list) = map.get_mut(&self.context) {
            Arc::make_mut(list).retain(|l| !Arc::ptr_eq(l, &self.listener));
            if list.is_empty() {
                map.remove(&self.context);
            }
        }
        self.observers
            .active
            .store(!map.is_empty(), Ordering::Release);
    }
}
impl Observer {
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Observation>> {
        self.listener.tx.subscribe()
    }
}

#[derive(Clone)]
struct Cdp {
    endpoint: String,
    anchor: Option<String>,
    state: Arc<SyncMutex<state::State>>,
    tx: mpsc::Sender<Request>,
    loads: Events,
    script: &'static str,
}
impl Cdp {
    async fn connect(url: &str, script: &'static str, packed: bool) -> Result<Self> {
        let (ws, _) = connect_async_with_config(url, Some(crate::router::config()), true)
            .await
            .map_err(Fault::internal)?;
        let (mut writer, mut reader) = ws.split();
        let (tx, mut rx) = mpsc::channel::<Request>(1024);
        let state = Arc::new(SyncMutex::new(state::State::default()));
        let loads = Events::default();
        let events = loads.clone();
        let registry = state.clone();
        let sender = tx.downgrade();
        let trace = std::env::var_os("MW_WD_TRACE").is_some();
        tokio::spawn(async move {
            let pending = SyncMutex::new(HashMap::new());
            let write = async {
                let mut id = 0u64;
                while let Some((mut msg, reply)) = rx.recv().await {
                    id += 1;
                    msg["id"] = json!(id);
                    if trace {
                        eprintln!(">> {id} {} {}", msg["sessionId"], msg["method"]);
                    }
                    {
                        let mut map = pending.lock().unwrap();
                        map.insert(id, reply);
                        if id.is_multiple_of(256) {
                            map.retain(|_, v| !v.is_closed());
                        }
                    }
                    if writer
                        .send(Message::Text(msg.to_string().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            };
            let read = async {
                while let Some(Ok(msg)) = reader.next().await {
                    if !msg.is_text() {
                        continue;
                    }
                    let Ok(mut v) = serde_json::from_slice::<Value>(&msg.into_data()) else {
                        break;
                    };
                    if let Some(id) = v["id"].as_u64() {
                        if let Some(channel) = pending.lock().unwrap().remove(&id) {
                            let reply = if v["error"].is_null() {
                                Ok(v["result"].take())
                            } else {
                                Err(Fault::internal(&v["error"]))
                            };
                            let _ = channel.send(reply);
                        }
                        continue;
                    }
                    let Some(method) = v["method"].as_str() else {
                        continue;
                    };
                    let sid = v["sessionId"].as_str().unwrap_or_default();
                    let p = &v["params"];
                    #[cfg(any(test, feature = "simulation"))]
                    simulation::trace(method, p, &events);
                    let mut state = registry.lock().unwrap();
                    let loading = state.loading.contains_key(sid);
                    state.event(method, sid, p);
                    let finished = loading && !state.loading.contains_key(sid);
                    let is_top = state.is_top(sid, p);
                    let owner = state.root(sid).to_owned();
                    let route = if events.observers.active.load(Ordering::Acquire)
                        && matches!(
                            method,
                            "Runtime.consoleAPICalled"
                                | "Runtime.exceptionThrown"
                                | "Network.requestWillBeSent"
                                | "Network.responseReceived"
                                | "Network.loadingFinished"
                                | "Network.loadingFailed"
                        ) {
                        state
                            .top
                            .get(&owner)
                            .and_then(|target| state.event_route(target))
                    } else {
                        None
                    };
                    let closed = std::mem::take(&mut state.closed);
                    let attach = if method == "Target.attachedToTarget" {
                        let info = &p["targetInfo"];
                        let iframe = info["type"] == "iframe";
                        let waiting = p["waitingForDebugger"] == true;
                        let source = iframe.then(|| state.sources.get(&owner).cloned()).flatten();
                        let opener = if iframe {
                            state.top.get(&owner).map(String::as_str)
                        } else {
                            info["openerId"].as_str()
                        };
                        let rules = (packed && (iframe || opener.is_some())).then(|| {
                            opener
                                .and_then(|id| state.popup_rules(id))
                                .unwrap_or_else(|| json!({"urls":["*"]}))
                        });
                        p["sessionId"]
                            .as_str()
                            .filter(|child| {
                                (source.is_some() || waiting)
                                    && !state.initialized.contains(*child)
                                    && state.attaching.insert((*child).to_owned())
                            })
                            .map(|child| (child.to_owned(), source, rules, waiting))
                    } else {
                        None
                    };
                    drop(state);
                    if let Some((target, context)) = route {
                        events.publish(&context, &target, method, p);
                    }
                    for id in closed {
                        events.send(&id, CdpEvent::Closed);
                    }
                    if let (Some((session, source, rules, waiting)), Some(tx)) =
                        (attach, sender.upgrade())
                    {
                        let cdp = Self {
                            tx,
                            state: registry.clone(),
                            loads: events.clone(),
                            endpoint: String::new(),
                            anchor: None,
                            script,
                        };
                        tokio::spawn(async move {
                            if let Some(source) = source {
                                if cdp.initialize(&session, source, rules).await.is_err() {
                                    cdp.loads.send(&session, CdpEvent::Closed);
                                    return;
                                }
                                if waiting {
                                    let _ = cdp.resume(&session, None).await;
                                }
                            } else {
                                let _ = cdp.resume(&session, rules).await;
                            }
                        });
                    }
                    let event = match method {
                        "Target.targetDestroyed" | "Target.targetCrashed" => {
                            if let Some(id) = p["targetId"].as_str() {
                                events.destroyed(id)
                            }
                            continue;
                        }
                        "Runtime.executionContextCreated"
                        | "Target.detachedFromTarget"
                        | "Target.attachedToTarget" => CdpEvent::Ready,
                        "Page.javascriptDialogOpening" => CdpEvent::Dialog,
                        "Page.javascriptDialogClosed" => CdpEvent::DialogClosed,
                        "Page.domContentEventFired" => CdpEvent::Interactive,
                        "Page.loadEventFired" => CdpEvent::Loaded,
                        "Page.frameStoppedLoading"
                        | "Page.frameClearedScheduledNavigation"
                        | "Network.loadingFailed"
                            if finished =>
                        {
                            CdpEvent::Loaded
                        }
                        "Page.navigatedWithinDocument" if is_top => CdpEvent::Loaded,
                        "Page.frameStoppedLoading" | "Page.navigatedWithinDocument" if !is_top => {
                            CdpEvent::ChildLoaded
                        }
                        _ => continue,
                    };
                    events.send(sid, event);
                    if owner != sid {
                        match event {
                            CdpEvent::Ready | CdpEvent::Dialog | CdpEvent::DialogClosed => {
                                events.send(&owner, event)
                            }
                            CdpEvent::Loaded | CdpEvent::ChildLoaded => {
                                events.send(&owner, CdpEvent::ChildLoaded)
                            }
                            _ => (),
                        }
                    }
                }
            };
            tokio::select! {_=write=>(),_=read=>()}
        });
        Ok(Self {
            tx,
            state,
            loads,
            endpoint: url.into(),
            anchor: None,
            script,
        })
    }
    async fn initialize(&self, sid: &str, source: String, rules: Option<Value>) -> Result<()> {
        let packed = rules.is_some();
        self.send(
            "Network.enable",
            json!({"maxTotalBufferSize":0,"maxResourceBufferSize":0}),
            Some(sid),
        )
        .await?;
        if let Some(rules) = rules {
            self.send("Network.setBlockedURLs", rules, Some(sid))
                .await?;
        }
        self.send("Page.enable", json!({}), Some(sid)).await?;
        self.send(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source":source,"runImmediately":true}),
            Some(sid),
        )
        .await?;
        self.send("Runtime.enable", json!({}), Some(sid)).await?;
        self.send("Target.setAutoAttach",json!({"autoAttach":true,"waitForDebuggerOnStart":packed,"flatten":true,"filter":[{"type":"iframe"}]}),Some(sid)).await?;
        {
            let mut state = self.state.lock().unwrap();
            if !state.top.contains_key(sid) {
                return Err(Fault::new("no such window"));
            }
            state.attaching.remove(sid);
            state.initialized.insert(sid.into());
        }
        self.loads.send(sid, CdpEvent::Ready);
        Ok(())
    }
    async fn resume(&self, sid: &str, rules: Option<Value>) -> Result {
        if let Some(rules) = rules {
            self.send("Network.enable", json!({}), Some(sid)).await?;
            self.send("Network.setBlockedURLs", rules, Some(sid))
                .await?;
        }
        self.send("Runtime.runIfWaitingForDebugger", json!({}), Some(sid))
            .await
    }
    async fn close_packed_target(&self, handle: &str) -> Result {
        let dialog = {
            let state = self.state.lock().unwrap();
            state
                .dialogs
                .keys()
                .find(|sid| {
                    state
                        .top
                        .get(state.root(sid))
                        .is_some_and(|id| id == handle)
                })
                .cloned()
        };
        if let Some(sid) = dialog {
            self.send(
                "Page.handleJavaScriptDialog",
                json!({"accept":false}),
                Some(&sid),
            )
            .await?;
        }
        self.send("Target.closeTarget", json!({"targetId":handle}), None)
            .await
    }
    async fn clear_origin(&self, origin: &str) -> Result {
        self.send(
            "Storage.clearDataForOrigin",
            json!({"origin":origin,"storageTypes":"all"}),
            self.anchor.as_deref(),
        )
        .await
    }
    async fn send(&self, method: &str, params: Value, sid: Option<&str>) -> Result {
        let mut msg = json!({"method":method,"params":params});
        if let Some(s) = sid {
            msg["sessionId"] = json!(s)
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .send((msg, tx))
            .await
            .map_err(|_| Fault::internal("browser exited"))?;
        timeout(Duration::from_secs(300), rx)
            .await
            .map_err(|_| Fault::new("timeout"))?
            .map_err(Fault::internal)?
    }
}
#[derive(Default, PartialEq, Clone, Copy)]
pub enum LoadStrategy {
    #[default]
    Normal,
    Eager,
    None,
}
#[derive(Default)]
pub struct ContextOptions {
    pub proxy_server: Option<String>,
    pub bypass: String,
}
#[derive(Default)]
struct Attachment {
    sid: OnceCell<String>,
    configured: OnceCell<()>,
}
pub struct Page {
    owns_context: bool,
    pub strategy: LoadStrategy,
    pub site: Option<proxy::Site>,
    attached: Arc<SyncMutex<HashMap<String, Arc<Attachment>>>>,
    cdp: Cdp,
    context: String,
    sid: String,
    pub handle: String,
    pub slot: String,
}
impl Drop for Page {
    fn drop(&mut self) {
        if !self.owns_context {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self.packed() {
            self.cdp
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .rules
                .remove(&self.slot);
            let cdp = self.cdp.clone();
            let handles = self.handles();
            let origin = self.site.as_ref().unwrap().local_origin().to_owned();
            runtime.spawn(async move {
                for h in handles {
                    let _ = cdp.close_packed_target(&h).await;
                }
                let _ = cdp.clear_origin(&origin).await;
            });
            return;
        }
        if !self.context.is_empty() {
            let context = std::mem::take(&mut self.context);
            let cdp = self.cdp.clone();
            runtime.spawn(async move {
                let _ = cdp
                    .send(
                        "Target.disposeBrowserContext",
                        json!({"browserContextId":context}),
                        None,
                    )
                    .await;
            });
        }
    }
}
impl Page {
    pub fn observe(
        &self,
        accepts: impl Fn(&str, &str) -> bool + Send + Sync + 'static,
    ) -> Observer {
        let observers = self.cdp.loads.observers.clone();
        let listener = Arc::new(Listener {
            tx: broadcast::channel(512).0,
            accepts: Box::new(accepts),
        });
        {
            let mut map = observers
                .by_owner
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            Arc::make_mut(map.entry(self.context.clone()).or_default()).push(listener.clone());
            observers.active.store(true, Ordering::Release);
        }
        Observer {
            context: self.context.clone(),
            observers,
            listener,
        }
    }
    pub fn isolated_view(&self) -> Result<Page> {
        if self.packed() {
            return Err(invalid());
        }
        Ok(Page {
            owns_context: false,
            strategy: self.strategy,
            site: None,
            attached: self.attached.clone(),
            cdp: self.cdp.clone(),
            context: self.context.clone(),
            handle: self.handle.clone(),
            sid: self.sid.clone(),
            slot: self.slot.clone(),
        })
    }
    pub async fn target(&self, handle: &str) -> Result<Page> {
        let mut page = self.isolated_view()?;
        page.attach(handle).await?;
        Ok(page)
    }
    pub async fn configure(&self, apply: impl AsyncFnOnce(&Page) -> Result<()>) -> Result<()> {
        let attachment = self
            .attached
            .lock()
            .unwrap()
            .get(&self.handle)
            .cloned()
            .ok_or_else(|| Fault::new("no such window"))?;
        attachment
            .configured
            .get_or_try_init(|| apply(self))
            .await
            .copied()
    }
    pub fn packed(&self) -> bool {
        self.site.as_ref().is_some_and(|s| s.packed)
    }
    pub fn disconnected(&self) -> bool {
        self.cdp.tx.is_closed()
    }
    pub fn on_disconnect(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let tx = self.cdp.tx.clone();
        async move { tx.closed().await }
    }
    // @provenance rule: rule_mw_webdriver_context
    async fn open(cdp: Cdp, site: Option<proxy::Site>, options: ContextOptions) -> Result<Self> {
        let slot = Uuid::new_v4().to_string();
        let context = if site.as_ref().is_some_and(|s| s.packed) {
            cdp.state
                .lock()
                .unwrap()
                .rules
                .insert(slot.clone(), site.as_ref().unwrap().network_rules());
            slot.clone()
        } else {
            let mut params = json!({"disposeOnDetach":true});
            if let Some(server) = options.proxy_server {
                params["proxyServer"] = json!(server);
                params["proxyBypassList"] = json!(options.bypass);
            }
            let reply = cdp
                .send("Target.createBrowserContext", params, None)
                .await?;
            text(&reply["browserContextId"])?.to_owned()
        };
        let mut page = Self {
            strategy: LoadStrategy::Normal,
            site,
            owns_context: true,
            attached: Default::default(),
            context,
            handle: String::new(),
            sid: String::new(),
            cdp,
            slot,
        };
        let handle = page.create(false).await?;
        page.attach(&handle).await?;
        Ok(page)
    }
    pub async fn create(&self, window: bool) -> Result<String> {
        let mut params = json!({"url":"about:blank","newWindow":window});
        if self.packed() && self.handle.is_empty() {
            params["newWindow"] = json!(true);
        }
        if !self.packed() {
            params["browserContextId"] = json!(self.context);
        }
        let target = self.cdp.send("Target.createTarget", params, None).await?;
        let id = text(&target["targetId"])?;
        self.cdp.state.lock().unwrap().claim(id, &self.context);
        Ok(id.into())
    }
    pub fn handles(&self) -> Vec<String> {
        self.cdp
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .handles(&self.context)
    }
    fn dialog_session(&self) -> Option<(String, Value)> {
        let state = self.cdp.state.lock().unwrap();
        state
            .dialogs
            .iter()
            .find(|(sid, _)| state.root(sid) == self.sid)
            .map(|(s, d)| (s.clone(), d.clone()))
    }
    pub fn dialog(&self) -> Option<Value> {
        self.dialog_session().map(|(_, d)| d)
    }
    pub async fn switch(&mut self, handle: &str) -> Result {
        self.attach(handle).await?;
        self.activate().await
    }
    async fn activate(&self) -> Result {
        self.cdp
            .send(
                "Target.activateTarget",
                json!({"targetId":self.handle}),
                None,
            )
            .await?;
        Ok(Value::Null)
    }
    async fn attach(&mut self, handle: &str) -> Result {
        self.sid = self.attach_session(handle).await?;
        self.handle = handle.into();
        Ok(Value::Null)
    }
    async fn attach_session(&mut self, handle: &str) -> Result<String> {
        let attachment = {
            let state = self.cdp.state.lock().unwrap();
            if state.owner(handle) != Some(&self.context) {
                return Err(Fault::new("no such window"));
            }
            let mut attached = self.attached.lock().unwrap();
            if let Some(entry) = attached.get(handle) {
                entry.clone()
            } else {
                attached.retain(|h, _| state.owner(h) == Some(&self.context));
                attached.entry(handle.into()).or_default().clone()
            }
        };
        attachment
            .sid
            .get_or_try_init(|| async {
                let attach = self
                    .cdp
                    .send(
                        "Target.attachToTarget",
                        json!({"targetId":handle,"flatten":true}),
                        None,
                    )
                    .await?;
                let sid = text(&attach["sessionId"])?;
                self.cdp
                    .state
                    .lock()
                    .unwrap()
                    .top
                    .insert(sid.into(), handle.into());
                let source = format!("{}('{}','{}')", self.cdp.script, self.slot, handle);
                self.cdp
                    .state
                    .lock()
                    .unwrap()
                    .sources
                    .insert(sid.into(), source.clone());
                self.cdp
                    .initialize(
                        sid,
                        source,
                        self.site
                            .as_ref()
                            .filter(|s| s.packed)
                            .map(proxy::Site::network_rules),
                    )
                    .await?;
                if self.packed() {
                    self.cdp
                        .send(
                            "Emulation.setFocusEmulationEnabled",
                            json!({"enabled":true}),
                            Some(sid),
                        )
                        .await?;
                }
                Ok(sid.to_owned())
            })
            .await
            .cloned()
    }
    pub async fn close_window(&self) -> Result {
        self.close_target(&self.handle).await
    }
    pub async fn close_target(&self, handle: &str) -> Result {
        if !self.handles().iter().any(|h| h == handle) {
            return Err(Fault::new("no such window"));
        }
        let events = self.cdp.loads.subscribe(handle);
        self.cdp
            .send("Target.closeTarget", json!({"targetId":handle}), None)
            .await?;
        timeout(Duration::from_secs(10), async {
            loop {
                let handles = self.handles();
                if !handles.iter().any(|h| h == handle) {
                    return Ok(json!(handles));
                }
                tokio::select!{_=events.recv()=>(),_=self.cdp.tx.closed()=>if self.handles().iter().any(|h| h == handle){return Err(Fault::new("no such window"))}}
            }
        })
        .await
        .map_err(|_| Fault::new("timeout"))?
    }
    pub async fn screenshot(&self, clip: Option<Value>) -> Result {
        let mut params = json!({"format":"png"});
        if let Some(c) = clip {
            params["clip"] = c;
            params["captureBeyondViewport"] = json!(true);
        }
        let events = self.cdp.loads.subscribe(&self.sid);
        let capture = self.call("Page.captureScreenshot", params.clone());
        tokio::pin!(capture);
        let mut result = match timeout(Duration::from_secs(5), &mut capture).await {
            Ok(result) => result?,
            Err(_) => {
                let mut changed = false;
                while let Some(event) = events.try_recv() {
                    changed |= event == CdpEvent::Loaded;
                }
                if changed && params["clip"].is_null() && self.dialog().is_none() {
                    self.call("Page.captureScreenshot", params).await?
                } else {
                    capture.await?
                }
            }
        };
        Ok(result["data"].take())
    }
    pub async fn settle(&self, limit: Duration) -> Result {
        if self.strategy == LoadStrategy::None {
            return Ok(Value::Null);
        }
        let events = self.cdp.loads.subscribe(&self.sid);
        let wait = async {
            if !self.loading() && self.dialog().is_none() && self.handles().contains(&self.handle) {
                let _ = self.call("Runtime.evaluate",json!({
                    "expression":"new Promise(done => { requestAnimationFrame(() => done()); setTimeout(done, 100); })",
                    "awaitPromise":true
                })).await;
            }
            while self.loading() && self.dialog().is_none() && self.handles().contains(&self.handle)
            {
                if events.recv().await == CdpEvent::Closed {
                    break;
                }
            }
            Value::Null
        };
        tokio::select! {
            _=self.cdp.tx.closed()=>Err(Fault::new("invalid session id")),
            result=timeout(limit,wait)=>result.map_err(|_|Fault::new("timeout"))
        }
    }
    fn loading(&self) -> bool {
        let state = self.cdp.state.lock().unwrap();
        state.loading.contains_key(&self.sid)
            && !(self.strategy == LoadStrategy::Eager && state.interactive.contains(&self.sid))
    }
    pub async fn geometry(&self, op: &str, b: &Value) -> Result {
        let info = self
            .cdp
            .send(
                "Browser.getWindowForTarget",
                json!({"targetId":self.handle}),
                None,
            )
            .await?;
        let id = &info["windowId"];
        let mut bounds = json!({});
        if op == "rect" {
            for (k, key) in [
                ("left", "x"),
                ("top", "y"),
                ("width", "width"),
                ("height", "height"),
            ] {
                if !b[key].is_null() {
                    let n = i32::try_from(b[key].as_i64().ok_or_else(invalid)?)
                        .map_err(|_| invalid())?;
                    if n < 0 && matches!(k, "width" | "height") {
                        return Err(invalid());
                    }
                    bounds[k] = json!(n);
                }
            }
        } else if op != "get" {
            bounds["windowState"] = json!(match op {
                "maximize" => "maximized",
                "minimize" => "minimized",
                _ => "fullscreen",
            });
        }
        if op != "get" {
            if info["bounds"]["windowState"] != "normal" {
                self.cdp
                    .send(
                        "Browser.setWindowBounds",
                        json!({"windowId":id,"bounds":{"windowState":"normal"}}),
                        None,
                    )
                    .await?;
            }
            self.cdp
                .send(
                    "Browser.setWindowBounds",
                    json!({"windowId":id,"bounds":bounds}),
                    None,
                )
                .await?;
        }
        let r = self
            .cdp
            .send("Browser.getWindowBounds", json!({"windowId":id}), None)
            .await?;
        let v = &r["bounds"];
        Ok(json!({"x":v["left"],"y":v["top"],"width":v["width"],"height":v["height"]}))
    }
    pub async fn close(mut self) -> Result {
        if self.packed() {
            for h in self.handles() {
                self.cdp.close_packed_target(&h).await?;
            }
            self.cdp
                .clear_origin(self.site.as_ref().unwrap().local_origin())
                .await?;
            self.cdp
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .rules
                .remove(&self.slot);
            self.context.clear();
            self.site.take();
            return Ok(Value::Null);
        }
        self.cdp
            .send(
                "Target.disposeBrowserContext",
                json!({"browserContextId":self.context}),
                None,
            )
            .await?;
        self.context.clear();
        Ok(Value::Null)
    }
    pub fn loader(&self) -> Option<String> {
        self.cdp
            .state
            .lock()
            .unwrap()
            .loaders
            .get(&self.sid)
            .cloned()
    }
    pub async fn context_command(&self, method: &str, mut params: Value) -> Result {
        if self.packed() {
            return Err(invalid());
        }
        params["browserContextId"] = json!(self.context);
        self.cdp.send(method, params, None).await
    }
    fn frame_session(&self, frames: &[String]) -> String {
        let state = self.cdp.state.lock().unwrap();
        frames.iter().fold(self.sid.clone(), |sid, id| {
            state
                .children
                .get(&(sid.clone(), id.clone()))
                .cloned()
                .unwrap_or(sid)
        })
    }
    pub async fn frame_call(&self, frames: &[String], method: &str, mut params: Value) -> Result {
        let Some(frame) = frames.last() else {
            return self.call(method, params).await;
        };
        if method != "Runtime.evaluate" {
            return self
                .call_session(&self.frame_session(frames), method, params)
                .await;
        }
        let changes = self.cdp.loads.subscribe(&self.sid);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let mut checked_owner = false;
        loop {
            let sid = self.frame_session(frames);
            let events = self.cdp.loads.subscribe(&sid);
            let world = {
                let state = self.cdp.state.lock().unwrap();
                if state.initialized.contains(&sid) {
                    state.worlds.get(&(sid.clone(), frame.clone())).cloned()
                } else {
                    None
                }
            };
            if let Some(world) = world {
                params["uniqueContextId"] = json!(world);
                match self.call_session(&sid, method, params.clone()).await {
                    Err(e) if e.1.contains("uniqueContextId not found") => (),
                    result => return result,
                }
            }
            if !checked_owner && !self.cdp.tx.is_closed() {
                let parent = self.frame_session(&frames[..frames.len() - 1]);
                let owner = self
                    .call_session(&parent, "DOM.getFrameOwner", json!({"frameId":frame}))
                    .await;
                if owner.is_err() {
                    return Err(Fault::new("no such window"));
                }
                checked_owner = true;
            }
            tokio::select! {
                _=changes.recv()=>(),_=events.recv()=>(),
                _=self.cdp.tx.closed()=>return Err(Fault::new("no such window")),
                _=tokio::time::sleep_until(deadline)=>return Err(Fault::new("no such window")),
            }
        }
    }
    pub async fn call(&self, method: &str, params: Value) -> Result {
        self.call_session(&self.sid, method, params).await
    }
    async fn call_session(&self, sid: &str, method: &str, params: Value) -> Result {
        let events = self.cdp.loads.subscribe(sid);
        let destroyed = self.cdp.loads.subscribe(&self.handle);
        {
            let state = self.cdp.state.lock().unwrap();
            if !state.top.contains_key(sid)
                || state.root(sid) != self.sid
                || state.top.get(&self.sid) != Some(&self.handle)
            {
                return Err(Fault::new("no such window"));
            }
        }
        let send = self.cdp.send(method, params, Some(sid));
        tokio::pin!(send);
        loop {
            let event = tokio::select! {
                r=&mut send=>return r.map_err(|Fault(code,detail)|Fault(code,format!("{method}: {detail}"))),
                event=events.recv()=>event,
                event=destroyed.recv()=>event,
            };
            if matches!(event, CdpEvent::Closed | CdpEvent::Destroyed) {
                return if method.starts_with("Input.") {
                    Ok(Value::Null)
                } else {
                    Err(Fault::new("no such window"))
                };
            }
            if event == CdpEvent::Dialog && method != "Page.handleJavaScriptDialog" {
                return Ok(Value::Null);
            }
        }
    }
    pub async fn handle_dialog(&self, params: Value) -> Result {
        let events = self.cdp.loads.subscribe(&self.sid);
        let (sid, _) = self
            .dialog_session()
            .ok_or_else(|| Fault::new("no such alert"))?;
        self.call_session(&sid, "Page.handleJavaScriptDialog", params)
            .await?;
        if self.dialog().is_some() {
            let closed = async { while events.recv().await != CdpEvent::DialogClosed {} };
            if timeout(Duration::from_millis(250), closed).await.is_err() {
                self.cdp.state.lock().unwrap().dialogs.remove(&sid);
            }
        }
        Ok(Value::Null)
    }
    pub async fn navigate(&self, method: &str, params: Value, limit: Duration) -> Result {
        let loads = self.cdp.loads.subscribe(&self.sid);
        let nav = async {
            let entry = params.get("entryId").cloned();
            if self.strategy == LoadStrategy::None {
                let (reply, _) = oneshot::channel();
                self.cdp
                    .tx
                    .send((
                        json!({"method":method,"params":params,"sessionId":self.sid}),
                        reply,
                    ))
                    .await
                    .map_err(|_| Fault::new("invalid session id"))?;
                return Ok(Value::Null);
            }
            let r = self.call(method, params).await?;
            if let Some(e) = r["errorText"].as_str() {
                return Err(Fault::internal(e));
            }
            if method == "Page.navigate" && r["loaderId"].is_null() {
                return Ok(Value::Null);
            }
            loop {
                match loads.recv().await {
                    CdpEvent::Dialog => break,
                    CdpEvent::Interactive if self.strategy != LoadStrategy::Eager => continue,
                    CdpEvent::Loaded | CdpEvent::Interactive
                        if !self.loading()
                            && r["loaderId"]
                                .as_str()
                                .is_none_or(|loader| self.loader().as_deref() == Some(loader)) =>
                    {
                        break
                    }
                    CdpEvent::ChildLoaded if entry.is_some() && !self.loading() => {
                        let history = self.call("Page.getNavigationHistory", json!({})).await?;
                        if let Some(index) = history["currentIndex"].as_u64() {
                            if history["entries"][usize::try_from(index).map_err(|_| invalid())?]
                                .get("id")
                                == entry.as_ref()
                            {
                                break;
                            }
                        }
                    }
                    CdpEvent::Closed => return Err(Fault::new("no such window")),
                    _ => (),
                }
            }
            Ok(Value::Null)
        };
        let result = tokio::select! {
            _=self.cdp.tx.closed()=>return Err(Fault::new("invalid session id")),
            result=timeout(limit,nav)=>result
        };
        match result {
            Ok(result) => result,
            Err(_) => {
                let _ = self.call("Page.stopLoading", json!({})).await;
                self.cdp
                    .state
                    .lock()
                    .unwrap()
                    .event("Page.stopLoading", &self.sid, &Value::Null);
                Err(Fault::new("timeout"))
            }
        }
    }
}
struct Root {
    _root: Chrome,
    cdp: Cdp,
    warm: mpsc::Receiver<Page>,
    pub version: String,
}
impl Root {
    async fn start(proxy: Option<proxy::Proxy>, script: &'static str) -> Result<Self> {
        let profile = tempfile::tempdir().map_err(Fault::internal)?;
        let mut cmd = Command::new(process::chrome());
        cmd.args([
            "--remote-debugging-port=0",
            "--disable-dev-shm-usage",
            "--disable-background-networking",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--no-first-run",
            "--mute-audio",
            "--disable-smooth-scrolling",
            "--disable-domain-reliability",
            "--js-flags=--single-threaded --battery-saver-mode",
        ])
        .arg(format!("--user-data-dir={}", profile.path().display()));
        let mut disabled="BackForwardCache,AcceptCHFrame,AutofillServerCommunication,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,DeclarativePerformanceObserver,DIPS,AudioServiceOutOfProcess,SpeculationRules".to_owned();
        let mut pins = Vec::new();
        if let Some(p) = &proxy {
            disabled.push_str(",SplitCodeCacheByNetworkIsolationKey,BackgroundResourceFetch");
            if let Some(k) = p.limit {
                cmd.arg(format!("--renderer-process-limit={k}"));
                cmd.arg("--disable-site-isolation-trials");
            }
            if let Some(pin) = &p.pin {
                pins.push(pin.to_owned());
            }
        }
        cmd.arg(format!("--disable-features={disabled}"));
        if std::env::var("MW_NO_SANDBOX").as_deref() == Ok("1") {
            cmd.arg("--no-sandbox");
        }
        if let Ok(proxy) = std::env::var("MILLWRIGHT_SHARED_PROXY_URL") {
            cmd.arg(format!("--proxy-server={proxy}"))
                .arg("--proxy-bypass-list=<-loopback>");
            if let Ok(pin) = std::env::var("MILLWRIGHT_SHARED_PROXY_PIN") {
                pins.push(pin.to_owned());
            }
        }
        if !pins.is_empty() {
            cmd.arg(format!(
                "--ignore-certificate-errors-spki-list={}",
                pins.join(",")
            ));
        }
        cmd.stdout(Stdio::null()).stderr(Stdio::piped());
        let (root, stderr) = Chrome::spawn(cmd, profile).await?;
        let mut lines = BufReader::new(stderr).lines();
        let url = timeout(Duration::from_secs(20), async {
            while let Some(line) = lines.next_line().await.map_err(Fault::internal)? {
                if let Some(url) = line.strip_prefix("DevTools listening on ") {
                    return Ok(url.to_owned());
                }
                eprintln!("{line}");
            }
            Err(Fault::internal("no DevTools endpoint"))
        })
        .await
        .map_err(|_| Fault::new("timeout"))??;
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        let mut cdp = Cdp::connect(
            &url,
            script,
            proxy.as_ref().is_some_and(|p| p.limit.is_some()),
        )
        .await?;
        cdp.send("Target.setDiscoverTargets", json!({"discover":true}), None)
            .await?;
        let info = cdp.send("Browser.getVersion", json!({}), None).await?;
        let version = text(&info["product"])?.rsplit('/').next().unwrap().into();
        if let Some(k) = proxy.as_ref().and_then(|p| p.limit) {
            for _ in 0..k {
                let anchor = cdp
                    .send(
                        "Target.createTarget",
                        json!({"url":"about:blank","background":true}),
                        None,
                    )
                    .await?;
                if cdp.anchor.is_none() {
                    let attached = cdp
                        .send(
                            "Target.attachToTarget",
                            json!({"targetId":anchor["targetId"],"flatten":true}),
                            None,
                        )
                        .await?;
                    cdp.anchor = Some(text(&attached["sessionId"])?.into());
                }
            }
            cdp.send("Target.setAutoAttach",json!({"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":true,"filter":[{"type":"page"}]}),None).await?;
        }
        let (tx, rx) = mpsc::channel(2);
        let warmer = cdp.clone();
        tokio::spawn(async move {
            if proxy.as_ref().is_some_and(|p| p.limit.is_some()) {
                return;
            }
            while let Ok(permit) = tx.reserve().await {
                match Page::open(
                    warmer.clone(),
                    proxy.as_ref().map(proxy::Proxy::site),
                    ContextOptions::default(),
                )
                .await
                {
                    Ok(page) => permit.send(page),
                    Err(e) => {
                        eprintln!("warm pool stopped: {e:?}");
                        break;
                    }
                }
            }
        });
        Ok(Self {
            _root: root,

            cdp,
            warm: rx,
            version,
        })
    }
}

pub struct Pool {
    script: &'static str,
    roots: Vec<AsyncMutex<Root>>,
    next: std::sync::atomic::AtomicUsize,
    proxy: Option<proxy::Proxy>,
    pub version: String,
}

async fn healthy<T>(
    slot: &AsyncMutex<T>,
    live: impl Fn(&T) -> bool,
    launch: impl AsyncFnOnce() -> Result<T>,
) -> Result<tokio::sync::MutexGuard<'_, T>> {
    let mut root = slot.lock().await;
    if !live(&root) {
        *root = launch().await?;
    }
    Ok(root)
}

impl Pool {
    pub async fn with_options(count: usize, proxy: Option<proxy::Proxy>) -> Result<Self> {
        Self::with_script(count, proxy, "(()=>{})").await
    }
    pub async fn with_script(
        count: usize,
        proxy: Option<proxy::Proxy>,
        script: &'static str,
    ) -> Result<Self> {
        if count == 0 {
            return Err(invalid());
        }
        let mut roots = Vec::new();
        let mut version = String::new();
        for _ in 0..count {
            let root = Root::start(proxy.clone(), script).await?;
            version = root.version.clone();
            roots.push(AsyncMutex::new(root));
        }
        Ok(Self {
            roots,
            script,
            next: 0.into(),
            proxy,
            version,
        })
    }
    pub fn packed(&self) -> bool {
        self.proxy.as_ref().is_some_and(|p| p.limit.is_some())
    }
    pub async fn take(&self) -> Result<Page> {
        self.take_with(ContextOptions::default()).await
    }
    pub async fn take_with(&self, options: ContextOptions) -> Result<Page> {
        let index = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % self.roots.len();
        let mut root = healthy(
            &self.roots[index],
            |root| !root.cdp.tx.is_closed(),
            || Root::start(self.proxy.clone(), self.script),
        )
        .await?;
        if let Some(page) = options
            .proxy_server
            .is_none()
            .then(|| root.warm.try_recv().ok())
            .flatten()
        {
            if page.handles().contains(&page.handle) {
                drop(root);
                page.activate().await?;
                return Ok(page);
            }
        }
        let cdp = root.cdp.clone();
        drop(root);
        let page = tokio::spawn(Page::open(
            cdp,
            self.proxy.as_ref().map(proxy::Proxy::site),
            options,
        ))
        .await
        .map_err(Fault::internal)??;
        page.activate().await?;
        Ok(page)
    }
}

#[cfg(any(test, feature = "simulation"))]
pub mod simulation;

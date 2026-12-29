use super::*;
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::Mutex as SyncMutex;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{broadcast, mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Clone)]
struct Cdp {
    anchor: Option<String>,
    state: Arc<SyncMutex<state::State>>,
    tx: mpsc::UnboundedSender<(Value, oneshot::Sender<Result>)>,
    loads: broadcast::Sender<String>,
}
impl Cdp {
    async fn connect(url: &str) -> Result<Self> {
        let (mut ws, _) = connect_async(url).await.map_err(Fault::internal)?;
        let (tx, mut rx) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
        let (loads, _) = broadcast::channel(1024);
        let events = loads.clone();
        let state = Arc::new(SyncMutex::new(state::State::default()));
        let registry = state.clone();
        let trace = std::env::var_os("MW_WD_TRACE").is_some();
        tokio::spawn(async move {
            let mut pending = HashMap::new();
            let mut id = 0u64;
            loop {
                tokio::select! {
                    request=rx.recv()=>{
                        let Some((mut msg,reply))=request else{break};
                        id+=1;
                        msg["id"]=json!(id);
                        if trace{eprintln!(">> {id} {} {}",msg["sessionId"],msg["method"]);}
                        if ws.send(Message::Text(msg.to_string().into())).await.is_err(){break}
                        pending.insert(id,reply);
                        if id.is_multiple_of(256) {pending.retain(|_,v|!v.is_closed());}
                    }
                    response=ws.next()=>{
                        let Some(Ok(msg))=response else{break};
                        if !msg.is_text(){continue}
                        let Ok(mut v)=serde_json::from_slice::<Value>(&msg.into_data()) else{break};
                        if let Some(channel)=v["id"].as_u64().and_then(|i|pending.remove(&i)){
                            if trace{eprintln!("<< {} {}",v["id"],v["error"]);}
                            let _=channel.send(if v["error"].is_null(){Ok(v["result"].take())}else{Err(Fault::internal(&v["error"]))});
                        }else if let Some(method)=v["method"].as_str(){
                            #[cfg(any(test,feature="simulation"))]
                            simulation::trace(method,&v["params"],&events);
                            let sid=v["sessionId"].as_str().unwrap_or_default();
                            if trace{eprintln!("event {sid} {method} {} {} {}",v["params"]["frameId"],v["params"]["reason"],v["params"]["disposition"]);}
                            registry.lock().unwrap().event(method,sid,&v["params"]);
                            if matches!(method,"Target.targetDestroyed"|"Target.targetCrashed"){
                                if let Some(id)=v["params"]["targetId"].as_str(){let _=events.send(format!("destroyed:{id}"));}
                            }
                            if method=="Target.detachedFromTarget"{
                                if let Some(id)=v["params"]["sessionId"].as_str(){let _=events.send(format!("closed:{id}"));}
                            }
                            if matches!(method,"Page.loadEventFired"|"Page.javascriptDialogOpening"|"Page.navigatedWithinDocument"|"Inspector.targetCrashed"|"Inspector.detached"){
                                let _=events.send(sid.into());
                            }
                        }
                    }
                }
            }
        });
        Ok(Self {
            tx,
            loads,
            state,
            anchor: None,
        })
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
            .map_err(|_| Fault::internal("browser exited"))?;
        timeout(Duration::from_secs(300), rx)
            .await
            .map_err(|_| Fault::new("timeout"))?
            .map_err(Fault::internal)?
    }
}
pub struct Page {
    pub session_end: Option<oneshot::Sender<()>>,
    pub site: Option<proxy::Site>,
    attached: HashMap<String, String>,
    cdp: Cdp,
    context: String,
    sid: String,
    pub handle: String,
    pub slot: String,
}
impl Drop for Page {
    fn drop(&mut self) {
        if self.packed() {
            let cdp = self.cdp.clone();
            let handles = self.handles();
            let origin = self.site.as_ref().unwrap().local_origin().to_owned();
            tokio::spawn(async move {
                for h in handles {
                    let _ = cdp
                        .send("Target.closeTarget", json!({"targetId":h}), None)
                        .await;
                }
                let _ = cdp.clear_origin(&origin).await;
            });
            return;
        }
        if !self.context.is_empty() {
            let context = std::mem::take(&mut self.context);
            let cdp = self.cdp.clone();
            tokio::spawn(async move {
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
    fn packed(&self) -> bool {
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
    async fn open(cdp: Cdp, site: Option<proxy::Site>) -> Result<Self> {
        let slot = Uuid::new_v4().to_string();
        let context = if site.as_ref().is_some_and(|s| s.packed) {
            slot.clone()
        } else {
            let reply = cdp
                .send(
                    "Target.createBrowserContext",
                    json!({"disposeOnDetach":true}),
                    None,
                )
                .await?;
            text(&reply["browserContextId"])?.to_owned()
        };
        let mut page = Self {
            session_end: None,
            site,
            attached: HashMap::new(),
            context,
            handle: String::new(),
            sid: String::new(),
            cdp,
            slot,
        };
        let handle = page.create(false).await?;
        page.switch(&handle).await?;
        Ok(page)
    }
    pub async fn create(&self, window: bool) -> Result<String> {
        let mut params = json!({"url":"about:blank","newWindow":window});
        if !self.packed() {
            params["browserContextId"] = json!(self.context);
        }
        let target = self.cdp.send("Target.createTarget", params, None).await?;
        let id = text(&target["targetId"])?;
        if self.packed() {
            self.cdp.state.lock().unwrap().claim(id, &self.slot);
        }
        Ok(id.into())
    }
    pub fn handles(&self) -> Vec<String> {
        self.cdp.state.lock().unwrap().handles(&self.context)
    }
    pub fn dialog(&self) -> Option<Value> {
        self.cdp
            .state
            .lock()
            .unwrap()
            .dialogs
            .get(&self.sid)
            .cloned()
    }
    pub async fn switch(&mut self, handle: &str) -> Result {
        let handles = self.handles();
        if !handles.iter().any(|h| h == handle) {
            return Err(Fault::new("no such window"));
        }
        self.attached.retain(|h, _| handles.contains(h));
        let sid = if let Some(s) = self.attached.get(handle) {
            s.clone()
        } else {
            let attach = self
                .cdp
                .send(
                    "Target.attachToTarget",
                    json!({"targetId":handle,"flatten":true}),
                    None,
                )
                .await?;
            let sid = text(&attach["sessionId"])?;
            self.cdp.send("Page.enable", json!({}), Some(sid)).await?;
            if let Some(site) = self.site.as_ref().filter(|s| s.packed) {
                self.cdp
                    .send(
                        "Network.enable",
                        json!({"maxTotalBufferSize":0,"maxResourceBufferSize":0}),
                        Some(sid),
                    )
                    .await?;
                self.cdp
                    .send("Network.setBlockedURLs", site.network_rules(), Some(sid))
                    .await?;
            }
            let source = format!("{}('{}')", include_str!("dom.js"), self.slot);
            self.cdp
                .send(
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({"source":source,"runImmediately":true}),
                    Some(sid),
                )
                .await?;
            self.attached.insert(handle.into(), sid.into());
            sid.to_owned()
        };
        self.cdp
            .send("Target.activateTarget", json!({"targetId":handle}), None)
            .await?;
        self.handle = handle.into();
        self.sid = sid;
        Ok(Value::Null)
    }
    pub async fn close_window(&self) -> Result {
        let mut events = self.cdp.loads.subscribe();
        self.cdp
            .send("Target.closeTarget", json!({"targetId":self.handle}), None)
            .await?;
        timeout(Duration::from_secs(10), async {
            loop {
                let handles = self.handles();
                if !handles.contains(&self.handle) {
                    return Ok(json!(handles));
                }
                if matches!(
                    events.recv().await,
                    Err(broadcast::error::RecvError::Closed)
                ) {
                    return Err(Fault::new("no such window"));
                }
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
        // A navigation can retire the compositor surface without completing
        // its capture. Only reissue a viewport capture, and only once after
        // a lifecycle event on this target. Element coordinates may be stale.
        let mut events = self.cdp.loads.subscribe();
        let capture = self.call("Page.captureScreenshot", params.clone());
        tokio::pin!(capture);
        let mut result = match timeout(Duration::from_secs(5), &mut capture).await {
            Ok(result) => result?,
            Err(_) => {
                let mut changed = false;
                while let Ok(sid) = events.try_recv() {
                    changed |= sid == self.sid;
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
        let wait = async {
            // Input dispatch can return before the browser process learns of
            // the resulting form submission. Cross a rendering boundary so
            // default actions, scroll events and scheduled navigation run.
            if !self.loading() && self.dialog().is_none() && self.handles().contains(&self.handle) {
                let _ = self.call("Runtime.evaluate",json!({
                    "expression":"new Promise(done => { requestAnimationFrame(() => done()); setTimeout(done, 100); })",
                    "awaitPromise":true
                })).await;
            }
            while self.loading() && self.dialog().is_none() && self.handles().contains(&self.handle)
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            Value::Null
        };
        tokio::select! {
            _=self.cdp.tx.closed()=>Err(Fault::new("invalid session id")),
            result=timeout(limit,wait)=>result.map_err(|_|Fault::new("timeout"))
        }
    }
    fn loading(&self) -> bool {
        self.cdp
            .state
            .lock()
            .unwrap()
            .loading
            .contains_key(&self.sid)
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
                self.cdp
                    .send("Target.closeTarget", json!({"targetId":h}), None)
                    .await?;
            }
            self.cdp
                .clear_origin(self.site.as_ref().unwrap().local_origin())
                .await?;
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
    pub async fn call(&self, method: &str, params: Value) -> Result {
        let mut events = self.cdp.loads.subscribe();
        let send = self.cdp.send(method, params, Some(&self.sid));
        tokio::pin!(send);
        loop {
            tokio::select! {
                r=&mut send => return r.map_err(|Fault(code, detail)| Fault(code, format!("{method}: {detail}"))),
                Ok(s)=events.recv()=>if s.strip_prefix("closed:")==Some(&self.sid){
                    return if method.starts_with("Input."){Ok(Value::Null)}else{Err(Fault::new("no such window"))}
                }else if s==self.sid {
                    if method!="Page.handleJavaScriptDialog" && self.dialog().is_some(){return Ok(Value::Null)}
                    if !self.handles().contains(&self.handle){
                        return if method.starts_with("Input."){Ok(Value::Null)}else{Err(Fault::new("no such window"))}
                    }
                }
            }
        }
    }
    pub async fn navigate(&self, method: &str, params: Value, limit: Duration) -> Result {
        let mut loads = self.cdp.loads.subscribe();
        let nav = async {
            let r = self.call(method, params).await?;
            if let Some(e) = r["errorText"].as_str() {
                return Err(Fault::internal(e));
            }
            if method == "Page.navigate" && r["loaderId"].is_null() {
                return Ok(Value::Null);
            }
            while loads.recv().await.map_err(Fault::internal)? != self.sid {}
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
                Err(Fault::new("timeout"))
            }
        }
    }
}
struct Root {
    _root: Child,
    _profile: tempfile::TempDir,
    cdp: Cdp,
    warm: mpsc::Receiver<Page>,
    pub version: String,
}
impl Root {
    async fn start(proxy: Option<proxy::Proxy>) -> Result<Self> {
        let profile = tempfile::tempdir().map_err(Fault::internal)?;
        let mut cmd =
            Command::new(std::env::var("CHROME_BIN").unwrap_or("chrome-headless-shell".into()));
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
        if let Some(p) = &proxy {
            disabled.push_str(",SplitCodeCacheByNetworkIsolationKey,BackgroundResourceFetch");
            if let Some(k) = p.limit {
                cmd.arg(format!("--renderer-process-limit={k}"));
                cmd.arg("--disable-site-isolation-trials");
            }
            if let Some(pin) = &p.pin {
                cmd.arg(format!("--ignore-certificate-errors-spki-list={pin}"));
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
                cmd.arg(format!("--ignore-certificate-errors-spki-list={pin}"));
            }
        }
        let mut root = cmd
            .kill_on_drop(true)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(Fault::internal)?;
        let mut lines = BufReader::new(root.stderr.take().unwrap()).lines();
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
        let mut cdp = Cdp::connect(&url).await?;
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
                // Storage commands need a live page after the final session tab closes.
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
        }
        let (tx, rx) = mpsc::channel(2);
        let warmer = cdp.clone();
        tokio::spawn(async move {
            while let Ok(permit) = tx.reserve().await {
                match Page::open(warmer.clone(), proxy.as_ref().map(proxy::Proxy::site)).await {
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
            _profile: profile,
            cdp,
            warm: rx,
            version,
        })
    }
}

pub struct Pool {
    roots: Vec<Mutex<Root>>,
    next: std::sync::atomic::AtomicUsize,
    proxy: Option<proxy::Proxy>,
    pub version: String,
}

// Serialize replacement per root, never across roots.
async fn healthy<T>(
    slot: &Mutex<T>,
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
    pub async fn start() -> Result<Self> {
        let (count, proxy) = proxy::configure().await?;
        Self::with_options(count, proxy).await
    }
    pub async fn with_options(count: usize, proxy: Option<proxy::Proxy>) -> Result<Self> {
        let mut roots = Vec::new();
        let mut version = String::new();
        for _ in 0..count {
            let root = Root::start(proxy.clone()).await?;
            version = root.version.clone();
            roots.push(Mutex::new(root));
        }
        Ok(Self {
            roots,
            next: 0.into(),
            proxy,
            version,
        })
    }
    pub async fn take(&self) -> Result<Page> {
        let index = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % self.roots.len();
        let mut root = healthy(
            &self.roots[index],
            |root| !root.cdp.tx.is_closed(),
            || Root::start(self.proxy.clone()),
        )
        .await?;
        if let Ok(page) = root.warm.try_recv() {
            if page.handles().contains(&page.handle) {
                return Ok(page);
            }
        }
        // A cancelled HTTP request must not orphan an in-flight creation.
        // The detached task drops its Page (and disposes the context).
        let cdp = root.cdp.clone();
        drop(root);
        tokio::spawn(Page::open(cdp, self.proxy.as_ref().map(proxy::Proxy::site)))
            .await
            .map_err(Fault::internal)?
    }
}

#[cfg(any(test, feature = "simulation"))]
pub mod simulation;

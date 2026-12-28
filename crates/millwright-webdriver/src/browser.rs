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
                            let sid=v["sessionId"].as_str().unwrap_or_default();
                            if trace{eprintln!("event {sid} {method} {} {} {}",v["params"]["frameId"],v["params"]["reason"],v["params"]["disposition"]);}
                            registry.lock().unwrap().event(method,sid,&v["params"]);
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
        Ok(Self { tx, loads, state })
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
    attached: HashMap<String, String>,
    cdp: Cdp,
    context: String,
    sid: String,
    pub handle: String,
    pub slot: String,
}
impl Drop for Page {
    fn drop(&mut self) {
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
    // @provenance rule: rule_mw_webdriver_context
    async fn open(cdp: Cdp) -> Result<Self> {
        let context = cdp
            .send(
                "Target.createBrowserContext",
                json!({"disposeOnDetach":true}),
                None,
            )
            .await?;
        let mut page = Self {
            attached: HashMap::new(),
            context: text(&context["browserContextId"])?.into(),
            handle: String::new(),
            sid: String::new(),
            cdp,
            slot: Uuid::new_v4().to_string(),
        };
        let handle = page.create(false).await?;
        page.switch(&handle).await?;
        Ok(page)
    }
    pub async fn create(&self, window: bool) -> Result<String> {
        let target = self
            .cdp
            .send(
                "Target.createTarget",
                json!({"browserContextId":self.context,"url":"about:blank","newWindow":window}),
                None,
            )
            .await?;
        Ok(text(&target["targetId"])?.into())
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
        self.cdp
            .send("Target.closeTarget", json!({"targetId":self.handle}), None)
            .await?;
        let mut handles = self.handles();
        handles.retain(|h| h != &self.handle);
        Ok(json!(handles))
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
        timeout(limit, wait)
            .await
            .map_err(|_| Fault::new("timeout"))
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
        match timeout(limit, nav).await {
            Ok(result) => result,
            Err(_) => {
                let _ = self.call("Page.stopLoading", json!({})).await;
                Err(Fault::new("timeout"))
            }
        }
    }
}
pub struct Pool {
    _root: Child,
    _profile: tempfile::TempDir,
    cdp: Cdp,
    warm: Mutex<mpsc::Receiver<Page>>,
    pub version: String,
}
impl Pool {
    pub async fn start() -> Result<Self> {
        let profile = tempfile::tempdir().map_err(Fault::internal)?;
        let mut cmd =
            Command::new(std::env::var("CHROME_BIN").unwrap_or("chrome-headless-shell".into()));
        cmd.args(["--remote-debugging-port=0","--disable-dev-shm-usage","--disable-background-networking","--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows","--no-first-run","--mute-audio","--disable-smooth-scrolling","--disable-domain-reliability",
            "--disable-features=BackForwardCache,AcceptCHFrame,AutofillServerCommunication,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,DeclarativePerformanceObserver,DIPS,AudioServiceOutOfProcess,SpeculationRules",
            "--js-flags=--single-threaded --battery-saver-mode"])
            .arg(format!("--user-data-dir={}",profile.path().display()));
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
        let cdp = Cdp::connect(&url).await?;
        cdp.send("Target.setDiscoverTargets", json!({"discover":true}), None)
            .await?;
        let info = cdp.send("Browser.getVersion", json!({}), None).await?;
        let version = text(&info["product"])?.rsplit('/').next().unwrap().into();
        let (tx, rx) = mpsc::channel(2);
        let warmer = cdp.clone();
        tokio::spawn(async move {
            while let Ok(permit) = tx.reserve().await {
                match Page::open(warmer.clone()).await {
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
            warm: Mutex::new(rx),
            version,
        })
    }
    pub async fn take(&self) -> Result<Page> {
        if let Ok(page) = self.warm.lock().await.try_recv() {
            if page.handles().contains(&page.handle) {
                return Ok(page);
            }
        }
        // A cancelled HTTP request must not orphan an in-flight creation.
        // The detached task drops its Page (and disposes the context).
        tokio::spawn(Page::open(self.cdp.clone()))
            .await
            .map_err(Fault::internal)?
    }
}

#[cfg(test)]
mod simulation;

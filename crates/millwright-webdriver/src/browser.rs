use super::*;
use futures_util::{SinkExt, StreamExt};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    sync::{broadcast, mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Clone)]
struct Cdp {
    paint: Arc<Mutex<()>>,
    tx: mpsc::UnboundedSender<(Value, oneshot::Sender<Result>)>,
    loads: broadcast::Sender<String>,
}
impl Cdp {
    async fn connect(url: &str) -> Result<Self> {
        let (mut ws, _) = connect_async(url).await.map_err(Fault::internal)?;
        let (tx, mut rx) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
        let (loads, _) = broadcast::channel(1024);
        let events = loads.clone();
        tokio::spawn(async move {
            let mut pending = HashMap::new();
            let mut id = 0u64;
            loop {
                tokio::select! {
                    request=rx.recv()=>{
                        let Some((mut msg,reply))=request else{break};
                        id+=1;
                        msg["id"]=json!(id);
                        if ws.send(Message::Text(msg.to_string().into())).await.is_err(){break}
                        pending.insert(id,reply);
                        if id.is_multiple_of(256) {pending.retain(|_,v|!v.is_closed());}
                    }
                    response=ws.next()=>{
                        let Some(Ok(msg))=response else{break};
                        if !msg.is_text(){continue}
                        let Ok(mut v)=serde_json::from_slice::<Value>(&msg.into_data()) else{break};
                        if let Some(channel)=v["id"].as_u64().and_then(|i|pending.remove(&i)){
                            let _=channel.send(if v["error"].is_null(){Ok(v["result"].take())}else{Err(Fault::internal(&v["error"]))});
                        }else if v["method"]=="Page.loadEventFired"{
                            let _=events.send(v["sessionId"].as_str().unwrap_or_default().into());
                        }
                    }
                }
            }
        });
        Ok(Self {
            tx,
            loads,
            paint: Arc::default(),
        })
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
    painter: Option<tokio::task::JoinHandle<()>>,
    activity: Arc<AtomicBool>,
    cdp: Cdp,
    context: String,
    sid: String,
    pub handle: String,
    pub slot: String,
}
impl Drop for Page {
    fn drop(&mut self) {
        if let Some(task) = self.painter.take() {
            task.abort();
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
            painter: None,
            activity: Arc::default(),
            context: text(&context["browserContextId"])?.into(),
            handle: String::new(),
            sid: String::new(),
            cdp,
            slot: Uuid::new_v4().to_string(),
        };
        let target=page.cdp.send("Target.createTarget",json!({"browserContextId":page.context,"url":"about:blank","enableBeginFrameControl":true}),None).await?;
        page.handle = text(&target["targetId"])?.into();
        let attach = page
            .cdp
            .send(
                "Target.attachToTarget",
                json!({"targetId":page.handle,"flatten":true}),
                None,
            )
            .await?;
        page.sid = text(&attach["sessionId"])?.into();
        page.call("Page.enable", json!({})).await?;
        let source = format!("{}('{}')", include_str!("dom.js"), page.slot);
        page.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source":source,"runImmediately":true}),
        )
        .await?;
        Ok(page)
    }
    pub fn start_paint(&mut self) {
        let cdp = self.cdp.clone();
        let sid = self.sid.clone();
        let activity = self.activity.clone();
        self.painter = Some(tokio::spawn(async move {
            let mut idle = 0;
            loop {
                tokio::time::sleep(Duration::from_millis(if idle < 5 { 40 } else { 200 })).await;
                let _guard = cdp.paint.lock().await;
                let Ok(frame) = cdp
                    .send(
                        "HeadlessExperimental.beginFrame",
                        json!({"noDisplayUpdates":true}),
                        Some(&sid),
                    )
                    .await
                else {
                    break;
                };
                if activity.swap(false, Ordering::Relaxed) || frame["hasDamage"] == true {
                    idle = 0
                } else {
                    idle += 1
                }
            }
        }));
    }
    pub async fn screenshot(&self) -> Result {
        let _guard = self.cdp.paint.lock().await;
        let frame = self
            .call(
                "HeadlessExperimental.beginFrame",
                json!({"screenshot":{"format":"png"}}),
            )
            .await?;
        if frame["screenshotData"].is_string() {
            return Ok(frame["screenshotData"].clone());
        }
        Err(Fault::new("unable to capture screen"))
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
        self.activity.store(true, Ordering::Relaxed);
        self.cdp
            .send(method, params, Some(&self.sid))
            .await
            .map_err(|Fault(code, detail)| Fault(code, format!("{method}: {detail}")))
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
        cmd.args(["--enable-begin-frame-control","--run-all-compositor-stages-before-draw","--remote-debugging-port=0","--disable-dev-shm-usage","--disable-background-networking","--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows","--no-first-run","--mute-audio","--disable-smooth-scrolling","--disable-domain-reliability",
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
            return Ok(page);
        }
        Page::open(self.cdp.clone()).await
    }
}

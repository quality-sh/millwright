#[cfg(test)]
use super::healthy;
use super::{
    json, mpsc, oneshot, proxy, state, timeout, Arc, AsyncMutex, Cdp, CdpEvent, Duration, Events,
    Page, Pool, Request, Result, Root, SyncMutex, Value,
};
#[cfg(test)]
use std::collections::HashSet;

pub type Requests = mpsc::Receiver<(Value, oneshot::Sender<Result>)>;
pub fn empty_pool() -> Pool {
    Pool {
        script: "",
        roots: vec![],
        next: 0.into(),
        proxy: None,
        version: String::new(),
    }
}
pub fn observer_count(events: &Events) -> usize {
    events
        .observers
        .by_owner
        .lock()
        .unwrap()
        .values()
        .map(|v| v.len())
        .sum()
}
pub fn console(events: &Events, state: &SyncMutex<state::State>, target: &str, n: u32) {
    let (target, owner) = state.lock().unwrap().event_route(target).unwrap();
    events.publish(
        &owner,
        &target,
        "Runtime.consoleAPICalled",
        &json!({"args":[{"type":"number","value":n}]}),
    );
}
pub fn attached_page() -> (Page, Requests, Arc<SyncMutex<state::State>>, Events) {
    let fixture = closing_page();
    let attachment = super::Attachment::default();
    attachment.sid.set("s".into()).unwrap();
    fixture
        .0
        .attached
        .lock()
        .unwrap()
        .insert("a".into(), Arc::new(attachment));
    fixture
}
#[tokio::test]
// @provenance verification: examples
// @provenance rule: rule_mw_webdriver_windows
async fn observers_are_scoped_to_the_owner_and_matching_method() {
    let (page, _requests, state, events) = closing_page();
    let mut other = page.isolated_view().unwrap();
    other.context = "other".into();
    state.lock().unwrap().claim("b", "other");
    let one = page.observe(|_, method| method == "Runtime.consoleAPICalled");
    let two = other.observe(|_, _| true);
    let muted = other.observe(|_, _| false);
    let mut a = one.subscribe();
    let mut b = two.subscribe();
    let mut ignored = muted.subscribe();
    console(&events, &state, "a", 1);
    console(&events, &state, "b", 2);
    assert_eq!(a.try_recv().unwrap().target, "a");
    assert_eq!(b.try_recv().unwrap().target, "b");
    for receiver in [&mut a, &mut b, &mut ignored] {
        assert!(matches!(
            receiver.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
    }
    drop((one, two, muted));
    assert_eq!(observer_count(&events), 0);
}
pub fn closing_page() -> (Page, Requests, Arc<SyncMutex<state::State>>, Events) {
    let (tx, requests) = mpsc::channel::<Request>(128);
    let loads = Events::default();
    let state = Arc::new(SyncMutex::new(state::State::default()));
    for id in ["a", "b"] {
        state.lock().unwrap().event(
            "Target.targetCreated",
            "",
            &json!({"targetInfo":{"type":"page","targetId":id,"browserContextId":"c"}}),
        );
    }
    state.lock().unwrap().top.insert("s".into(), "a".into());
    let page = Page {
        strategy: Default::default(),
        cdp: Cdp {
            endpoint: String::new(),
            tx,
            loads: loads.clone(),
            state: state.clone(),
            anchor: None,
            script: "(()=>{})",
        },
        handle: "a".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        owns_context: true,
        attached: Default::default(),
        site: None,
    };
    (page, requests, state, loads)
}
pub fn dialog_page() -> (Page, Requests) {
    let (tx, requests) = mpsc::channel::<Request>(128);
    let loads = Events::default();
    let state = Arc::new(SyncMutex::new(state::State::default()));
    {
        let mut s = state.lock().unwrap();
        s.event(
            "Target.targetCreated",
            "",
            &json!({"targetInfo":{"type":"page","targetId":"t","browserContextId":"c"}}),
        );
        s.event(
            "Page.javascriptDialogOpening",
            "s",
            &json!({"type":"beforeunload","message":"leave?"}),
        );
    }
    state.lock().unwrap().top.insert("s".into(), "t".into());
    let page = Page {
        strategy: Default::default(),
        site: None,
        cdp: Cdp {
            endpoint: String::new(),
            tx,
            loads,
            state,
            anchor: None,
            script: "(()=>{})",
        },
        handle: "t".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        owns_context: true,
        attached: Default::default(),
    };
    (page, requests)
}
pub async fn traced_pool(script: &'static str) -> Pool {
    let proxy = proxy::Proxy::simulated(
        "https://fixture.invalid/".parse().unwrap(),
        Some(2),
        proxy::CacheMode::Shared,
    )
    .await
    .unwrap();
    let root = Root::start(Some(proxy.clone()), script).await.unwrap();
    root.cdp
        .send(
            "Tracing.start",
            json!({"categories":"v8,devtools.timeline,disabled-by-default-v8.compile"}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(root.version, "151.0.7922.34");
    Pool {
        script,
        roots: vec![AsyncMutex::new(root)],
        next: 0.into(),
        version: String::new(),
        proxy: Some(proxy),
    }
}
pub async fn end_trace(page: &Page) {
    let events = page.cdp.loads.subscribe("trace");
    page.cdp.send("Tracing.end", json!({}), None).await.unwrap();
    let mut hit = false;
    timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                CdpEvent::TraceEnd => break,
                CdpEvent::CacheHit => hit = true,
                _ => (),
            }
        }
    })
    .await
    .unwrap();
    assert!(hit, "Chrome did not deserialize the shared script");
}
pub async fn add_root(pool: &mut Pool) {
    pool.roots.push(AsyncMutex::new(
        Root::start(pool.proxy.clone(), pool.script).await.unwrap(),
    ));
    pool.next.store(1, std::sync::atomic::Ordering::Relaxed);
}
pub async fn kill_first(pool: &Pool) {
    pool.roots[0].lock().await._root.kill().await.unwrap();
}
pub(super) fn trace(method: &str, params: &Value, events: &Events) {
    if method == "Tracing.tracingComplete" {
        events.send("trace", CdpEvent::TraceEnd);
    }
    if method == "Tracing.dataCollected" {
        for item in params["value"].as_array().unwrap() {
            let data = &item["args"]["data"];
            if item["name"] == "v8.compile"
                && data["url"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("https://assets.localhost:"))
                && data["cacheRejected"] == false
                && data["consumedCacheSize"].as_u64().unwrap_or(0) > 0
            {
                eprintln!("V8 cache consumed: {data}");
                events.send("trace", CdpEvent::CacheHit);
            }
        }
    }
}

// @provenance verification: examples
// @provenance rule: rule_mw_pool_crash_respawn
#[tokio::test(start_paused = true)]
async fn simultaneous_replacement_after_disconnect() {
    let slot = Arc::new(AsyncMutex::new(0usize));
    let launches = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut tasks = vec![];
    for _ in 0..64 {
        let slot = slot.clone();
        let launches = launches.clone();
        tasks.push(tokio::spawn(async move {
            *healthy(
                &slot,
                |n| *n != 0,
                || async {
                    launches.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    tokio::task::yield_now().await;
                    Ok(1)
                },
            )
            .await
            .unwrap()
        }));
    }
    for task in tasks {
        assert_eq!(task.await.unwrap(), 1);
    }
    assert!(slot.try_lock().is_ok());
    assert_eq!(launches.load(std::sync::atomic::Ordering::Relaxed), 1);
}

#[tokio::test(start_paused = true)]
async fn screenshot_recovers_when_navigation_replaces_surface() {
    let (tx, mut requests) = mpsc::channel::<Request>(128);
    let loads = Events::default();
    let state = Arc::new(SyncMutex::new(state::State::default()));
    state.lock().unwrap().event(
        "Target.targetCreated",
        "",
        &json!({"targetInfo":{"type":"page","targetId":"t","browserContextId":"c"}}),
    );
    state.lock().unwrap().top.insert("s".into(), "t".into());
    let page = Page {
        strategy: Default::default(),
        site: None,
        cdp: Cdp {
            endpoint: String::new(),
            anchor: None,
            script: "(()=>{})",
            tx,
            loads: loads.clone(),
            state,
        },
        handle: "t".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        owns_context: true,
        attached: Default::default(),
    };
    let peer = tokio::spawn(async move {
        let (first, pending) = requests.recv().await.unwrap();
        loads.send("s", CdpEvent::Loaded);
        let (next, reply) = requests.recv().await.unwrap();
        assert_eq!(first["method"], "Page.captureScreenshot");
        assert_eq!(first, next);
        reply.send(Ok(json!({"data":"png"}))).unwrap();
        drop(pending);
    });
    let shot = timeout(Duration::from_secs(10), page.screenshot(None)).await;
    assert_eq!(shot.unwrap().unwrap(), "png");
    peer.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn burst_close_crash_and_timeout() {
    let (tx, mut requests) = mpsc::channel::<Request>(128);
    let loads = Events::default();
    let state = Arc::new(SyncMutex::new(state::State::default()));
    let cdp = Cdp {
        endpoint: String::new(),
        anchor: None,
        script: "(()=>{})",
        tx,
        loads,
        state: state.clone(),
    };
    let peer = tokio::spawn(async move {
        let mut live = HashSet::new();
        let mut created = 0;
        let mut targets = 0;
        while let Some((msg, reply)) = requests.recv().await {
            let p = &msg["params"];
            let mut s = state.lock().unwrap();
            let result = match msg["method"].as_str().unwrap() {
                "Target.createBrowserContext" => {
                    created += 1;
                    assert!(live.insert(created.to_string()));
                    json!({"browserContextId":created.to_string()})
                }
                "Target.createTarget" => {
                    let c = p["browserContextId"].as_str().unwrap();
                    assert!(live.contains(c));
                    targets += 1;
                    let id = format!("target-{targets}");
                    s.event(
                        "Target.targetCreated",
                        "",
                        &json!({"targetInfo":{"type":"page","targetId":id,"browserContextId":c}}),
                    );
                    json!({"targetId":id})
                }
                "Target.attachToTarget" => json!({"sessionId":p["targetId"]}),
                "Target.closeTarget" => {
                    s.event("Target.targetDestroyed", "", p);
                    json!({})
                }
                "Target.disposeBrowserContext" => {
                    let c = p["browserContextId"].as_str().unwrap();
                    assert!(live.remove(c), "context disposed twice");
                    for id in s.handles(c) {
                        s.event("Target.targetDestroyed", "", &json!({"targetId":id}));
                    }
                    json!({})
                }
                "Page.navigate" => json!({"loaderId":"never-completes"}),
                "Page.stopLoading"
                | "Target.activateTarget"
                | "Target.setAutoAttach"
                | "Runtime.enable"
                | "Page.enable"
                | "Network.enable"
                | "Page.addScriptToEvaluateOnNewDocument" => json!({}),
                other => panic!("unexpected {other}"),
            };
            let _ = reply.send(Ok(result));
        }
        assert!(live.is_empty());
        created
    });
    let mut jobs = tokio::task::JoinSet::new();
    for i in 0..64 {
        let client = cdp.clone();
        jobs.spawn(async move {
            let mut page = Page::open(client, None, Default::default()).await.unwrap();
            let original = page.handle.clone();
            let popup = page.create(false).await.unwrap();
            page.switch(&popup).await.unwrap();
            assert_eq!(page.handles(), [original.clone(), popup.clone()]);
            match i % 4 {
                0 => {
                    assert_eq!(page.close_window().await.unwrap(), json!([original]));
                }
                1 => {
                    let err = page
                        .navigate("Page.navigate", json!({}), Duration::from_secs(1))
                        .await
                        .unwrap_err();
                    assert_eq!(err.0, "timeout");
                }
                2 => {
                    page.cdp.state.lock().unwrap().event(
                        "Target.targetCrashed",
                        "",
                        &json!({"targetId":popup}),
                    );
                    assert_eq!(page.switch(&popup).await.unwrap_err().0, "no such window");
                }
                _ => return,
            }
            page.switch(&original).await.unwrap();
            page.close().await.unwrap();
        });
    }
    while let Some(r) = jobs.join_next().await {
        r.unwrap();
    }
    drop(cdp);
    assert_eq!(peer.await.unwrap(), 64);
}

pub fn frame_initialized(state: &mut state::State, sid: &str) {
    state.initialized.insert(sid.into());
}

#[tokio::test(start_paused = true)]
async fn early_frame_world_waits_for_injection() {
    let (page, mut requests, state, events) = closing_page();
    {
        let mut state = state.lock().unwrap();
        state.event(
            "Target.attachedToTarget",
            "s",
            &json!({"sessionId":"child","targetInfo":{"targetId":"iframe","type":"iframe"}}),
        );
        state.event("Runtime.executionContextCreated", "child", &json!({"context":{"uniqueId":"world","auxData":{"frameId":"iframe","isDefault":true}}}));
    }
    let call = tokio::spawn(async move {
        page.frame_call(&["iframe".into()], "Runtime.evaluate", json!({}))
            .await
    });
    let (msg, reply) = requests.recv().await.unwrap();
    assert_eq!(msg["method"], "DOM.getFrameOwner");
    reply.send(Ok(json!({}))).unwrap();
    events.send("child", CdpEvent::Ready);
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert!(requests.is_empty());
    frame_initialized(&mut state.lock().unwrap(), "child");
    events.send("child", CdpEvent::Ready);
    let (msg, reply) = requests.recv().await.unwrap();
    assert_eq!(msg["method"], "Runtime.evaluate");
    assert_eq!(msg["params"]["uniqueContextId"], "world");
    reply.send(Ok(json!(42))).unwrap();
    assert_eq!(call.await.unwrap().unwrap(), json!(42));
}

#[tokio::test(start_paused = true)]
async fn packed_teardown_releases_renderer_input_before_destroying_dialog_owner() {
    let (mut page, mut requests, state, _) = closing_page();
    let proxy = proxy::Proxy::simulated(
        "http://fixture.invalid/".parse().unwrap(),
        Some(1),
        proxy::CacheMode::Bypass,
    )
    .await
    .unwrap();
    page.site = Some(proxy.site());
    {
        let mut state = state.lock().unwrap();
        state.top.insert("other".into(), "outside".into());
        state.top.insert("second".into(), "b".into());
        state.event(
            "Target.attachedToTarget",
            "second",
            &json!({"sessionId":"child","targetInfo":{"targetId":"iframe","type":"iframe"}}),
        );
        for sid in ["child", "other"] {
            state.event(
                "Page.javascriptDialogOpening",
                sid,
                &json!({"type":"alert"}),
            );
        }
    }
    let close = tokio::spawn(page.close());
    let mut released = false;
    loop {
        let (msg, reply) = requests.recv().await.unwrap();
        match msg["method"].as_str().unwrap() {
            "Page.handleJavaScriptDialog" => {
                assert_eq!(msg["sessionId"], "child");
                assert_eq!(msg["params"]["accept"], false);
                state
                    .lock()
                    .unwrap()
                    .event("Page.javascriptDialogClosed", "child", &json!({}));
                released = true;
            }
            "Target.closeTarget" if msg["params"]["targetId"] == "b" => assert!(released),
            "Target.closeTarget" => assert_eq!(msg["params"]["targetId"], "a"),
            "Storage.clearDataForOrigin" => {
                reply.send(Ok(json!({}))).unwrap();
                break;
            }
            _ => panic!("{msg}"),
        }
        reply.send(Ok(json!({}))).unwrap();
    }
    close.await.unwrap().unwrap();
    assert!(released);
}

#[tokio::test(start_paused = true)]
async fn packed_frame_is_configured_before_resume() {
    let (page, mut requests, state, _) = closing_page();
    let child = "child";
    state.lock().unwrap().event(
        "Target.attachedToTarget",
        "s",
        &json!({"sessionId":child,"targetInfo":{"targetId":"iframe","type":"iframe"}}),
    );
    let rules = json!({"urlPatterns":[{"urlPattern":"*://*","block":true}]});
    let cdp = page.cdp.clone();
    let expected = rules.clone();
    let initialize = tokio::spawn(async move {
        cdp.initialize(child, "script".into(), Some(rules))
            .await
            .unwrap();
        cdp.resume(child, None).await.unwrap();
    });
    for method in [
        "Network.enable",
        "Network.setBlockedURLs",
        "Page.enable",
        "Page.addScriptToEvaluateOnNewDocument",
        "Runtime.enable",
        "Target.setAutoAttach",
        "Runtime.runIfWaitingForDebugger",
    ] {
        let (msg, reply) = requests.recv().await.unwrap();
        assert_eq!(msg["sessionId"], child);
        assert_eq!(msg["method"], method);
        if method == "Network.setBlockedURLs" {
            assert_eq!(msg["params"], expected);
        }
        if method == "Target.setAutoAttach" {
            assert_eq!(msg["params"]["waitForDebuggerOnStart"], true);
        }
        reply.send(Ok(json!({}))).unwrap();
    }
    initialize.await.unwrap();
    state.lock().unwrap().event(
        "Target.detachedFromTarget",
        "s",
        &json!({"sessionId":child}),
    );
    assert_eq!(
        page.call_session(child, "Runtime.evaluate", json!({}))
            .await
            .unwrap_err()
            .0,
        "no such window"
    );
    assert!(requests.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn navigation_ignores_previous_document_load() {
    let (page, mut requests, state, events) = closing_page();
    let peer = tokio::spawn(async move {
        let (_, reply) = requests.recv().await.unwrap();
        state.lock().unwrap().event(
            "Page.frameNavigated",
            "s",
            &json!({"frame":{"id":"a","loaderId":"old"}}),
        );
        events.send("s", CdpEvent::Loaded);
        reply.send(Ok(json!({"loaderId":"new"}))).unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        state.lock().unwrap().event(
            "Page.frameNavigated",
            "s",
            &json!({"frame":{"id":"a","loaderId":"new"}}),
        );
        events.send("s", CdpEvent::Loaded);
        requests.recv().await;
    });
    page.navigate("Page.navigate", json!({}), Duration::from_secs(1))
        .await
        .unwrap();
    assert_eq!(page.loader().as_deref(), Some("new"));
    drop(page);
    peer.await.unwrap();
}

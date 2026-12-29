//! Exercise the real page lifecycle with a deterministic CDP peer.
use super::*;
use std::collections::HashSet;

#[tokio::test(start_paused = true)]
async fn screenshot_recovers_when_navigation_replaces_surface() {
    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
    let (loads, _) = broadcast::channel(8);
    let state = Arc::new(SyncMutex::new(state::State::default()));
    state.lock().unwrap().event(
        "Target.targetCreated",
        "",
        &json!({"targetInfo":{"type":"page","targetId":"t","browserContextId":"c"}}),
    );
    let page = Page {
        cdp: Cdp {
            tx,
            loads: loads.clone(),
            state,
        },
        handle: "t".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        attached: HashMap::new(),
    };
    let peer = tokio::spawn(async move {
        let (first, pending) = requests.recv().await.unwrap();
        loads.send("s".into()).unwrap();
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
async fn classic_navigation_accepts_beforeunload_without_notifying() {
    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
    let (loads, _) = broadcast::channel(8);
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
    let page = Page {
        cdp: Cdp { tx, loads, state },
        handle: "t".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        attached: HashMap::new(),
    };
    let mut session = Session::new(page);
    session.prompt = state::behavior(&Value::Null).unwrap();
    let peer = tokio::spawn(async move {
        let (msg, reply) = requests.recv().await.unwrap();
        reply.send(Ok(json!({}))).unwrap();
        msg
    });
    let result = session.command("GET", &["timeouts"], json!({})).await;
    let msg = peer.await.unwrap();
    assert_eq!(msg["method"], "Page.handleJavaScriptDialog");
    assert_eq!(msg["params"]["accept"], true);
    result.unwrap();
}

// @provenance verification: property
// @provenance rule: rule_mw_webdriver_context
#[tokio::test(start_paused = true)]
async fn burst_close_crash_and_timeout() {
    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
    let (loads, _) = broadcast::channel(32);
    let state = Arc::new(SyncMutex::new(state::State::default()));
    let cdp = Cdp {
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
                | "Page.enable"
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
            let mut page = Page::open(client).await.unwrap();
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
                _ => return, // cancellation path: Drop owns cleanup.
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

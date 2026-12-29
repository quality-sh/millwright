//! Exercise the real page lifecycle with a deterministic CDP peer.
use super::*;
use std::collections::HashSet;

// @provenance verification: property
// @provenance rule: rule_mw_webdriver_windows
#[tokio::test(start_paused = true)]
async fn close_waits_for_target_destruction() {
    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<Result>)>();
    let (loads, _) = broadcast::channel(8);
    let state = Arc::new(SyncMutex::new(state::State::default()));
    for id in ["a", "b"] {
        state.lock().unwrap().event(
            "Target.targetCreated",
            "",
            &json!({"targetInfo":{"type":"page","targetId":id,"browserContextId":"c"}}),
        );
    }
    let mut session = Session::new(Page {
        cdp: Cdp {
            tx,
            loads: loads.clone(),
            state: state.clone(),
            anchor: None,
        },
        handle: "a".into(),
        context: "c".into(),
        sid: "s".into(),
        slot: "test".into(),
        attached: HashMap::new(),
        site: None,
        session_end: None,
    });
    let peer = tokio::spawn(async move {
        let (msg, reply) = requests.recv().await.unwrap();
        assert_eq!(msg["method"], "Target.closeTarget");
        reply.send(Ok(json!({"success":true}))).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        state
            .lock()
            .unwrap()
            .event("Target.targetDestroyed", "", &json!({"targetId":"a"}));
        let _ = loads.send("destroyed:a".into());
    });
    let handles = session
        .command("DELETE", &["window"], json!({}))
        .await
        .unwrap();
    assert_eq!(handles, json!(["b"]));
    assert_eq!(session.page.handles(), ["b"]);
    assert_eq!(
        session
            .command("GET", &["window"], json!({}))
            .await
            .unwrap_err()
            .0,
        "no such window"
    );
    peer.await.unwrap();
}

pub(super) fn trace(method: &str, params: &Value, events: &broadcast::Sender<String>) {
    if method == "Tracing.tracingComplete" {
        let _ = events.send("trace-end".into());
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
                let _ = events.send("cache-hit".into());
            }
        }
    }
}

// @provenance verification: property
// @provenance rule: rule_mw_pool_crash_respawn
#[tokio::test(start_paused = true)]
async fn simultaneous_replacement_after_disconnect() {
    let slot = Arc::new(Mutex::new(0usize));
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

#[tokio::test]
#[ignore = "requires CHROME_BIN pointing to Chrome for Testing 151.0.7922.34"]
async fn packed_browser_smoke() {
    let proxy = proxy::Proxy::start("https://fixture.invalid/".parse().unwrap(), Some(2), true)
        .await
        .unwrap();
    let root = Root::start(Some(proxy.clone())).await.unwrap();
    root.cdp
        .send(
            "Tracing.start",
            json!({"categories":"v8,devtools.timeline,disabled-by-default-v8.compile"}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(root.version, "151.0.7922.34");
    let mut pool = Pool {
        roots: vec![Mutex::new(root)],
        next: 0.into(),
        version: String::new(),
        proxy: Some(proxy),
    };
    let (a, b) = tokio::join!(pool.take(), pool.take());
    let mut a = Session::new(a.unwrap());
    let mut b = Session::new(b.unwrap());
    assert_eq!(a.page.handles(), [a.page.handle.as_str()]);
    assert_eq!(b.page.handles(), [b.page.handle.as_str()]);
    async fn visit(session: &mut Session) {
        let url = "https://fixture.invalid/test?x=1#hash";
        session
            .command("POST", &["url"], json!({"url":url}))
            .await
            .unwrap();
        assert_eq!(
            session.command("GET", &["url"], json!({})).await.unwrap(),
            url
        );
    }
    async fn eval(session: &mut Session, js: &str) -> Value {
        session
            .command("POST", &["execute", "sync"], json!({"script":js,"args":[]}))
            .await
            .unwrap()
    }
    tokio::join!(visit(&mut a), visit(&mut b));
    assert_eq!(eval(&mut a, "return window.loaded").await, json!(true));
    let other = eval(&mut b, "return location.href").await;
    let script = format!("return fetch({other},{{mode:'no-cors'}}).then(()=>false,()=>true)");
    assert_eq!(
        eval(&mut a, &script).await,
        json!(true),
        "cross-session fetch escaped"
    );
    eval(&mut a,"return new Promise(resolve=>{indexedDB.open('one').onsuccess=e=>{e.target.result.close();resolve(true)}})").await;
    assert_eq!(
        eval(&mut b, "return indexedDB.databases().then(d=>d.length)").await,
        json!(0)
    );
    for _ in 0..4 {
        let mut c = Session::new(pool.take().await.unwrap());
        visit(&mut c).await;
        assert_eq!(eval(&mut c, "return window.loaded").await, json!(true));
        c.page.close().await.unwrap();
    }
    let mut events = a.page.cdp.loads.subscribe();
    a.page
        .cdp
        .send("Tracing.end", json!({}), None)
        .await
        .unwrap();
    let mut hit = false;
    timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await.unwrap().as_str() {
                "trace-end" => break,
                "cache-hit" => hit = true,
                _ => (),
            }
        }
    })
    .await
    .unwrap();
    assert!(hit, "Chrome did not deserialize the shared script");
    eval(&mut a, "document.cookie='key=one';localStorage.key='one';").await;
    assert_eq!(
        eval(
            &mut b,
            "return [document.cookie,localStorage.getItem('key')]"
        )
        .await,
        json!(["", null])
    );
    eval(&mut b, "document.cookie='key=two';localStorage.key='two';").await;
    assert_eq!(
        eval(&mut a, "return [document.cookie,localStorage.key]").await,
        json!(["key=one", "one"])
    );
    pool.roots
        .push(Mutex::new(Root::start(pool.proxy.clone()).await.unwrap()));
    pool.next.store(1, std::sync::atomic::Ordering::Relaxed);
    let mut survivor = Session::new(pool.take().await.unwrap());
    visit(&mut survivor).await;
    pool.roots[0].lock().await._root.kill().await.unwrap();
    timeout(Duration::from_secs(5), a.page.cdp.tx.closed())
        .await
        .unwrap();
    let mut next = Session::new(pool.take().await.unwrap());
    visit(&mut next).await;
    assert_eq!(
        eval(&mut survivor, "return window.loaded").await,
        json!(true)
    );
    survivor.page.close().await.unwrap();
    next.page.close().await.unwrap();
}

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
        session_end: None,
        site: None,
        cdp: Cdp {
            anchor: None,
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
        session_end: None,
        site: None,
        cdp: Cdp {
            tx,
            loads,
            state,
            anchor: None,
        },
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
        anchor: None,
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
            let mut page = Page::open(client, None).await.unwrap();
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

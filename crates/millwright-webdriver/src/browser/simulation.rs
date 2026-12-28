//! Exercise the real page lifecycle with a deterministic CDP peer.
use super::*;
use std::collections::HashSet;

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

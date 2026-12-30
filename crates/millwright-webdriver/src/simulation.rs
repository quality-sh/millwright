use crate::{browser, json, state, Duration, Session, Value, DOM};
use browser::simulation::{
    add_root, closing_page, dialog_page, end_trace, kill_first, traced_pool,
};
use tokio::time::timeout;
// @provenance verification: property
// @provenance rule: rule_mw_webdriver_windows
#[tokio::test(start_paused = true)]
async fn close_waits_for_target_destruction() {
    let (page, mut requests, state, loads) = closing_page();
    let mut session = Session::new(page);
    let peer = tokio::spawn(async move {
        let (msg, reply) = requests.recv().await.unwrap();
        assert_eq!(msg["method"], "Target.closeTarget");
        reply.send(Ok(json!({"success":true}))).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        state
            .lock()
            .unwrap()
            .event("Target.targetDestroyed", "", &json!({"targetId":"a"}));
        loads.destroyed("a");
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

#[tokio::test]
#[ignore = "requires CHROME_BIN pointing to Chrome for Testing 151.0.7922.34"]
async fn packed_browser_smoke() {
    let mut pool = traced_pool(DOM).await;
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
    let popup = format!(
        "return new Promise(resolve=>{{window.report=resolve;window.open('/popup#'+{other})}})"
    );
    assert_eq!(
        timeout(Duration::from_secs(4), eval(&mut a, &popup))
            .await
            .unwrap(),
        json!(true),
        "popup escaped before WebDriver switched to it"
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
    end_trace(&a.page).await;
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
    add_root(&mut pool).await;
    let mut survivor = Session::new(pool.take().await.unwrap());
    visit(&mut survivor).await;
    kill_first(&pool).await;
    timeout(Duration::from_secs(5), a.page.on_disconnect())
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
async fn classic_navigation_accepts_beforeunload_without_notifying() {
    let (page, mut requests) = dialog_page();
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
    assert!(session.page.dialog().is_none());
    result.unwrap();
}

#[tokio::test(start_paused = true)]
async fn detached_child_interrupts_pending_evaluation() {
    let (page, mut requests, state, loads) = closing_page();
    {
        let mut registry = state.lock().unwrap();
        registry.event(
            "Target.attachedToTarget",
            "s",
            &json!({"sessionId":"child","targetInfo":{"type":"iframe","targetId":"f"}}),
        );
        registry.event(
            "Runtime.executionContextCreated",
            "child",
            &json!({"context":{"uniqueId":"realm","auxData":{"isDefault":true,"frameId":"f"}}}),
        );
        browser::simulation::frame_initialized(&mut registry, "child");
    }
    let peer = tokio::spawn(async move {
        let (request, mut reply) = requests.recv().await.unwrap();
        assert_eq!(request["sessionId"], "child");
        assert_eq!(request["params"]["uniqueContextId"], "realm");
        state.lock().unwrap().event(
            "Target.detachedFromTarget",
            "s",
            &json!({"sessionId":"child"}),
        );
        loads.destroyed("child");
        reply.closed().await;
    });
    let path = ["f".to_string()];
    let eval = || page.frame_call(&path, "Runtime.evaluate", json!({"expression":"window"}));
    assert_eq!(
        timeout(Duration::from_secs(1), eval())
            .await
            .unwrap()
            .unwrap_err()
            .0,
        "no such window"
    );
    peer.await.unwrap();
    assert_eq!(eval().await.unwrap_err().0, "no such window");
}

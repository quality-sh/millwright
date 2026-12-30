use crate::{
    browser::{
        simulation,
        websocket::{client_async, Message, SinkExt, StreamExt, WebSocketStream},
        Events,
    },
    Config, Server, Session, Sessions,
};
use axum::{body::Body, http::Request, Router};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tower::ServiceExt;

type Socket = WebSocketStream<TcpStream>;
struct Fixture {
    app: Router,
    addr: std::net::SocketAddr,
    requests: simulation::Requests,
    events: Events,
    slots: Arc<tokio::sync::Semaphore>,
    state: Arc<std::sync::Mutex<millwright_engine::state::State>>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        let server = Arc::new(Server {
            pool: simulation::empty_pool(),
            config: Config::default(),
            sessions: Sessions::default(),
        });
        let (page, requests, state, events) = simulation::attached_page();
        state.lock().unwrap().claim("b", "other");
        let mut session = Session::new(page);
        let endpoint = super::Endpoint::new();
        let slots = endpoint.slots.clone();
        session.bidi = Some(endpoint);
        let classic = session.page.isolated_view().unwrap();
        server.register("one".into(), session).await;
        server
            .register("classic".into(), Session::new(classic))
            .await;
        let app = crate::routes(server);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let service = app.clone();
        let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
        Self {
            app,
            addr,
            requests,
            state,
            events,
            slots,
            server,
        }
    }
    async fn connect(&self) -> Socket {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        client_async(format!("ws://{}/session/one", self.addr), stream)
            .await
            .unwrap()
            .0
    }
    async fn empty(&self) {
        let _slots = timeout(Duration::from_secs(3), self.slots.acquire_many(8))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(simulation::observer_count(&self.events), 0);
    }
    async fn delete(&mut self) {
        let req = Request::delete("/session/one")
            .header("host", "localhost")
            .body(Body::empty())
            .unwrap();
        let response = tokio::spawn(self.app.clone().oneshot(req));
        let (msg, reply) = timeout(Duration::from_secs(2), self.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["method"], "Target.disposeBrowserContext");
        reply.send(Ok(json!({}))).unwrap();
        assert_eq!(response.await.unwrap().unwrap().status(), 200);
    }
}
async fn receive(socket: &mut Socket) -> Message {
    timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
async fn read(socket: &mut Socket) -> Value {
    serde_json::from_str(receive(socket).await.to_text().unwrap()).unwrap()
}
async fn send(socket: &mut Socket, id: u32, method: &str, params: Value) {
    socket
        .send(Message::text(
            json!({"id":id,"method":method,"params":params}).to_string(),
        ))
        .await
        .unwrap();
}

#[tokio::test]
// @provenance verification: examples
// @provenance rule: rule_mw_webdriver_context
async fn route_authorization_and_deletion() {
    let mut f = Fixture::new().await;
    for (id, headers, status) in [
        ("one", vec![("host", "localhost"), ("origin", "null")], 403),
        ("one", vec![("host", "evil.invalid")], 403),
        (
            "one",
            vec![("host", "localhost"), ("host", "localhost")],
            403,
        ),
        ("classic", vec![("host", "localhost")], 403),
        ("one", vec![("host", "localhost")], 400),
        ("deleted", vec![("host", "localhost")], 403),
    ] {
        if id == "deleted" {
            f.delete().await;
        }
        let mut req = Request::get(if id == "classic" {
            "/session/classic"
        } else {
            "/session/one"
        });
        for (key, value) in headers {
            req = req.header(key, value);
        }
        assert_eq!(
            f.app
                .clone()
                .oneshot(req.body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            status
        );
    }
    f.empty().await;
}

#[tokio::test]
async fn invalid_frames_and_commands_keep_socket_alive() {
    let f = Fixture::new().await;
    let mut ws = f.connect().await;
    for frame in [
        Message::text("{bad"),
        Message::text("[]"),
        Message::text(r#"{"method":"session.status","params":{}}"#),
        Message::text(r#"{"id":1.2,"method":"session.status","params":{}}"#),
        Message::text(r#"{"id":9007199254740992,"method":"session.status","params":{}}"#),
        Message::binary(vec![1]),
    ] {
        ws.send(frame).await.unwrap();
        let result = read(&mut ws).await;
        assert_eq!(result["error"], "invalid argument");
        assert_eq!(result.get("id"), Some(&Value::Null));
    }
    for (method, params) in [
        ("session.subscribe", json!({"events":[]})),
        ("session.unsubscribe", json!({"subscriptions":["missing"]})),
        (
            "script.callFunction",
            json!({"target":{"context":"a"},"functionDeclaration":"()=>0","arguments":{},"awaitPromise":true}),
        ),
        (
            "browsingContext.captureScreenshot",
            json!({"context":"a","origin":"bad"}),
        ),
        (
            "browsingContext.captureScreenshot",
            json!({"context":"a","format":{}}),
        ),
        (
            "browsingContext.captureScreenshot",
            json!({"context":"a","clip":{"type":"box"}}),
        ),
        (
            "browsingContext.locateNodes",
            json!({"context":"a","locator":{"type":"bad","value":"x"}}),
        ),
    ] {
        send(&mut ws, 3, method, params).await;
        assert_eq!(read(&mut ws).await["error"], "invalid argument");
    }
    send(
        &mut ws,
        4,
        "script.evaluate",
        json!({"target":{"context":"a","sandbox":"private"},"expression":"1","awaitPromise":false}),
    )
    .await;
    assert_eq!(read(&mut ws).await["error"], "unsupported operation");
    ws.close(None).await.unwrap();
    f.empty().await;
}

#[tokio::test]
// @provenance verification: examples
// @provenance rule: rule_mw_webdriver_windows
async fn other_context_is_inaccessible() {
    let f = Fixture::new().await;
    let mut ws = f.connect().await;
    for (method, p) in [
        (
            "session.subscribe",
            json!({"events":["log"],"contexts":["b"]}),
        ),
        ("browsingContext.getTree", json!({"root":"b"})),
        (
            "browsingContext.create",
            json!({"type":"tab","referenceContext":"b"}),
        ),
        ("browsingContext.close", json!({"context":"b"})),
        (
            "browsingContext.navigate",
            json!({"context":"b","url":"about:blank"}),
        ),
        ("browsingContext.captureScreenshot", json!({"context":"b"})),
        ("browsingContext.locateNodes", json!({"context":"b"})),
    ] {
        send(&mut ws, 1, method, p).await;
        assert_eq!(read(&mut ws).await["error"], "no such window");
    }
}

#[tokio::test]
async fn lag_and_blocked_tree_do_not_block_frames_or_delete() {
    let mut f = Fixture::new().await;
    let mut ws = f.connect().await;
    send(&mut ws, 1, "session.subscribe", json!({"events":["log"]})).await;
    assert_eq!(read(&mut ws).await["type"], "success");
    send(&mut ws, 2, "browsingContext.getTree", json!({})).await;
    let (msg, _held) = timeout(Duration::from_secs(2), f.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(msg["method"], "Page.getFrameTree");
    ws.send(Message::Ping(vec![42].into())).await.unwrap();
    assert_eq!(receive(&mut ws).await, Message::Pong(vec![42].into()));
    for i in 0..700 {
        simulation::console(&f.events, &f.state, "a", i);
    }
    send(&mut ws, 3, "session.status", json!({})).await;
    let mut status = false;
    let mut last = false;
    while !(status && last) {
        let frame = read(&mut ws).await;
        status |= frame["id"] == 3 && frame["type"] == "success";
        last |= frame["params"]["text"] == "699";
    }
    simulation::console(&f.events, &f.state, "b", 700);
    simulation::console(&f.events, &f.state, "a", 701);
    assert_eq!(read(&mut ws).await["params"]["text"], "701");
    f.delete().await;
    assert!(receive(&mut ws).await.is_close());
    f.empty().await;
}

#[tokio::test]
async fn browser_disconnect_closes_all_sockets() {
    let mut f = Fixture::new().await;
    let mut sockets = Vec::new();
    for _ in 0..8 {
        sockets.push(f.connect().await);
    }
    let stream = TcpStream::connect(f.addr).await.unwrap();
    assert!(client_async(format!("ws://{}/session/one", f.addr), stream)
        .await
        .is_err());
    f.requests.close();
    for mut ws in sockets {
        assert!(receive(&mut ws).await.is_close());
    }
    f.empty().await;
}

#[tokio::test]
async fn cancelled_evaluation_releases_its_group() {
    let mut f = Fixture::new().await;
    let mut ws = f.connect().await;
    send(
        &mut ws,
        1,
        "script.evaluate",
        json!({"target":{"context":"a"},"expression":"pending","awaitPromise":true}),
    )
    .await;
    let (eval, _held) = timeout(Duration::from_secs(2), f.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(eval["method"], "Runtime.evaluate");
    ws.close(None).await.unwrap();
    let (release, reply) = timeout(Duration::from_secs(2), f.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(release["method"], "Runtime.releaseObjectGroup");
    assert_eq!(
        release["params"]["objectGroup"],
        eval["params"]["objectGroup"]
    );
    let _ = reply.send(Ok(json!({})));
    f.empty().await;
}

#[tokio::test]
async fn popup_subscription_applies_options_once_before_classic_switch() {
    let (page, mut requests, _, _) = simulation::attached_page();
    let mut session = Session::new(page);
    session.options = crate::chrome_options::ChromeOptions::parse(
        &json!({"goog:chromeOptions":{"args":["--user-agent=popup-test"]}}),
        None,
        false,
    )
    .unwrap();
    let session = Arc::new(tokio::sync::Mutex::new(Some(session)));
    let handle = Arc::downgrade(&session);
    let commands = async {
        super::dispatch(&handle,&Default::default(),&json!({"id":1,"method":"session.subscribe","params":{"contexts":["b"],"events":["network"]}})).await.unwrap();
        session
            .lock()
            .await
            .as_mut()
            .unwrap()
            .command("POST", &["window"], json!({"handle":"b"}))
            .await
            .unwrap();
    };
    let responder = async {
        let mut configured = false;
        loop {
            let (msg, reply) = requests.recv().await.unwrap();
            let method = msg["method"].as_str().unwrap();
            match method {
                "Target.attachToTarget" => assert_eq!(msg["params"]["targetId"], "b"),
                "Emulation.setUserAgentOverride" => {
                    assert!(!configured);
                    assert_eq!(msg["sessionId"], "popup");
                    assert_eq!(msg["params"]["userAgent"], "popup-test");
                    configured = true;
                }
                "Target.activateTarget" => assert!(configured),
                _ => (),
            }
            reply.send(Ok(json!({"sessionId":"popup"}))).unwrap();
            if method == "Target.activateTarget" {
                break;
            }
        }
    };
    timeout(Duration::from_secs(2), async {
        tokio::join!(commands, responder)
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn redirected_navigation_and_thrown_primitive() {
    let mut f = Fixture::new().await;
    let mut ws = f.connect().await;
    send(
        &mut ws,
        1,
        "browsingContext.navigate",
        json!({"context":"a","url":"https://example.com/start"}),
    )
    .await;
    for (method, result) in [
        ("Page.navigate", json!({"loaderId":"doc"})),
        (
            "Page.getFrameTree",
            json!({"frameTree":{"frame":{"loaderId":"doc","url":"https://example.com/final","urlFragment":"#anchor"}}}),
        ),
    ] {
        let (msg, reply) = timeout(Duration::from_secs(2), f.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["method"], method);
        reply.send(Ok(result)).unwrap();
    }
    assert_eq!(
        read(&mut ws).await["result"]["url"],
        "https://example.com/final#anchor"
    );
    send(
        &mut ws,
        2,
        "script.evaluate",
        json!({"target":{"context":"a"},"expression":"throw false","awaitPromise":false}),
    )
    .await;
    let (msg, reply) = timeout(Duration::from_secs(2), f.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(msg["method"], "Runtime.evaluate");
    reply.send(Ok(json!({"exceptionDetails":{"exception":{"type":"boolean","value":false},"text":"Uncaught"}}))).unwrap();
    let result = read(&mut ws).await;
    let details = &result["result"]["exceptionDetails"];
    assert_eq!(details["text"], "false");
    assert_eq!(
        details["exception"],
        json!({"type":"boolean","value":false})
    );
}

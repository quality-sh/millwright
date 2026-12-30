mod context;
mod events;
mod script;

use crate::{Server, Session};
use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::StatusCode,
    response::Response,
};
use millwright_engine::browser::{
    websocket::{
        tungstenite::{handshake::server::create_response, protocol::Role, Message},
        upgrade, SinkExt, StreamExt, TokioIo, WebSocketStream,
    },
    Observation, Observer, Page,
};
use millwright_engine::{invalid, text, Fault, Result};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::{broadcast, watch, Mutex};
use tokio::time::timeout;

type Handle = Weak<Mutex<Option<Session>>>;

pub struct Endpoint {
    lifetime: watch::Sender<()>,
    observer: Observer,
}

impl Endpoint {
    pub fn new(page: &Page) -> Self {
        Self {
            lifetime: watch::channel(()).0,
            observer: page.observe(),
        }
    }
}

pub async fn upgrade(
    State(server): State<Arc<Server>>,
    Path(id): Path<String>,
    mut request: Request,
) -> std::result::Result<Response, StatusCode> {
    let handle = server
        .sessions
        .0
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or(StatusCode::FORBIDDEN)?;
    let guard = handle.lock().await;
    let session = guard
        .as_ref()
        .filter(|s| !s.page.disconnected())
        .ok_or(StatusCode::FORBIDDEN)?;
    let endpoint = session.bidi.as_ref().ok_or(StatusCode::FORBIDDEN)?;
    let events = endpoint.observer.subscribe();
    let mut lifetime = endpoint.lifetime.subscribe();
    let connection = upgrade::on(&mut request);
    let response = create_response(&request.map(|_| ())).map_err(|_| StatusCode::BAD_REQUEST)?;
    let weak = Arc::downgrade(&handle);
    tokio::spawn(async move {
        let Ok(Ok(stream)) = timeout(Duration::from_secs(10), connection).await else {
            return;
        };
        let mut socket =
            WebSocketStream::from_raw_socket(TokioIo::new(stream), Role::Server, None).await;
        tokio::select! {
            biased;
            _ = lifetime.changed() => (),
            _ = serve(&mut socket, weak, events) => (),
        }
        let _ = timeout(Duration::from_secs(1), async {
            if socket.close(None).await.is_ok() {
                while let Some(Ok(message)) = socket.next().await {
                    if message.is_close() {
                        break;
                    }
                }
            }
        })
        .await;
    });
    Ok(response.map(|_| Body::empty()))
}

async fn serve(
    socket: &mut WebSocketStream<TokioIo<upgrade::Upgraded>>,
    handle: Handle,
    mut events: broadcast::Receiver<Arc<Observation>>,
) {
    let mut subscriptions = events::Subscriptions::default();
    loop {
        let response = tokio::select! {
            message=socket.next()=>match message {
                Some(Ok(Message::Text(body))) => {
                    let command = serde_json::from_str(&body).unwrap_or(Value::Null);
                    let result = timeout(Duration::from_secs(60), dispatch(&handle,&mut subscriptions,&command)).await;
                    reply(&command,result.unwrap_or_else(|_|Err(Fault::new("timeout"))))
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_)))=>continue,
                _=>return,
            },
            event=events.recv()=>{
                let Ok(event)=event else {return};
                let Some(message)=subscriptions.event(&event) else {continue};
                message
            }
        };
        if !matches!(
            timeout(
                Duration::from_secs(5),
                socket.send(Message::Text(response.to_string().into()))
            )
            .await,
            Ok(Ok(()))
        ) {
            return;
        }
    }
}

fn id(command: &Value) -> Option<u64> {
    command["id"]
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
}

fn reply(command: &Value, result: Result) -> Value {
    let id = id(command);
    match result {
        Ok(result) => json!({"type":"success","id":id,"result":result}),
        Err(Fault(code, message)) => json!({"type":"error","id":id,"error":code,"message":message}),
    }
}

async fn dispatch(
    handle: &Handle,
    subscriptions: &mut events::Subscriptions,
    command: &Value,
) -> Result {
    let method = text(&command["method"])?;
    let p = &command["params"];
    if id(command).is_none() || !p.is_object() {
        return Err(invalid());
    }
    let session = handle
        .upgrade()
        .ok_or_else(|| Fault::new("invalid session id"))?;
    let mut guard = session.lock().await;
    let s = guard
        .as_mut()
        .ok_or_else(|| Fault::new("invalid session id"))?;
    match method {
        "session.status" => Ok(json!({"ready":false,"message":"Session active"})),
        "session.subscribe" => subscriptions.subscribe(p, &s.page.handles()),
        "session.unsubscribe" => subscriptions.unsubscribe(p),
        "browsingContext.getTree" => context::tree(&mut s.page, p).await,
        "browsingContext.create" => context::create(s, p).await,
        "browsingContext.close" => {
            s.page.close_target(text(&p["context"])?).await?;
            Ok(json!({}))
        }
        "script.evaluate" | "script.callFunction" => {
            let page = s.page.target(text(&p["target"]["context"])?).await?;
            drop(guard);
            drop(session);
            let operation = if method == "script.evaluate" {
                script::Operation::Evaluate
            } else {
                script::Operation::CallFunction
            };
            script::execute(&page, operation, p).await
        }
        "browsingContext.navigate"
        | "browsingContext.captureScreenshot"
        | "browsingContext.locateNodes" => {
            let page = s.page.target(text(&p["context"])?).await?;
            drop(guard);
            drop(session);
            let operation = match method {
                "browsingContext.navigate" => context::Operation::Navigate,
                "browsingContext.captureScreenshot" => context::Operation::CaptureScreenshot,
                _ => context::Operation::LocateNodes,
            };
            context::command(page, operation, p).await
        }
        _ => Err(Fault::new("unknown command")),
    }
}

#[cfg(test)]
mod tests {
    use crate::bidi::{dispatch, reply};
    use crate::{browser, Session, DOM};
    use serde_json::json;
    use std::sync::Arc;
    use tokio::sync::Mutex;

    #[tokio::test]
    #[ignore = "requires Chromium"]
    // @provenance verification: examples
    // @provenance rule: rule_mw_webdriver_windows
    async fn isolated_targets_and_remote_values() {
        let pool = browser::Pool::with_script(1, None, DOM).await.unwrap();
        let page = pool.take().await.unwrap();
        let other = pool.take().await.unwrap();
        let target = page.handle.clone();
        let session = Arc::new(Mutex::new(Some(Session::new(page))));
        let handle = Arc::downgrade(&session);
        let mut subscriptions = Default::default();
        let mut command = json!({"id":1,"method":"script.evaluate","params":{"target":{"context":other.handle},"expression":"({answer:42})","awaitPromise":true}});
        assert_eq!(
            dispatch(&handle, &mut subscriptions, &command)
                .await
                .unwrap_err()
                .0,
            "no such window"
        );
        command["params"]["target"]["context"] = json!(target);
        let result = dispatch(&handle, &mut subscriptions, &command)
            .await
            .unwrap();
        assert_eq!(
            result["result"],
            json!({"type":"object","value":[["answer",{"type":"number","value":42}]]})
        );
    }

    #[tokio::test]
    async fn malformed_commands_never_dispatch() {
        for (id, params, expected) in [
            (json!(-1), json!({}), json!(null)),
            (json!(1), json!([]), json!(1)),
        ] {
            let command = json!({"id":id,"method":"session.status","params":params});
            let response = reply(
                &command,
                dispatch(&Default::default(), &mut Default::default(), &command).await,
            );
            assert_eq!(response["type"], "error");
            assert_eq!(response["error"], "invalid argument");
            assert_eq!(response["id"], expected);
        }
    }
}

mod browser;
mod input;
mod proxy;
mod session;
mod state;
use axum::{
    body::Bytes,
    extract::State,
    http::{Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::{json, Value};
use session::Session;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Debug)]
struct Fault(String, String);
type Result<T = Value> = std::result::Result<T, Fault>;
impl Fault {
    fn new(code: &str) -> Self {
        Self(code.into(), code.into())
    }
    fn detail(code: &str, msg: impl ToString) -> Self {
        Self(code.into(), msg.to_string())
    }
    fn internal(e: impl ToString) -> Self {
        Self::detail("unknown error", e)
    }
}
impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        let status = match self.0.as_str() {
            "invalid session id" | "unknown command" | "stale element reference" => {
                StatusCode::NOT_FOUND
            }
            s if s.starts_with("no such ") => StatusCode::NOT_FOUND,
            "invalid argument"
            | "invalid selector"
            | "element not interactable"
            | "invalid element state"
            | "element click intercepted" => StatusCode::BAD_REQUEST,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        let mut value = json!({"error":self.0,"message":self.1,"stacktrace":""});
        if self.0 == "unexpected alert open" {
            value["data"] = json!({"text":self.1});
        }
        (status, wire(value)).into_response()
    }
}
fn wire(value: Value) -> Response {
    let headers = [
        ("cache-control", "no-cache"),
        ("content-type", "application/json; charset=utf-8"),
    ];
    (headers, Json(json!({"value":value}))).into_response()
}
fn invalid() -> Fault {
    Fault::new("invalid argument")
}
fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(invalid)
}
#[derive(Default)]
struct Sessions(Mutex<HashMap<String, Arc<Mutex<Option<Session>>>>>);
struct Server {
    pool: browser::Pool,
    sessions: Sessions,
}
async fn route(
    State(server): State<Arc<Server>>,
    method: Method,
    uri: Uri,
    body: Bytes,
) -> Result<Response> {
    let b: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|_| invalid())?
    };
    if !b.is_object() {
        return Err(invalid());
    }
    let parts: Vec<_> = uri.path().trim_matches('/').split('/').collect();
    let value = match (
        method.as_str(),
        parts.strip_prefix(&["wd", "hub"]).unwrap_or(&parts),
    ) {
        ("GET", ["status"]) => json!({"ready":true,"message":"Millwright"}),
        ("POST", ["session"]) => {
            let mut caps = b["capabilities"]["alwaysMatch"].clone();
            if let Some(first) = b["capabilities"]["firstMatch"][0].as_object() {
                for (key, v) in first {
                    if !caps[key].is_null() {
                        return Err(invalid());
                    }
                    caps[key] = v.clone();
                }
            }
            if caps["browserName"].as_str().is_some_and(|s| s != "chrome") {
                return Err(Fault::new("session not created"));
            }
            let id = Uuid::new_v4().to_string();
            let mut s = Session::new(
                server
                    .pool
                    .take()
                    .await
                    .map_err(|e| Fault::detail("session not created", e.1))?,
            );
            if !caps["timeouts"].is_null() {
                s.set_timeouts(&caps["timeouts"])?;
            }
            s.prompt = state::behavior(&caps["unhandledPromptBehavior"])?;
            let result = json!({"sessionId":id,"capabilities":{"browserName":"chrome","browserVersion":server.pool.version,"platformName":std::env::consts::OS,"setWindowRect":true,"timeouts":s.timeouts,"pageLoadStrategy":"normal","unhandledPromptBehavior":s.prompt}});
            let disconnected = s.page.on_disconnect();
            let (done, closed) = tokio::sync::oneshot::channel();
            s.page.session_end = Some(done);
            let weak = Arc::downgrade(&server);
            let session_id = id.clone();
            server
                .sessions
                .0
                .lock()
                .await
                .insert(id, Arc::new(Mutex::new(Some(s))));
            tokio::spawn(async move {
                tokio::select! {
                    _=closed=>(),
                    _=disconnected=>{
                        if let Some(server)=weak.upgrade(){
                            server.sessions.0.lock().await.remove(&session_id);
                        }
                    }
                }
            });
            result
        }
        (verb, ["session", id, path @ ..]) => {
            let missing = || Fault::new("invalid session id");
            let handle = server
                .sessions
                .0
                .lock()
                .await
                .get(*id)
                .cloned()
                .ok_or_else(missing)?;
            let mut guard = handle.lock().await;
            if guard.as_ref().is_some_and(|s| s.page.disconnected()) {
                server.sessions.0.lock().await.remove(*id);
                guard.take();
                return Err(missing());
            }
            let result = if verb == "DELETE" && path.is_empty() {
                Value::Null
            } else {
                guard
                    .as_mut()
                    .ok_or_else(missing)?
                    .command(verb, path, b)
                    .await?
            };
            if verb == "DELETE" && (path.is_empty() || (path == ["window"] && result == json!([])))
            {
                server.sessions.0.lock().await.remove(*id);
                guard.take().ok_or_else(missing)?.page.close().await?;
            }
            result
        }
        _ => return Err(Fault::new("unknown command")),
    };
    Ok(wire(value))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let port = std::env::var("PORT").unwrap_or("4444".into());
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}"))
        .await
        .map_err(Fault::internal)?;
    let pool = browser::Pool::start().await?;
    let app = Router::new().fallback(route).with_state(Arc::new(Server {
        pool,
        sessions: Sessions::default(),
    }));
    println!("http://{}", listener.local_addr().map_err(Fault::internal)?);
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(Fault::internal)?;
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {_=term.recv()=>(),_=tokio::signal::ctrl_c()=>()}
        })
        .await
        .map_err(Fault::internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "requires CHROME_BIN pointing to Chromium Headless Shell"]
    async fn transparent_checkbox_is_pointer_interactable() -> Result<()> {
        let pool = browser::Pool::start().await?;
        let mut session = Session::new(pool.take().await?);
        session
            .command(
                "POST",
                &["url"],
                json!({"url":"data:text/html,<input type=checkbox style='opacity:0'>"}),
            )
            .await?;
        let element = session
            .command(
                "POST",
                &["element"],
                json!({"using":"css selector","value":"input"}),
            )
            .await?;
        let id = text(&element["element-6066-11e4-a52e-4f735466cecf"])?;
        session
            .command("POST", &["element", id, "click"], json!({}))
            .await?;
        assert_eq!(
            session
                .command("GET", &["element", id, "selected"], json!({}))
                .await?,
            json!(true)
        );
        session.page.close().await?;
        Ok(())
    }

    #[test]
    fn wire_errors() {
        for (name, status) in [
            ("stale element reference", 404),
            ("no such frame", 404),
            ("element not interactable", 400),
            ("javascript error", 500),
        ] {
            let response = Fault::new(name).into_response();
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()["cache-control"], "no-cache");
            assert_eq!(
                response.headers()["content-type"],
                "application/json; charset=utf-8"
            );
        }
    }
}

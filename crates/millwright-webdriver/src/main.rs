mod actions;
use millwright_engine::{browser, invalid, text, Fault, Result};
mod state;
const DOM: &str = include_str!("dom.js");
mod capabilities;
mod chrome_options;
#[cfg(test)]
mod classic_tests;
mod input;
mod print;

mod references;
mod session;

mod webauthn;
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
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

trait FaultResponse {
    fn into_response(self) -> Response;
}
impl FaultResponse for Fault {
    fn into_response(self) -> Response {
        let status = match self.0.as_str() {
            "invalid session id"
            | "unknown command"
            | "stale element reference"
            | "detached shadow root" => StatusCode::NOT_FOUND,
            s if s.starts_with("no such ") => StatusCode::NOT_FOUND,
            "invalid argument"
            | "invalid cookie domain"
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
#[derive(Default)]
struct Sessions(AsyncMutex<HashMap<String, Arc<AsyncMutex<Option<Session>>>>>);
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
    let b: Value = if body.is_empty() && method != Method::POST {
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
            let caps = capabilities::select(&b["capabilities"], &server.pool.version)?;
            let options = chrome_options::ChromeOptions::parse(&caps)?;
            let id = Uuid::new_v4().to_string();
            let mut s = Session::new(
                server
                    .pool
                    .take()
                    .await
                    .map_err(|e| Fault::detail("session not created", e.1))?,
            );
            options.apply(&s.page).await?;
            s.options = options;
            s.strict_files = caps["strictFileInteractability"] == true;
            if !caps["timeouts"].is_null() {
                s.set_timeouts(&caps["timeouts"])?;
            }
            s.prompt = state::behavior(&caps["unhandledPromptBehavior"])?;
            let result = json!({"sessionId":id,"capabilities":{"se:cdp":s.page.page_endpoint(),"browserName":"chrome","browserVersion":server.pool.version,"platformName":std::env::consts::OS,"setWindowRect":true,"timeouts":s.timeouts,"pageLoadStrategy":caps["pageLoadStrategy"].as_str().unwrap_or("normal"),"unhandledPromptBehavior":s.prompt,"strictFileInteractability":caps["strictFileInteractability"].as_bool().unwrap_or(false),"acceptInsecureCerts":caps["acceptInsecureCerts"].as_bool().unwrap_or(false),"proxy":caps.get("proxy").cloned().unwrap_or(json!({}))}});
            let disconnected = s.page.on_disconnect();
            let (done, closed) = tokio::sync::oneshot::channel();
            s.session_end = Some(done);
            let weak = Arc::downgrade(&server);
            let session_id = id.clone();
            server
                .sessions
                .0
                .lock()
                .await
                .insert(id, Arc::new(AsyncMutex::new(Some(s))));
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
            if let ["webauthn", "authenticator", authenticator, ..] = path {
                Uuid::parse_str(authenticator).map_err(|_| invalid())?;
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

fn application(pool: browser::Pool) -> Router {
    Router::new()
        .fallback(|state, method, uri, body| async move {
            route(state, method, uri, body)
                .await
                .unwrap_or_else(FaultResponse::into_response)
        })
        .with_state(Arc::new(Server {
            pool,
            sessions: Sessions::default(),
        }))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(axum::middleware::from_fn(guard))
}
fn authorize(method: &Method, h: &axum::http::HeaderMap) -> std::result::Result<(), StatusCode> {
    let host = h
        .get("host")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
    if h.contains_key("origin")
        || h.get_all("host").iter().count() != 1
        || !host.is_some_and(|a| {
            !a.as_str().contains('@')
                && (a.host().eq_ignore_ascii_case("localhost") || a.host() == "127.0.0.1")
        })
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if method == Method::POST
        && (h.get_all("content-type").iter().count() != 1
            || !h
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| {
                    s.split(';')
                        .next()
                        .unwrap_or_default()
                        .trim()
                        .eq_ignore_ascii_case("application/json")
                }))
    {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    Ok(())
}
async fn guard(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> std::result::Result<Response, StatusCode> {
    authorize(req.method(), req.headers())?;
    Ok(next.run(req).await)
}
#[tokio::main]
async fn main() -> Result<()> {
    let port = std::env::var("PORT").unwrap_or("4444".into());
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}"))
        .await
        .map_err(Fault::internal)?;
    let (count, proxy) = millwright_engine::cli::configure(std::env::args().skip(1)).await?;
    let pool = browser::Pool::with_script(count, proxy, DOM).await?;
    let app = application(pool);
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
    use crate::{browser, json, text, Fault, FaultResponse, Result, Session, DOM};
    #[tokio::test]
    #[ignore = "requires CHROME_BIN pointing to Chromium Headless Shell"]
    async fn transparent_checkbox_is_pointer_interactable() -> Result<()> {
        let pool = browser::Pool::with_script(1, None, DOM).await?;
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

#[cfg(test)]
mod simulation;

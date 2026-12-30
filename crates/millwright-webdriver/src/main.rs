mod actions;
mod bidi;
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
        use millwright_engine::ErrorCode as E;
        let status = match self.0 {
            E::InvalidSessionId
            | E::UnknownCommand
            | E::StaleElementReference
            | E::DetachedShadowRoot
            | E::NoSuchAlert
            | E::NoSuchCookie
            | E::NoSuchElement
            | E::NoSuchNode
            | E::NoSuchFrame
            | E::NoSuchShadowRoot
            | E::NoSuchWindow => StatusCode::NOT_FOUND,
            E::InvalidArgument
            | E::InvalidCookieDomain
            | E::InvalidSelector
            | E::ElementNotInteractable
            | E::InvalidElementState
            | E::ElementClickIntercepted => StatusCode::BAD_REQUEST,
            E::UnknownError
            | E::JavascriptError
            | E::MoveTargetOutOfBounds
            | E::ScriptTimeout
            | E::SessionNotCreated
            | E::Timeout
            | E::UnableToSetCookie
            | E::UnexpectedAlertOpen
            | E::UnsupportedOperation => StatusCode::INTERNAL_SERVER_ERROR,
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
#[derive(Default, Clone)]
struct Config {
    root: Option<std::path::PathBuf>,
    hosts: Vec<String>,
    port: u16,
}
struct Server {
    config: Config,
    pool: browser::Pool,
    sessions: Sessions,
}
impl Server {
    async fn register(self: &Arc<Self>, id: String, mut s: Session) {
        let disconnected = s.page.on_disconnect();
        let (done, closed) = tokio::sync::oneshot::channel();
        s.session_end = Some(done);
        let weak = Arc::downgrade(self);
        let session_id = id.clone();
        self.sessions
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
    }
}
async fn route(
    State(server): State<Arc<Server>>,
    method: Method,
    uri: Uri,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Result<Response> {
    let parts: Vec<_> = uri.path().trim_matches('/').split('/').collect();
    let path = parts.strip_prefix(&["wd", "hub"]).unwrap_or(&parts);
    let optional_body = matches!(
        path,
        ["session", _, "back" | "forward" | "refresh"]
            | ["session", _, "frame", "parent"]
            | ["session", _, "alert", "accept" | "dismiss"]
            | [
                "session",
                _,
                "window",
                "maximize" | "minimize" | "fullscreen"
            ]
            | ["session", _, "element", _, "click" | "clear"]
    );
    let b: Value = if body.is_empty() && (method != Method::POST || optional_body) {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|_| invalid())?
    };
    if !b.is_object() {
        return Err(invalid());
    }
    let value = match (method.as_str(), path) {
        ("GET", ["status"]) => json!({"ready":true,"message":"Millwright"}),
        ("POST", ["session"]) => {
            let root = server.config.root.clone();
            let version = server.pool.version.clone();
            let packed = server.pool.packed();
            let (caps, options, context) = tokio::task::spawn_blocking(move || {
                capabilities::select_for(&b["capabilities"], &version, root.as_deref(), packed)
            })
            .await
            .map_err(Fault::internal)??;
            let id = Uuid::new_v4().to_string();
            let mut s = Session::new(
                server
                    .pool
                    .take_with(context)
                    .await
                    .map_err(|e| Fault::detail("session not created", e.1))?,
            );
            s.page.strategy = match caps["pageLoadStrategy"].as_str() {
                Some("none") => browser::LoadStrategy::None,
                Some("eager") => browser::LoadStrategy::Eager,
                _ => browser::LoadStrategy::Normal,
            };
            options.context(&s.page).await?;
            options.apply(&s.page).await?;
            s.options = options;
            s.strict_files = caps["strictFileInteractability"] == true;
            if !caps["timeouts"].is_null() {
                s.set_timeouts(&caps["timeouts"])?;
            }
            s.prompt = state::behavior(&caps["unhandledPromptBehavior"])?;
            let mut result = json!({"sessionId":id,"capabilities":{"browserName":"chrome","browserVersion":server.pool.version,"platformName":std::env::consts::OS,"setWindowRect":true,"timeouts":s.timeouts,"pageLoadStrategy":caps["pageLoadStrategy"].as_str().unwrap_or("normal"),"unhandledPromptBehavior":s.prompt,"strictFileInteractability":caps["strictFileInteractability"].as_bool().unwrap_or(false),"acceptInsecureCerts":caps["acceptInsecureCerts"].as_bool().unwrap_or(false),"proxy":caps.get("proxy").cloned().unwrap_or(json!({}))}});
            if caps["webSocketUrl"] == true {
                let authority = headers
                    .get("host")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(invalid)?;
                let host = authority
                    .parse::<axum::http::uri::Authority>()
                    .map_err(|_| invalid())?;
                let port = host.port_u16().unwrap_or(server.config.port);
                result["capabilities"]["webSocketUrl"] =
                    json!(format!("ws://{}:{port}/session/{id}", host.host()));
                s.bidi = Some(bidi::Endpoint::new());
            }
            if !packed {
                result["capabilities"]["se:cdp"] = json!(format!(
                    "ws://127.0.0.1:{}/session/{id}/cdp/{}",
                    server.config.port,
                    s.ticket.encoded()
                ));
            }
            server.register(id, s).await;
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
                let mut session = guard.take().ok_or_else(missing)?;
                session.bidi.take();
                session.page.close().await?;
            }
            result
        }
        _ => return Err(Fault::new("unknown command")),
    };
    Ok(wire(value))
}

async fn gateway(
    State(server): State<Arc<Server>>,
    axum::extract::Path((id, token)): axum::extract::Path<(String, String)>,
    req: axum::extract::Request,
) -> std::result::Result<Response, StatusCode> {
    let session = server
        .sessions
        .0
        .lock()
        .await
        .get(&id)
        .cloned()
        .ok_or(StatusCode::FORBIDDEN)?;
    let guard = session.lock().await;
    let s = guard.as_ref().ok_or(StatusCode::FORBIDDEN)?;
    s.ticket.upgrade(&token, &s.page, req)
}
fn application(pool: browser::Pool, config: Config) -> Router {
    routes(Arc::new(Server {
        pool,
        config,
        sessions: Sessions::default(),
    }))
}
fn routes(server: Arc<Server>) -> Router {
    let config = server.config.clone();
    let classic = |state, method, uri, headers, body| async move {
        route(state, method, uri, headers, body)
            .await
            .unwrap_or_else(FaultResponse::into_response)
    };
    Router::new()
        .route("/session/{id}/cdp/{token}", axum::routing::get(gateway))
        .route(
            "/session/{id}",
            axum::routing::get(bidi::upgrade).fallback(classic),
        )
        .fallback(classic)
        .with_state(server)
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(config, guard))
}
fn authorize(
    method: &Method,
    h: &axum::http::HeaderMap,
    hosts: &[String],
) -> std::result::Result<(), StatusCode> {
    let host = h
        .get("host")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
    if h.contains_key("origin")
        || h.get_all("host").iter().count() != 1
        || !host.is_some_and(|a| {
            !a.as_str().contains('@')
                && (a.host().eq_ignore_ascii_case("localhost")
                    || matches!(a.host(), "127.0.0.1" | "[::1]")
                    || hosts.iter().any(|h| a.host().eq_ignore_ascii_case(h)))
        })
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if method == Method::POST
        && h.contains_key("content-type")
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
    State(config): State<Config>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> std::result::Result<Response, StatusCode> {
    authorize(req.method(), req.headers(), &config.hosts)?;
    Ok(next.run(req).await)
}
#[tokio::main]
async fn main() -> Result<()> {
    let mut port = std::env::var("PORT").unwrap_or("4444".into());
    let mut config = Config::default();
    let mut args = Vec::new();
    for arg in std::env::args().skip(1) {
        if matches!(arg.as_str(), "--help" | "-h") {
            println!("millwright-webdriver [--port=4444] [--host=127.0.0.1] [--allowed-hosts=HOST,...] [--download-root=DIR] [--roots=N] [--pack-renderers] [--renderer-limit=N] [--asset-cache] [--sut-origin=URL]");
            return Ok(());
        } else if let Some(value) = arg.strip_prefix("--port=") {
            port = value.to_owned();
        } else if let Some(host) = arg.strip_prefix("--host=") {
            if !matches!(host, "localhost" | "127.0.0.1") {
                return Err(invalid());
            }
        } else if let Some(root) = arg.strip_prefix("--download-root=") {
            let path = tokio::fs::canonicalize(root)
                .await
                .map_err(Fault::internal)?;
            if !path.is_dir() {
                return Err(invalid());
            }
            config.root = Some(path);
        } else if let Some(hosts) = arg.strip_prefix("--allowed-hosts=") {
            for host in hosts.split(',').map(str::trim) {
                let authority = host
                    .parse::<axum::http::uri::Authority>()
                    .map_err(|_| invalid())?;
                if authority.host() != host || host.is_empty() {
                    return Err(invalid());
                }
                config.hosts.push(host.to_owned());
            }
        } else {
            args.push(arg);
        }
    }
    let port = port.parse::<u16>().map_err(|_| invalid())?;
    let (count, proxy) = millwright_engine::cli::configure(args).await?;
    let socket = tokio::net::TcpSocket::new_v4().map_err(Fault::internal)?;
    socket.set_reuseaddr(true).map_err(Fault::internal)?;
    socket
        .bind(([127, 0, 0, 1], port).into())
        .map_err(Fault::internal)?;
    config.port = socket.local_addr().map_err(Fault::internal)?.port();
    let pool = browser::Pool::with_script(count, proxy, DOM).await?;
    let app = application(pool, config);
    let listener = socket.listen(1024).map_err(Fault::internal)?;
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

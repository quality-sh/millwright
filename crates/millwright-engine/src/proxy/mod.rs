mod cache;
mod tunnel;
use crate::{invalid, Fault, Result};
use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Request},
};
use axum::{
    body::Bytes,
    extract::State,
    http::{Method, StatusCode},
    response::Response,
    Router,
};
use base64::Engine;
use cache::{Cache, CacheKey, Stats, ENTRY_LIMIT};
use http_cache_semantics::{BeforeRequest, CachePolicy};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use reqwest::Url;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::Ordering::Relaxed;
use std::{collections::HashMap, sync::Arc, time::Duration};
use std::{collections::HashSet, sync::Mutex as SyncMutex, time::SystemTime};
use tokio_rustls::{rustls, TlsAcceptor};
use uuid::Uuid;

#[derive(Clone)]
pub struct Proxy {
    state: Arc<Shared>,
    pub limit: Option<usize>,
    pub pin: Option<String>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CacheMode {
    Shared,
    Bypass,
}
struct Shared {
    #[cfg(any(test, feature = "simulation"))]
    requests: std::sync::atomic::AtomicUsize,
    origin: Url,
    port: u16,
    hosts: SyncMutex<HashSet<String>>,
    client: reqwest::Client,
    upstream: Box<dyn Upstream>,
    cache: CacheMode,
    entries: SyncMutex<Cache>,
    stats: Stats,
    tls: Option<TlsAcceptor>,
    manifest: HashMap<String, String>,
}
struct Entry {
    policy: CachePolicy,
    body: Bytes,
    script: bool,
}
pub struct Site {
    pub packed: bool,
    state: Arc<Shared>,
    local: String,
}
impl Drop for Site {
    fn drop(&mut self) {
        self.state.hosts.lock().unwrap().remove(&self.local);
    }
}
impl Site {
    pub fn local_origin(&self) -> &str {
        &self.local
    }
    pub fn network_rules(&self) -> Value {
        let assets = format!(
            "{}://assets.localhost:{}/*",
            self.state.origin.scheme(),
            self.state.port
        );
        json!({"urlPatterns":[
            {"urlPattern":format!("{}/*",self.local),"block":false},
            {"urlPattern":assets,"block":false},
            {"urlPattern":"*://*","block":true},{"urlPattern":"*://*:*/*","block":true}
        ]})
    }
    pub fn host(&self) -> &str {
        self.state.origin.host_str().unwrap()
    }
    pub fn wrap(&self, url: &str) -> Result<String> {
        translate(
            url,
            &self.state.origin.origin().ascii_serialization(),
            &self.local,
        )
        .ok_or_else(invalid)
    }
    pub fn unwrap_url(&self, url: &str) -> Result<String> {
        translate(
            url,
            &self.local,
            &self.state.origin.origin().ascii_serialization(),
        )
        .ok_or_else(invalid)
    }
}
fn translate(value: &str, from: &str, to: &str) -> Option<String> {
    if value == "about:blank" {
        return Some(value.to_owned());
    }
    let url = Url::parse(value).ok()?;
    (url.origin().ascii_serialization() == from)
        .then(|| format!("{to}{}", &url[url::Position::BeforePath..]))
}

impl Proxy {
    // @provenance rule: rule_mw_webdriver_hosts
    pub fn site(&self) -> Site {
        let state = self.state.clone();
        let local = format!(
            "{}://{}.localhost:{}",
            state.origin.scheme(),
            Uuid::new_v4(),
            state.port
        );
        state.hosts.lock().unwrap().insert(local.clone());
        Site {
            packed: self.limit.is_some(),
            local,
            state,
        }
    }
    pub async fn start(origin: Url, limit: Option<usize>, cache: CacheMode) -> Result<Self> {
        Self::with_manifest(origin, limit, cache, load_manifest()?, Box::new(Network)).await
    }
    #[cfg(any(test, feature = "simulation"))]
    pub(crate) async fn simulated(
        origin: Url,
        limit: Option<usize>,
        cache: CacheMode,
    ) -> Result<Self> {
        Self::with_manifest(
            origin,
            limit,
            cache,
            HashMap::new(),
            Box::new(fixture::Fixture),
        )
        .await
    }
    async fn with_manifest(
        origin: Url,
        limit: Option<usize>,
        cache: CacheMode,
        manifest: HashMap<String, String>,
        upstream: Box<dyn Upstream>,
    ) -> Result<Self> {
        if !matches!(origin.scheme(), "http" | "https")
            || origin.as_str() != format!("{}/", origin.origin().ascii_serialization())
        {
            return Err(invalid());
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(Fault::internal)?;
        let port = listener.local_addr().map_err(Fault::internal)?.port();
        let (tls, pin) = if origin.scheme() == "https" {
            let rcgen::CertifiedKey { cert, key_pair } = rcgen::generate_simple_self_signed(vec![
                "*.localhost".into(),
                origin
                    .host_str()
                    .ok_or_else(invalid)?
                    .trim_matches(['[', ']'])
                    .into(),
            ])
            .map_err(Fault::internal)?;
            let pin = base64::engine::general_purpose::STANDARD
                .encode(Sha256::digest(key_pair.public_key_der()));
            let key = rustls::pki_types::PrivatePkcs8KeyDer::from(key_pair.serialize_der());
            #[allow(
                deprecated,
                reason = "Use the same ring provider as reqwest for the loopback TLS listener"
            )]
            let provider = rustls::crypto::ring::default_provider();
            let config = rustls::ServerConfig::builder_with_provider(Arc::new(provider))
                .with_safe_default_protocol_versions()
                .map_err(Fault::internal)?
                .with_no_client_auth()
                .with_single_cert(vec![cert.der().clone()], key.into())
                .map_err(Fault::internal)?;
            (Some(TlsAcceptor::from(Arc::new(config))), Some(pin))
        } else {
            (None, None)
        };
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120));
        let client = if origin.scheme() == "http" {
            client.pool_idle_timeout(Duration::from_secs(4))
        } else {
            client
        };
        let client = client.build().map_err(Fault::internal)?;
        let state = Arc::new(Shared {
            origin,
            port,
            hosts: SyncMutex::default(),
            client,
            cache,
            entries: SyncMutex::default(),
            stats: Stats::default(),
            tls: tls.clone(),
            manifest,
            upstream,
            #[cfg(any(test, feature = "simulation"))]
            requests: 0.into(),
        });
        let app = Router::new().fallback(forward).with_state(state.clone());
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let _ = stream.set_nodelay(true);
                let service = TowerToHyperService::new(app.clone());
                let tls = tls.clone();
                tokio::spawn(async move {
                    let http = hyper::server::conn::http1::Builder::new();
                    if let Some(acceptor) = tls {
                        if let Ok(stream) = acceptor.accept(stream).await {
                            let _ = http.serve_connection(TokioIo::new(stream), service).await;
                        }
                    } else {
                        let _ = http.serve_connection(TokioIo::new(stream), service).await;
                    }
                });
            }
        });
        Ok(Self { state, limit, pin })
    }
}

fn load_manifest() -> Result<HashMap<String, String>> {
    let Some(path) = std::env::var_os("MW_ASSET_MANIFEST") else {
        return Ok(HashMap::new());
    };
    let text = std::fs::read_to_string(path).map_err(Fault::internal)?;
    text.lines()
        .map(|line| {
            let (hash, path) = line.split_once(' ').ok_or_else(invalid)?;
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            Ok((
                format!("/{}", path.trim().trim_start_matches('/')),
                hash.to_ascii_lowercase(),
            ))
        })
        .collect()
}
fn candidate(method: &Method, h: &HeaderMap, path: &str) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        && matches!(
            path.rsplit('.').next(),
            Some("js" | "mjs" | "css" | "woff2" | "png" | "svg" | "jpg" | "webp")
        )
        && ![
            "authorization",
            "origin",
            "cookie",
            "cache-control",
            "pragma",
            "range",
            "proxy-authorization",
            "transfer-encoding",
            "content-length",
        ]
        .iter()
        .any(|k| h.contains_key(*k))
        && !h.keys().any(|k| k.as_str().starts_with("if-"))
}
// @provenance rule: rule_mw_webdriver_cache
fn safe_response(status: StatusCode, h: &HeaderMap) -> bool {
    if status != StatusCode::OK
        || [
            "set-cookie",
            "authorization",
            "content-range",
            "www-authenticate",
            "access-control-allow-origin",
        ]
        .iter()
        .any(|k| h.contains_key(*k))
    {
        return false;
    }
    if h.get_all("vary")
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"accept-encoding"))
    {
        return false;
    }
    let mut public = false;
    for value in h.get_all("cache-control") {
        let Ok(value) = value.to_str() else {
            return false;
        };
        let mut quoted = false;
        let mut escaped = false;
        for directive in value.split(|c| {
            if escaped {
                escaped = false;
                return false;
            }
            match c {
                '\\' if quoted => escaped = true,
                '"' => quoted = !quoted,
                ',' if !quoted => return true,
                _ => {}
            }
            false
        }) {
            match directive
                .split('=')
                .next()
                .unwrap()
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "private" | "no-store" | "no-cache" => return false,
                "public" if directive.trim().eq_ignore_ascii_case("public") => public = true,
                _ => (),
            }
        }
        if quoted || escaped {
            return false;
        }
    }
    public
}
fn strip(h: &mut HeaderMap) {
    let names: Vec<_> = h
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_owned())
        .collect();
    for name in names {
        h.remove(name);
    }
    for name in [
        "connection",
        "proxy-connection",
        "proxy-authorization",
        "proxy-authenticate",
        "keep-alive",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "host",
    ] {
        h.remove(name);
    }
}
fn rewrite(h: &mut HeaderMap, names: &[&str], from: &str, to: &str) {
    for name in names {
        if let Some(value) = h.get_mut(*name) {
            if let Ok(s) = value.to_str() {
                if s == from {
                    *value = HeaderValue::from_str(to).unwrap();
                } else if let Some(v) = translate(s, from, to) {
                    *value = HeaderValue::from_str(&v).unwrap();
                }
            }
        }
    }
}
fn downstream(mut response: Response, real: &str, local: &str) -> Response {
    if real == local {
        return response;
    }
    let h = response.headers_mut();
    rewrite(
        h,
        &[
            "location",
            "access-control-allow-origin",
            "content-location",
        ],
        real,
        local,
    );
    let cookies: Vec<_> = h.get_all("set-cookie").iter().cloned().collect();
    h.remove("set-cookie");
    for cookie in cookies {
        let Ok(s) = cookie.to_str() else { continue };
        let mut parts = s.split(';');
        let mut value = parts.next().unwrap().to_owned();
        for part in parts {
            if !part
                .split('=')
                .next()
                .unwrap()
                .trim()
                .eq_ignore_ascii_case("domain")
            {
                value.push(';');
                value.push_str(part);
            }
        }
        if let Ok(v) = HeaderValue::from_str(&value) {
            h.append("set-cookie", v);
        }
    }
    response
}

type FetchResult = std::result::Result<reqwest::Response, StatusCode>;
trait Upstream: Send + Sync {
    fn fetch(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> futures_util::future::BoxFuture<'_, FetchResult>;
}
struct Network;
impl Upstream for Network {
    fn fetch(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> futures_util::future::BoxFuture<'_, FetchResult> {
        Box::pin(async move { builder.send().await.map_err(|_| StatusCode::BAD_GATEWAY) })
    }
}
#[cfg(any(test, feature = "simulation"))]
mod fixture;
async fn fetch(s: &Shared, builder: reqwest::RequestBuilder) -> FetchResult {
    #[cfg(any(test, feature = "simulation"))]
    s.requests.fetch_add(1, Relaxed);
    let start = std::time::Instant::now();
    let response = s.upstream.fetch(builder).await;
    s.stats.observe(
        start.elapsed().as_millis() as u64,
        response.as_ref().ok().map(|r| r.status().as_u16()),
    );
    response
}

enum Payload {
    Buffered(Bytes),
    Streaming(Body),
}
async fn capped(
    mut upstream: reqwest::Response,
    limit: usize,
) -> std::result::Result<Payload, StatusCode> {
    use futures_util::{stream, StreamExt};
    let mut data = bytes::BytesMut::new();
    while let Some(chunk) = upstream
        .chunk()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?
    {
        if data.len() + chunk.len() > limit {
            let prefix = stream::iter([Ok(data.freeze()), Ok(chunk)]);
            return Ok(Payload::Streaming(Body::from_stream(
                prefix.chain(upstream.bytes_stream()),
            )));
        }
        data.extend_from_slice(&chunk);
    }
    Ok(Payload::Buffered(data.freeze()))
}
async fn private_response(
    s: &Shared,
    url: &str,
    mut headers: HeaderMap,
    real: &str,
    local: &str,
) -> std::result::Result<Response, StatusCode> {
    s.stats.bypass.fetch_add(1, Relaxed);
    strip(&mut headers);
    rewrite(&mut headers, &["origin", "referer"], local, real);
    let upstream = fetch(s, s.client.get(url).headers(headers)).await?;
    let status = upstream.status();
    let mut headers = upstream.headers().clone();
    strip(&mut headers);
    let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    Ok(downstream(response, real, local))
}
fn registered(s: &Shared, local: &str) -> bool {
    let hosts = s.hosts.lock().unwrap();
    if hosts.contains(local) {
        return true;
    }
    let Some(label) = local
        .strip_prefix(&format!("{}://", s.origin.scheme()))
        .and_then(|v| v.strip_suffix(&format!(".localhost:{}", s.port)))
    else {
        return false;
    };
    let Some((uuid, seed)) = label.rsplit_once('-') else {
        return false;
    };
    let Ok(seed) = u128::from_str_radix(seed, 36) else {
        return false;
    };
    Uuid::parse_str(uuid).is_ok()
        && hosts.contains(&format!(
            "{}://{}.localhost:{}",
            s.origin.scheme(),
            Uuid::from_u128(seed),
            s.port
        ))
}
async fn forward(
    State(s): State<Arc<Shared>>,
    req: Request<Body>,
) -> std::result::Result<Response, StatusCode> {
    let (parts, body) = req.into_parts();
    let mut h = parts.headers;
    let host = h
        .get("host")
        .and_then(|v| v.to_str().ok())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let local = tunnel::origin(s.origin.scheme(), host)?;
    let shared = format!("{}://assets.localhost:{}", s.origin.scheme(), s.port);
    let asset = local == shared;
    if local != s.origin.origin().ascii_serialization() && !asset && !registered(&s, &local) {
        return Err(StatusCode::FORBIDDEN);
    }
    let real = s.origin.origin().ascii_serialization();
    let path = parts
        .uri
        .path_and_query()
        .ok_or(StatusCode::BAD_REQUEST)?
        .as_str();
    let url = format!("{real}{path}");
    let method = parts.method;
    let script = h.get("sec-fetch-dest").is_some_and(|v| v == "script")
        && h.get("sec-fetch-mode").is_some_and(|v| v == "no-cors");
    let probe = s.cache == CacheMode::Shared
        && !asset
        && script
        && method == Method::GET
        && h.contains_key("cookie")
        && s.manifest.contains_key(parts.uri.path());
    let original = if probe {
        let mut anonymous = h.clone();
        anonymous.remove("cookie");
        if candidate(&method, &anonymous, parts.uri.path()) {
            Some(std::mem::replace(&mut h, anonymous))
        } else {
            None
        }
    } else {
        None
    };
    let eligible = s.cache == CacheMode::Shared && candidate(&method, &h, parts.uri.path());
    if asset && !eligible {
        return Err(StatusCode::FORBIDDEN);
    }
    strip(&mut h);
    rewrite(&mut h, &["origin", "referer"], &local, &real);
    let browser_encoding = h.get_all("accept-encoding").iter().cloned().collect();
    if !s.manifest.is_empty() || !eligible {
        h.insert("accept-encoding", HeaderValue::from_static("identity"));
    }
    let key = CacheKey {
        method: method.clone(),
        url: Url::parse(&url).map_err(|_| StatusCode::BAD_REQUEST)?,
        encoding: h.get_all("accept-encoding").iter().cloned().collect(),
    };
    let slot = if eligible {
        let mut entries = s.entries.lock().unwrap();
        let slot = entries.acquire(&key, asset);
        if asset && slot.is_none() {
            return Err(StatusCode::NOT_FOUND);
        }
        slot
    } else {
        if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
            s.entries.lock().unwrap().invalidate(&key.url);
        }
        None
    };
    let lease = slot.map(|slot| cache::Lease::new(&s.entries, &key, slot));
    let slot = lease.as_ref().map(|l| l.slot());
    let mut query = Request::builder()
        .method(method.clone())
        .uri(&url)
        .body(())
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    *query.headers_mut() = h.clone();
    let hit = |entry: &Entry| -> std::result::Result<Option<Response>, StatusCode> {
        if let BeforeRequest::Fresh(mut parts) =
            entry.policy.before_request(&query, SystemTime::now())
        {
            if asset {
                if !script || !entry.script {
                    return Err(StatusCode::FORBIDDEN);
                }
                parts.headers.insert(
                    "cross-origin-resource-policy",
                    HeaderValue::from_static("cross-origin"),
                );
            }
            s.stats.hit.fetch_add(1, Relaxed);
            s.stats
                .bytes_saved
                .fetch_add(entry.body.len() as u64, Relaxed);
            return Ok(Some(downstream(
                Response::from_parts(parts, Body::from(entry.body.clone())),
                &real,
                &local,
            )));
        }
        Ok(None)
    };
    let mut guard = if let Some(slot) = slot {
        if let Some(entry) = slot.read().await.as_ref() {
            if let Some(response) = hit(entry)? {
                return Ok(response);
            }
        }
        if asset {
            return Err(StatusCode::NOT_FOUND);
        }
        let mut write = slot.write().await;
        if let Some(entry) = write.as_ref() {
            if let Some(response) = hit(entry)? {
                return Ok(response);
            }
        }
        if write.take().is_some() {
            s.entries.lock().unwrap().clear_size(&key, slot);
        }
        Some(write)
    } else {
        None
    };
    let rewrite_html = local != real && method == Method::GET && !h.contains_key("authorization");
    let mut builder = s.client.request(method.clone(), &url).headers(h);
    if !matches!(method, Method::GET | Method::HEAD) {
        builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    let upstream = fetch(&s, builder).await?;
    let mut response = Response::new(Body::empty());
    *response.status_mut() = upstream.status();
    *response.headers_mut() = upstream.headers().clone();
    let safe = safe_response(response.status(), response.headers());
    strip(response.headers_mut());
    if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS)
        && response.status().as_u16() < 400
    {
        s.entries.lock().unwrap().invalidate(&key.url);
    }
    if let Some(entry) = guard.as_deref_mut() {
        if safe && upstream.content_length().is_none_or(|n| n <= ENTRY_LIMIT) {
            let policy = CachePolicy::new(&query, &response);
            if policy.is_storable() && !policy.time_to_live(SystemTime::now()).is_zero() {
                let bytes = match capped(upstream, ENTRY_LIMIT as usize).await? {
                    Payload::Buffered(bytes) => bytes,
                    Payload::Streaming(body) => {
                        drop(guard);
                        drop(lease);
                        if let Some(headers) = original {
                            return private_response(&s, &url, headers, &real, &local).await;
                        }
                        s.stats.bypass.fetch_add(1, Relaxed);
                        *response.body_mut() = body;
                        return Ok(downstream(response, &real, &local));
                    }
                };
                let script = script
                    && !response
                        .headers()
                        .contains_key("access-control-allow-origin")
                    && response
                        .headers()
                        .get("content-type")
                        .is_some_and(|v| v.to_str().unwrap_or("").contains("javascript"));
                let verified = s.manifest.is_empty()
                    || s.manifest
                        .get(parts.uri.path())
                        .is_some_and(|hash| *hash == format!("{:x}", Sha256::digest(&bytes)));
                if !verified {
                    if let Some(headers) = original {
                        drop(guard);
                        drop(lease);
                        return private_response(&s, &url, headers, &real, &local).await;
                    }
                }
                if verified
                    && s.entries
                        .lock()
                        .unwrap()
                        .reserve(&key, slot.unwrap(), bytes.len())
                {
                    s.stats.miss.fetch_add(1, Relaxed);
                    *entry = Some(Entry {
                        policy,
                        body: bytes.clone(),
                        script,
                    });
                } else {
                    s.stats.bypass.fetch_add(1, Relaxed);
                }
                *response.body_mut() = Body::from(bytes);
                return Ok(downstream(response, &real, &local));
            }
        }
    }
    drop(guard);
    drop(lease);
    if let Some(headers) = original {
        return private_response(&s, &url, headers, &real, &local).await;
    }
    s.stats.bypass.fetch_add(1, Relaxed);
    if rewrite_html
        && response.status() == StatusCode::OK
        && !response.headers().contains_key("content-encoding")
        && response
            .headers()
            .get("content-type")
            .is_some_and(|v| v.as_bytes().starts_with(b"text/html"))
        && upstream
            .content_length()
            .is_none_or(|n| n <= 4 * 1024 * 1024)
    {
        let bytes = match capped(upstream, 4 * 1024 * 1024).await? {
            Payload::Buffered(bytes) => bytes,
            Payload::Streaming(body) => {
                *response.body_mut() = body;
                return Ok(downstream(response, &real, &local));
            }
        };
        let html = {
            let mut key = key;
            if s.manifest.is_empty() {
                key.encoding = browser_encoding;
            }
            let state = s.clone();
            let local = local.clone();
            let bytes = bytes.clone();
            tokio::task::spawn_blocking(move || document(&state, &key, &local, &shared, &bytes))
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?
        };
        if let Some(html) = html {
            for k in ["content-length", "etag", "content-md5", "digest"] {
                response.headers_mut().remove(k);
            }
            *response.body_mut() = Body::from(html);
        } else {
            *response.body_mut() = Body::from(bytes);
        }
    } else {
        *response.body_mut() = Body::from_stream(upstream.bytes_stream());
    }
    Ok(downstream(response, &real, &local))
}

fn document(
    s: &Shared,
    request: &CacheKey,
    local: &str,
    shared: &str,
    bytes: &[u8],
) -> Option<String> {
    use lol_html::{element, rewrite_str, RewriteStrSettings};
    let html = std::str::from_utf8(bytes).ok()?;
    let base = &request.url;
    let real = base.origin().ascii_serialization();
    let has_base = html.to_ascii_lowercase().contains("<base");
    let mut root_base = None;
    if has_base && !s.manifest.is_empty() {
        rewrite_str(
            html,
            RewriteStrSettings {
                element_content_handlers: vec![element!("base[href]", |el| {
                    root_base.get_or_insert(el.get_attribute("href").as_deref() == Some("/"));
                    Ok(())
                })],
                ..RewriteStrSettings::default()
            },
        )
        .ok()?;
    }
    let document_base = if root_base == Some(true) {
        base.join("/").ok()?
    } else {
        base.clone()
    };
    let rewritten = rewrite_str(
        html,
        RewriteStrSettings {
            element_content_handlers: vec![element!("[src], [href], [action]", |el| {
                for attr in ["src", "href", "action"] {
                    let Some(v) = el.get_attribute(attr) else {
                        continue;
                    };
                    let Ok(target) = document_base.join(&v) else {
                        continue;
                    };
                    if target.origin() != base.origin() {
                        continue;
                    }
                    if attr == "src"
                        && el.tag_name() == "script"
                        && !el.has_attribute("crossorigin")
                        && !el.has_attribute("integrity")
                        && el
                            .get_attribute("type")
                            .is_none_or(|v| v.eq_ignore_ascii_case("text/javascript"))
                        && (!has_base || root_base == Some(true))
                    {
                        let key = CacheKey {
                            method: Method::GET,
                            url: target.clone(),
                            encoding: request.encoding.clone(),
                        };
                        let entries = s.entries.lock().unwrap();
                        if let Some(entry) = entries.get(&key).and_then(|x| x.try_read().ok()) {
                            if entry.as_ref().is_some_and(|e| {
                                e.script
                                    && e.policy.time_to_live(SystemTime::now())
                                        > Duration::from_secs(5)
                            }) {
                                el.set_attribute(
                                    attr,
                                    &format!("{shared}{}", &target[url::Position::BeforePath..]),
                                )?;
                                continue;
                            }
                        };
                    }
                    if v.starts_with(&real) {
                        el.set_attribute(
                            attr,
                            &format!("{local}{}", &target[url::Position::BeforePath..]),
                        )?;
                    }
                }
                Ok(())
            })],
            ..RewriteStrSettings::default()
        },
    );
    rewritten.ok()
}

#[cfg(test)]
mod tests {
    use super::{
        candidate, fixture, forward, safe_response, Body, CacheMode, Digest, HashMap, HeaderMap,
        Method, Proxy, Request, Sha256, State, StatusCode,
    };
    async fn read_request(socket: &mut tokio::net::TcpStream, start: &[u8], end: &[u8]) {
        use tokio::io::AsyncReadExt;
        let mut buf = [0; 4096];
        let mut len = 0;
        while !buf[..len].ends_with(end) {
            let n = socket.read(&mut buf[len..]).await.unwrap();
            assert_ne!(n, 0);
            len += n;
        }
        assert!(buf[..len].starts_with(start));
    }

    async fn streamed_put(idle_ms: u64) -> StatusCode {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;
        use tokio::time::{advance, pause, resume, timeout, Duration};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let host = listener.local_addr().unwrap().to_string();
        let proxy = Proxy::start(
            format!("http://{host}").parse().unwrap(),
            None,
            CacheMode::Shared,
        )
        .await
        .unwrap();
        let origin = async {
            let (mut idle, _) = listener.accept().await.unwrap();
            read_request(&mut idle, b"GET / HTTP/1.1\r\n", b"\r\n\r\n").await;
            idle.write_all(
                b"HTTP/1.1 200 OK\r\nKeep-Alive: timeout=5\r\nContent-Length: 0\r\n\r\n",
            )
            .await
            .unwrap();
            if idle.peek(&mut [0]).await.unwrap() != 0 {
                read_request(&mut idle, b"PUT /save HTTP/1.1\r\n", b"\r\n\r\npayload").await;
                return;
            }
            let (mut fresh, _) = listener.accept().await.unwrap();
            read_request(&mut fresh, b"PUT /save HTTP/1.1\r\n", b"\r\n\r\npayload").await;
            fresh
                .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        };
        let client = async {
            let send = |request| forward(State(proxy.state.clone()), request);
            let get = Request::get("/")
                .header("host", &host)
                .body(Body::empty())
                .unwrap();
            assert_eq!(send(get).await.unwrap().status(), StatusCode::OK);
            pause();
            advance(Duration::from_millis(idle_ms)).await;
            resume();
            let put = Request::put("/save")
                .header("host", &host)
                .header("content-length", 7)
                .body(Body::from("payload"))
                .unwrap();
            send(put).await.map(|r| r.status()).unwrap_or_else(|e| e)
        };
        let exchange = async {
            tokio::pin!(client);
            tokio::select! {
                biased;
                () = origin => (),
                status = &mut client => panic!("premature response: {status}"),
            }
            tokio::select! {
                biased;
                _ = listener.accept() => panic!("unexpected upstream replay"),
                status = client => status,
            }
        };
        timeout(Duration::from_secs(10), exchange).await.unwrap()
    }
    #[tokio::test]
    async fn streamed_put_retires_idle_socket_before_five_second_close() {
        assert_eq!(streamed_put(4500).await, StatusCode::CREATED);
    }
    #[tokio::test]
    async fn streamed_put_is_not_replayed_after_origin_drops_the_response() {
        assert_eq!(streamed_put(100).await, StatusCode::BAD_GATEWAY);
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_webdriver_cache
    #[tokio::test]
    async fn forward_manifest_preserves_real_origin_html() {
        let digest = format!("{:x}", Sha256::digest("window.loaded=true;".repeat(2048)));
        let proxy = Proxy::with_manifest(
            "http://fixture.invalid/".parse().unwrap(),
            None,
            CacheMode::Shared,
            HashMap::from([("/app.js".into(), digest)]),
            Box::new(fixture::Fixture),
        )
        .await
        .unwrap();
        let address = proxy.listen().await.unwrap();
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::http(format!("http://{address}")).unwrap())
            .build()
            .unwrap();
        for _ in 0..2 {
            let html = client
                .get("http://fixture.invalid/app")
                .send()
                .await
                .unwrap();
            assert_eq!(html.status(), StatusCode::OK);
            assert_eq!(html.headers().get("etag").unwrap(), "\"app\"");
            assert_eq!(
                html.text().await.unwrap(),
                r#"<script src="/app.js"></script>"#
            );
            let script = client
                .get("http://fixture.invalid/app.js")
                .header("cookie", "session=one")
                .header("sec-fetch-dest", "script")
                .header("sec-fetch-mode", "no-cors")
                .send()
                .await
                .unwrap();
            assert_eq!(script.status(), StatusCode::OK);
            assert_eq!(
                script.text().await.unwrap(),
                "window.loaded=true;".repeat(2048)
            );
        }
        assert_eq!(proxy.state.stats.snapshot()["hit"], 1);
    }
    #[tokio::test]
    async fn manifest_probe_is_anonymous_and_digest_bound() {
        let url = "http://fixture.invalid/".parse().unwrap();
        let digest = format!("{:x}", Sha256::digest("window.loaded=true;".repeat(2048)));
        let manifest = HashMap::from([
            ("/chunk.js".into(), digest),
            ("/changed.js".into(), "0".repeat(64)),
        ]);
        let proxy = Proxy::with_manifest(
            url,
            None,
            CacheMode::Shared,
            manifest,
            Box::new(fixture::Fixture),
        )
        .await
        .unwrap();
        for path in ["/chunk.js", "/changed.js", "/chunk.js", "/chunk.js"] {
            let mut req = Request::builder()
                .uri(path)
                .header("host", "fixture.invalid")
                .header("cookie", "session=one")
                .header("sec-fetch-dest", "script")
                .header("sec-fetch-mode", "no-cors");
            if proxy.state.stats.snapshot()["hit"] == 1 {
                req = req.header("authorization", "Bearer secret");
            }
            let response = forward(State(proxy.state.clone()), req.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
        }
        let stats = proxy.state.stats.snapshot();
        assert_eq!(stats["hit"], 1);
        assert_eq!(stats["miss"], 1);
        assert_eq!(stats["bypass"], 2);
    }
    #[tokio::test(start_paused = true)]
    async fn unsafe_responses_are_never_replayed() {
        let p = Proxy::simulated(
            "http://fixture.invalid/".parse().unwrap(),
            Some(2),
            CacheMode::Shared,
        )
        .await
        .unwrap();
        for _ in 0..2 {
            let site = p.site();
            for path in [
                "/cookie.js",
                "/nocache.js",
                "/private.js",
                "/nostore.js",
                "/failed.js",
                "/auth.js",
                "/post.js",
            ] {
                let mut req = Request::builder()
                    .uri(path)
                    .header("host", site.local.strip_prefix("http://").unwrap());
                if path == "/auth.js" {
                    req = req.header("authorization", "Bearer test");
                }
                if path == "/post.js" {
                    req = req.method("POST");
                }
                let response = forward(State(p.state.clone()), req.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                if path == "/cookie.js" {
                    assert_eq!(response.headers()["set-cookie"], "id=one; HttpOnly");
                }
            }
        }
        assert_eq!(
            p.state.requests.load(std::sync::atomic::Ordering::Relaxed),
            14
        );
        assert!(p.state.entries.lock().unwrap().values().next().is_none());
    }
    // @provenance verification: property
    // @provenance rule: rule_mw_webdriver_hosts
    #[tokio::test(start_paused = true)]
    async fn concurrent_sites() {
        let p = Proxy::simulated(
            "http://fixture.invalid/".parse().unwrap(),
            Some(8),
            CacheMode::Shared,
        )
        .await
        .unwrap();
        let sites: Vec<_> = (0..64).map(|_| p.site()).collect();
        let responses = futures_util::future::join_all(sites.iter().map(|s| {
            let req = Request::builder()
                .uri("/bundle.js")
                .header("host", s.local.strip_prefix("http://").unwrap())
                .body(Body::empty())
                .unwrap();
            forward(State(p.state.clone()), req)
        }))
        .await;
        for r in responses {
            assert_eq!(r.unwrap().status(), StatusCode::OK);
        }
        assert_eq!(
            p.state.requests.load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        assert_eq!(p.state.stats.snapshot()["hit"], 63);
        assert_eq!(p.state.stats.snapshot()["miss"], 1);
        let url = "http://fixture.invalid/a.js?q=1#x";
        for (i, s) in sites.iter().enumerate() {
            let local = s.wrap(url).unwrap();
            assert_eq!(s.unwrap_url(&local).unwrap(), url);
            assert!(sites[(i + 1) % 64].unwrap_url(&local).is_err());
            assert!(s.wrap("http://fixture.invalid.evil/").is_err());
        }
        drop(sites);
        assert!(p.state.hosts.lock().unwrap().is_empty());
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_webdriver_cache
    #[test]
    fn safety() {
        let mut h = HeaderMap::new();
        h.insert("cache-control", "public, max-age=300".parse().unwrap());
        assert!(safe_response(StatusCode::OK, &h));
        for name in ["set-cookie", "authorization", "vary"] {
            let mut bad = h.clone();
            bad.insert(name, "*".parse().unwrap());
            assert!(!safe_response(StatusCode::OK, &bad));
        }
        for directive in ["private", "No-Store", "no-cache"] {
            let mut bad = h.clone();
            bad.append("cache-control", directive.parse().unwrap());
            assert!(!safe_response(StatusCode::OK, &bad));
        }
        assert!(!safe_response(StatusCode::FOUND, &h));
        let empty = HeaderMap::new();
        assert!(candidate(&Method::GET, &empty, "/a.js"));
        for method in [Method::POST, Method::PUT, Method::DELETE, Method::PATCH] {
            assert!(!candidate(&method, &empty, "/a.js"));
        }
        for name in ["authorization", "cache-control", "range"] {
            let mut bad = empty.clone();
            bad.insert(name, "no-store".parse().unwrap());
            assert!(!candidate(&Method::GET, &bad, "/a.js"));
        }
    }
}
#[test]
fn explicit_public_only() {
    for header in [
        "immutable, max-age=500",
        "ext=\"x, public, y\", max-age=500",
        "public, private=\"a,b\"",
    ] {
        let mut h = HeaderMap::new();
        h.insert("cache-control", header.parse().unwrap());
        assert!(!safe_response(StatusCode::OK, &h), "{header}");
    }
    let mut h = HeaderMap::new();
    h.insert("origin", "https://example.org".parse().unwrap());
    assert!(!candidate(&Method::GET, &h, "/x.js"));
}
#[tokio::test]
async fn default_ports_blocked() {
    let p = Proxy::simulated(
        "https://fixture.invalid".parse().unwrap(),
        Some(2),
        CacheMode::Shared,
    )
    .await
    .unwrap();
    let rules = p.site().network_rules();
    assert_eq!(rules["urlPatterns"][2]["urlPattern"], "*://*");
}
#[tokio::test]
async fn failed_fetch_counts_as_transport_error_not_upstream_502() {
    let proxy = Proxy::simulated(
        "https://fixture.invalid".parse().unwrap(),
        Some(1),
        CacheMode::Shared,
    )
    .await
    .unwrap();
    let request = Request::get("/transport-error")
        .header("host", "fixture.invalid")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        forward(State(proxy.state.clone()), request)
            .await
            .unwrap_err(),
        StatusCode::BAD_GATEWAY
    );
    let stats = proxy.state.stats.snapshot();
    assert_eq!(stats["upstream_requests"], 1);
    assert_eq!(stats["upstream_errors"], 1);
    assert_eq!(stats["status_5xx"], 0);
}
#[tokio::test]
async fn chunked_script_and_html_share_normalized_key() {
    let bytes = "window.loaded=true;".repeat(2048);
    let hash = format!("{:x}", Sha256::digest(bytes));
    let p = Proxy::with_manifest(
        "https://fixture.invalid".parse().unwrap(),
        Some(1),
        CacheMode::Shared,
        HashMap::from([("/bundle.js".into(), hash)]),
        Box::new(fixture::Fixture),
    )
    .await
    .unwrap();
    for encoding in ["gzip", "br"] {
        let req = Request::get("/bundle.js")
            .header("host", "FIXTURE.invalid:443")
            .header("sec-fetch-dest", "script")
            .header("sec-fetch-mode", "no-cors")
            .header("accept-encoding", encoding)
            .body(Body::empty())
            .unwrap();
        forward(State(p.state.clone()), req).await.unwrap();
    }
    assert_eq!(p.state.stats.snapshot()["hit"], 1);
    let site = p.site();
    let host = site.local_origin().strip_prefix("https://").unwrap();
    let markup = forward(
        State(p.state.clone()),
        Request::get("/root-base")
            .header("host", host)
            .body(Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let markup = axum::body::to_bytes(markup.into_body(), 1024)
        .await
        .unwrap();
    let markup = std::str::from_utf8(&markup).unwrap();
    assert_eq!(markup.matches("https://assets.localhost:").count(), 1);
    assert_eq!(markup.matches("src=\"bundle.js\"").count(), 2);
    let html = forward(
        State(p.state.clone()),
        Request::get("/")
            .header("host", host)
            .body(Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let bytes = axum::body::to_bytes(html.into_body(), 1024).await.unwrap();
    assert!(std::str::from_utf8(&bytes)
        .unwrap()
        .contains("https://assets.localhost:"));
}
#[tokio::test]
async fn oversized_stream_retains_prefix() {
    let stream = futures_util::stream::iter([Ok::<_, std::io::Error>("abc"), Ok("def"), Ok("ghi")]);
    let response = reqwest::Response::from(axum::http::Response::new(reqwest::Body::wrap_stream(
        stream,
    )));
    let Payload::Streaming(body) = capped(response, 4).await.unwrap() else {
        panic!()
    };
    assert_eq!(axum::body::to_bytes(body, 9).await.unwrap(), "abcdefghi");
}

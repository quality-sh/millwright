use super::{
    forward, strip, Arc, Body, Duration, HeaderMap, HeaderValue, Method, Proxy, Relaxed, Request,
    Response, Router, Shared, State, StatusCode, TokioIo, TowerToHyperService, Url,
};
use axum::response::IntoResponse;
use tokio::net::{TcpListener, TcpStream};

impl Proxy {
    pub async fn listen(&self) -> std::io::Result<std::net::SocketAddr> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let state = self.state.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let _ = socket.set_nodelay(true);
                let state = state.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let state = state.clone();
                        async move {
                            let result = dispatch(state, req).await;
                            Ok::<_, std::convert::Infallible>(result.into_response())
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .with_upgrades()
                        .await;
                });
            }
        });
        Ok(address)
    }
}
async fn dispatch(
    s: Arc<Shared>,
    mut req: Request<hyper::body::Incoming>,
) -> std::result::Result<Response, StatusCode> {
    if req.method() == Method::CONNECT {
        let authority = req.uri().authority().ok_or(StatusCode::BAD_REQUEST)?;
        let port = authority.port_u16().ok_or(StatusCode::BAD_REQUEST)?;
        let host = authority.host();
        let scheme = s.origin.scheme();
        let origin = origin(scheme, authority.as_str())?;
        let pinned = origin == s.origin.origin().ascii_serialization();
        let synthetic = s.hosts.lock().unwrap().contains(&origin)
            || origin == format!("https://assets.localhost:{}", s.port);
        if pinned || (scheme == "https" && synthetic) {
            let tls = s.tls.clone();
            let upgrade = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                let Ok(stream) = upgrade.await else { return };
                let app = Router::new().fallback(move |req: Request<Body>| async move {
                    if !matches_host(req.headers(), s.origin.scheme(), &origin) {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    forward(State(s), req).await
                });
                let http = hyper::server::conn::http1::Builder::new();
                let service = TowerToHyperService::new(app);
                if let Some(tls) = tls {
                    let Ok(Ok(stream)) = timeout(CONNECT, tls.accept(TokioIo::new(stream))).await
                    else {
                        return;
                    };
                    let _ = http.serve_connection(TokioIo::new(stream), service).await;
                } else {
                    let _ = http.serve_connection(stream, service).await;
                }
            });
        } else {
            let endpoint = external(host, port).await?;
            let mut remote = timeout(CONNECT, TcpStream::connect(endpoint))
                .await
                .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            let _ = remote.set_nodelay(true);
            s.stats.bypass.fetch_add(1, Relaxed);
            let upgrade = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                if let Ok(stream) = upgrade.await {
                    let _ = tunnel(TokioIo::new(stream), &mut remote).await;
                }
            });
        }
        return Ok(Response::new(Body::empty()));
    }
    if req.uri().scheme().is_none()
        && req.uri().path() == "/__mw/stats"
        && req.method() == Method::GET
    {
        return Ok(axum::Json(s.stats.snapshot()).into_response());
    }
    if req.uri().scheme_str() != Some("http") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let url = Url::parse(&req.uri().to_string()).map_err(|_| StatusCode::BAD_REQUEST)?;
    if url.origin() == s.origin.origin() {
        let host = HeaderValue::from_str(&url[url::Position::BeforeHost..url::Position::AfterPort])
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        req.headers_mut().insert("host", host);
        return forward(State(s), req.map(Body::new)).await;
    }
    s.stats.bypass.fetch_add(1, Relaxed);
    let (mut parts, body) = req.into_parts();
    strip(&mut parts.headers);
    let host = url.host_str().ok_or(StatusCode::BAD_REQUEST)?;
    let addr = external(
        host,
        url.port_or_known_default().ok_or(StatusCode::BAD_REQUEST)?,
    )
    .await?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve(host, addr)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT)
        .read_timeout(IDLE)
        .build()
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let upstream = client
        .request(parts.method, url)
        .headers(parts.headers)
        .body(reqwest::Body::wrap_stream(
            Body::new(body).into_data_stream(),
        ))
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut headers = upstream.headers().clone();
    strip(&mut headers);
    let status = upstream.status();
    let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    Ok(response)
}

use std::net::{IpAddr, SocketAddr};
use tokio::time::timeout;
const CONNECT: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(60);
pub(super) fn origin(scheme: &str, authority: &str) -> std::result::Result<String, StatusCode> {
    if authority.contains('@') || authority.parse::<hyper::http::uri::Authority>().is_err() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(Url::parse(&format!("{scheme}://{authority}"))
        .map_err(|_| StatusCode::BAD_REQUEST)?
        .origin()
        .ascii_serialization())
}
fn matches_host(h: &HeaderMap, scheme: &str, expected: &str) -> bool {
    h.get_all("host").iter().count() == 1
        && h.get("host")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| origin(scheme, v).ok())
            .as_deref()
            == Some(expected)
}
fn routable(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            !(ip.is_loopback()
                || ip.is_link_local()
                || ip.is_private()
                || ip.is_multicast()
                || ip.is_broadcast()
                || ip.octets()[0] == 0
                || ip.octets()[0] >= 240
                || ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
        }
        IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000,
    }
}
async fn external(host: &str, port: u16) -> std::result::Result<SocketAddr, StatusCode> {
    if !matches!(port, 80 | 443) {
        return Err(StatusCode::FORBIDDEN);
    }
    let mut addrs = timeout(
        CONNECT,
        tokio::net::lookup_host((host.trim_matches(['[', ']']), port)),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    addrs
        .find(|addr| routable(addr.ip()))
        .ok_or(StatusCode::FORBIDDEN)
}
async fn tunnel<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    client: T,
    remote: &mut TcpStream,
) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut down_read, mut down_write) = tokio::io::split(client);
    let (mut up_read, mut up_write) = remote.split();
    async fn copy(
        mut r: impl tokio::io::AsyncRead + Unpin,
        mut w: impl tokio::io::AsyncWrite + Unpin,
        activity: &tokio::sync::Notify,
    ) -> std::io::Result<()> {
        let mut buf = [0; 16384];
        loop {
            let n = r.read(&mut buf).await?;
            if n == 0 {
                return w.shutdown().await;
            }
            w.write_all(&buf[..n]).await?;
            activity.notify_one();
        }
    }
    let activity = tokio::sync::Notify::new();
    let relay = async {
        tokio::try_join!(
            copy(&mut down_read, &mut up_write, &activity),
            copy(&mut up_read, &mut down_write, &activity)
        )?;
        Ok(())
    };
    tokio::pin!(relay);
    loop {
        tokio::select! {r=&mut relay=>return r,_=activity.notified()=>(),_=tokio::time::sleep(IDLE)=>return Err(std::io::ErrorKind::TimedOut.into())}
    }
}
#[test]
fn authorities() {
    let mut h = HeaderMap::new();
    h.insert("host", "EXAMPLE.org:443".parse().unwrap());
    assert!(matches_host(&h, "https", "https://example.org"));
    assert!(!matches_host(&h, "https", "https://other.example.org"));
    assert!(!matches_host(&h, "http", "http://example.org"));
    for ip in ["169.254.169.254", "fe80::1", "::ffff:127.0.0.1"] {
        assert!(!routable(ip.parse().unwrap()));
    }
}
#[cfg(test)]
mod tests {
    use super::{Proxy, SocketAddr, StatusCode, TcpListener, TcpStream};
    use crate::proxy::CacheMode;
    use serde_json::Value;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    async fn connect_http(addr: SocketAddr, target: &str, status: u16) -> BufReader<TcpStream> {
        let mut socket = BufReader::new(TcpStream::connect(addr).await.unwrap());
        socket
            .write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        socket.read_line(&mut line).await.unwrap();
        assert!(
            line.starts_with(&format!("HTTP/1.1 {status} ")),
            "{target}: {line}"
        );
        loop {
            line.clear();
            assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                return socket;
            }
        }
    }

    #[tokio::test]
    async fn http_connect_pins_authority_and_inner_host() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = listener.local_addr().unwrap().to_string();
        let app = axum::Router::new().route("/probe", axum::routing::get(|| async { "forwarded" }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let proxy = Proxy::start(
            format!("http://{target}").parse().unwrap(),
            None,
            CacheMode::Shared,
        )
        .await
        .unwrap();
        let addr = proxy.listen().await.unwrap();
        let site = proxy.site();
        let synthetic = site.local_origin().strip_prefix("http://").unwrap();
        for other in [
            addr.to_string(),
            "127.0.0.1:80".into(),
            "127.0.0.1:443".into(),
            target.replace("127.0.0.1", "[::1]"),
            target.replace("127.0.0.1", "localhost"),
            synthetic.into(),
            format!("assets.localhost:{}", proxy.state.port),
        ] {
            connect_http(addr, &other, 403).await;
        }
        for (host, status) in [
            (target.clone(), 200),
            (addr.to_string(), 403),
            (format!("{target}\r\nHost: {target}"), 403),
        ] {
            let mut socket = connect_http(addr, &target, 200).await;
            socket
                .write_all(
                    format!("GET /probe HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await
                .unwrap();
            let mut reply = String::new();
            socket.read_to_string(&mut reply).await.unwrap();
            assert!(reply.starts_with(&format!("HTTP/1.1 {status} ")), "{reply}");
            assert_eq!(reply.ends_with("forwarded"), status == 200);
        }
    }

    #[tokio::test]
    async fn forward_proxy_partitions_encoding_and_never_shares_authorized_bytes() {
        let proxy = Proxy::simulated(
            "http://fixture.invalid/".parse().unwrap(),
            None,
            CacheMode::Shared,
        )
        .await
        .unwrap();
        let endpoint = format!("http://{}", proxy.listen().await.unwrap());
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&endpoint).unwrap())
            .build()
            .unwrap();
        for (encoding, auth) in [("br", false), ("gzip", false), ("br", true), ("br", false)] {
            let mut req = client
                .get("http://fixture.invalid/bundle.js")
                .header("accept-encoding", encoding);
            if auth {
                req = req.bearer_auth("private");
            }
            assert_eq!(req.send().await.unwrap().status(), StatusCode::OK);
        }
        let stats = reqwest::get(format!("{endpoint}/__mw/stats"))
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        let stats: Value = serde_json::from_slice(&stats).unwrap();
        assert_eq!(stats["miss"], 2);
        assert_eq!(stats["hit"], 1);
        assert_eq!(stats["bypass"], 1);
        assert_eq!(stats["bytes_saved"], "window.loaded=true;".len() * 2048);
    }
}
#[tokio::test]
async fn unpinned_loopback_refused() {
    use crate::proxy::CacheMode;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let p = Proxy::simulated(
        "https://fixture.invalid".parse().unwrap(),
        None,
        CacheMode::Shared,
    )
    .await
    .unwrap();
    let addr = p.listen().await.unwrap();
    for target in ["127.0.0.1:443", "[::1]:80", "localhost:9999"] {
        let mut c = TcpStream::connect(addr).await.unwrap();
        c.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut b = [0; 12];
        c.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"HTTP/1.1 403");
    }
}

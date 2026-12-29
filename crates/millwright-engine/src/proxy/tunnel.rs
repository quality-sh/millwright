use super::*;
use axum::response::IntoResponse;
use tokio::net::{TcpListener, TcpStream};

impl Proxy {
    pub async fn listen(&self) -> std::io::Result<std::net::SocketAddr> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let state = self.state.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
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
        let origin = format!("https://{authority}");
        let pinned = s.origin.scheme() == "https"
            && Some(host) == s.origin.host_str()
            && Some(port) == s.origin.port_or_known_default();
        let synthetic = s.hosts.lock().unwrap().contains(&origin)
            || origin == format!("https://assets.localhost:{}", s.port);
        if pinned || synthetic {
            let tls = s.tls.clone().ok_or(StatusCode::FORBIDDEN)?;
            let upgrade = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                let Ok(stream) = upgrade.await else { return };
                let Ok(tls) = tls.accept(TokioIo::new(stream)).await else {
                    return;
                };
                let app = Router::new().fallback(forward).with_state(s);
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(tls), TowerToHyperService::new(app))
                    .await;
            });
        } else {
            let mut remote = TcpStream::connect((host.trim_matches(['[', ']']), port))
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            s.stats.bypass.fetch_add(1, Relaxed);
            let upgrade = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                if let Ok(stream) = upgrade.await {
                    let _ =
                        tokio::io::copy_bidirectional(&mut TokioIo::new(stream), &mut remote).await;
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
    let upstream = s
        .client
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

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn forward_proxy_partitions_encoding_and_never_shares_authorized_bytes() {
        let proxy = Proxy::start(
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

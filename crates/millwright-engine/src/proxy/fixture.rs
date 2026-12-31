use super::{FetchResult, Upstream};
pub(super) struct Fixture;
impl Upstream for Fixture {
    fn fetch(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> futures_util::future::BoxFuture<'_, FetchResult> {
        Box::pin(async move {
            let request = builder.build().unwrap();
            let path = request.url().path();
            if path == "/transport-error" {
                return Err(axum::http::StatusCode::BAD_GATEWAY);
            }
            tokio::task::yield_now().await;
            let mut fixture = axum::http::Response::builder()
                .header("cache-control", "public,max-age=600,immutable");
            fixture = match path {
                "/cookie.js" => {
                    fixture.header("set-cookie", "id=one; Domain=fixture.invalid; HttpOnly")
                }
                "/nocache.js" => fixture.header("cache-control", "no-cache"),
                "/private.js" => fixture.header("cache-control", "private"),
                "/nostore.js" => fixture.header("cache-control", "no-store"),
                "/failed.js" => fixture.status(404),
                _ => fixture,
            };
            let content = if path.ends_with(".js") {
                fixture = fixture.header("content-type", "application/javascript");
                "window.loaded=true;".repeat(2048)
            } else if path == "/app" {
                fixture = fixture
                    .header("content-type", "text/html")
                    .header("etag", "\"app\"");
                r#"<script src="/app.js"></script>"#.into()
            } else if path == "/root-base" {
                fixture = fixture.header("content-type", "text/html");
                r#"<base href="/"><script>const text='<script src="bundle.js">'</script><!-- <script src="bundle.js"> --><script type="text/javascript" src="bundle.js"></script>"#.into()
            } else if path == "/popup" {
                fixture = fixture.header("content-type", "text/html");
                "<script>fetch(location.hash.slice(1),{mode:'no-cors'}).then(()=>opener.report(false),()=>opener.report(true))</script>".into()
            } else {
                fixture = fixture.header("content-type", "text/html");
                "<script src='/bundle.js'></script>".to_owned()
            };
            Ok(reqwest::Response::from(
                fixture
                    .body(reqwest::Body::wrap_stream(futures_util::stream::iter([
                        Ok::<_, std::io::Error>(content),
                    ])))
                    .unwrap(),
            ))
        })
    }
}

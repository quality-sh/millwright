use crate::{
    actions, browser, capabilities, json, references, route, text, Arc, Bytes, Duration, HashMap,
    Method, Result, Server, Session, Sessions, State, StatusCode, Value, DOM,
};

#[test]
fn capability_candidates_are_validated_before_matching() {
    for caps in [
        json!({"firstMatch":[]}),
        json!({"alwaysMatch":{"webSocketUrl":"true"}}),
        json!({"alwaysMatch":{"browserName":"chrome"},"firstMatch":[{},{"browserName":"chrome"}]}),
        json!({"alwaysMatch":{"timeouts":{"script":1.5}}}),
        json!({"firstMatch":[{},{"unexpected":true}]}),
    ] {
        assert_eq!(
            capabilities::select(&caps, "151").unwrap_err().0,
            "invalid argument"
        );
    }
    let selected=capabilities::select(&json!({"alwaysMatch":{"test:vendor":1},"firstMatch":[{"browserName":"other"},{"browserName":"chrome"}]}),"151").unwrap();
    assert_eq!(selected, json!({"test:vendor":1,"browserName":"chrome"}));
}

#[test]
fn bad_late_tick_does_not_register_sources() {
    let mut known = HashMap::new();
    for bad in [
        json!({"duration":-1}),
        json!({"duration":0.5}),
        json!({"duration":9007199254740992u64}),
        json!({"tiltX":91}),
        json!({"origin":null}),
        json!({"pressure":-1}),
    ] {
        let mut movement = json!({"type":"pointerMove","x":1,"y":2});
        movement
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        assert!(actions::validate(&[json!({"type":"pointer","id":"mouse","actions":[{"type":"pointerDown","button":0},movement]})],&mut known).is_err());
        assert!(known.is_empty());
    }
}

#[test]
fn script_references_are_recursive() {
    for k in [
        references::ELEMENT,
        "shadow-6066-11e4-a52e-4f735466cecf",
        "window-fcc6-11e5-b4f8-330a88ab9d7f",
        "frame-075b-4da1-b6ba-e579c2d3230a",
    ] {
        assert!(references::validate(&json!([{"items":[{(k):null}]}])).is_err());
        references::validate(&json!([{(k):"id"}])).unwrap();
    }
}

#[test]
fn reference_history_is_context_local() {
    let refs = references::References::default();
    refs.result(
        "one",
        &["frame".into()],
        &json!({"issued":[["a",false],["b",true]]}),
    )
    .unwrap();
    for (id, unknown, stale) in [
        ("a", "no such element", "stale element reference"),
        ("b", "no such shadow root", "detached shadow root"),
    ] {
        let missing = json!({"error":unknown,"missing":id});
        assert_eq!(
            refs.result("two", &["frame".into()], &missing)
                .unwrap_err()
                .0,
            unknown
        );
        assert_eq!(refs.result("one", &[], &missing).unwrap_err().0, unknown);
        assert_eq!(
            refs.result("one", &["frame".into()], &missing)
                .unwrap_err()
                .0,
            stale
        );
    }
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn authenticator_lifecycle_and_pdf() -> Result<()> {
    let (_server, mut s) = session().await;
    let auth = s
        .command(
            "POST",
            &["webauthn", "authenticator"],
            json!({"protocol":"ctap2","transport":"internal","hasResidentKey":true}),
        )
        .await?;
    let id = text(&auth)?;
    assert_eq!(
        s.command(
            "GET",
            &["webauthn", "authenticator", id, "credentials"],
            json!({})
        )
        .await?,
        json!([])
    );
    s.command("DELETE", &["webauthn", "authenticator", id], json!({}))
        .await?;
    let pdf = s
        .command("POST", &["print"], json!({"pageRanges":["1-"]}))
        .await?;
    assert!(text(&pdf)?.starts_with("JVBER"));
    Ok(())
}

async fn session() -> (Arc<Server>, Session) {
    let pool = browser::Pool::with_script(1, None, DOM).await.unwrap();
    let session = Session::new(pool.take().await.unwrap());
    (
        Arc::new(Server {
            pool,
            config: Default::default(),
            sessions: Sessions::default(),
        }),
        session,
    )
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn validate_before_dispatch() {
    let (server, mut s) = session().await;
    let error = route(
        State(server.clone()),
        Method::POST,
        "/session".parse().unwrap(),
        Default::default(),
        Bytes::from_static(br#"{"capabilities":{"firstMatch":[{},{"proxy":false}]}}"#),
    )
    .await
    .unwrap_err();
    assert_eq!(error.0, "invalid argument");
    for (path, body) in [
        (
            vec!["actions"],
            json!({"actions":[{"type":"none","id":"a","actions":[{"type":"pause","duration":9007199254740992u64}]}]}),
        ),
        (vec!["print"], json!({"pageRanges":["4-2"]})),
        (
            vec!["webauthn", "authenticator"],
            json!({"transport":"usb"}),
        ),
        (
            vec!["execute", "async"],
            json!({"script":"arguments[1]()","args":[{"shadow-6066-11e4-a52e-4f735466cecf":false}]}),
        ),
    ] {
        let result = tokio::time::timeout(Duration::from_secs(2), s.command("POST", &path, body))
            .await
            .unwrap();
        assert_eq!(result.unwrap_err().0, "invalid argument", "{path:?}");
    }
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn shadow_accessibility_and_navigation() -> Result<()> {
    let (_server, mut s) = session().await;
    let host=s.command("POST",&["execute","sync"],json!({"args":[],"script":"document.body.attachShadow({mode:'open'}).innerHTML='<button>Save</button>';return document.body"})).await?;
    let element = "element-6066-11e4-a52e-4f735466cecf";
    let root = s
        .command(
            "GET",
            &["element", text(&host[element])?, "shadow"],
            json!({}),
        )
        .await?;
    let sid = text(&root["shadow-6066-11e4-a52e-4f735466cecf"])?;
    let path = ["shadow", sid, "element"];
    let query = json!({"using":"css selector","value":"button"});
    let button = s.command("POST", &path, query.clone()).await?;
    let id = text(&button[element])?;
    s.command("POST", &["element", id, "click"], json!({}))
        .await?;
    for (op, want) in [("computedlabel", "Save"), ("computedrole", "button")] {
        assert_eq!(
            s.command("GET", &["element", id, op], json!({})).await?,
            want
        );
    }
    s.command("POST", &["url"], json!({"url":"data:text/html,next"}))
        .await?;
    for (reference, code) in [(id, "stale element reference"), ("fake", "no such element")] {
        assert_eq!(
            s.command("GET", &["element", reference, "text"], json!({}))
                .await
                .unwrap_err()
                .0,
            code
        );
    }
    assert_eq!(
        s.command("POST", &path, query).await.unwrap_err().0,
        "detached shadow root"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn pointer_coordinates_are_fractional_and_viewport_bounded() -> Result<()> {
    let (_server, mut s) = session().await;
    let movement = |x: f64| json!({"actions":[{"type":"pointer","id":"m","actions":[{"type":"pointerMove","x":x,"y":10.25}]}]});
    s.command("POST", &["actions"], movement(5.75)).await?;
    assert_eq!(
        s.command("POST", &["actions"], movement(-1.))
            .await
            .unwrap_err()
            .0,
        "move target out of bounds"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn special_key_metadata() -> Result<()> {
    let (_server, mut s) = session().await;
    s.command("POST",&["execute","sync"],json!({"args":[],"script":"window.keys=[];onkeydown=e=>keys.push([e.key,e.code,e.location])"})).await?;
    s.command("POST",&["actions"],json!({"actions":[{"type":"key","id":"k","actions":[{"type":"keyDown","value":"\u{e058}"},{"type":"keyDown","value":"\u{e050}"}]}]})).await?;
    assert_eq!(
        s.command(
            "POST",
            &["execute", "sync"],
            json!({"args":[],"script":"return keys"})
        )
        .await?,
        json!([["ArrowLeft", "Numpad4", 3], ["Shift", "ShiftRight", 2]])
    );
    Ok(())
}
#[tokio::test]
#[ignore = "requires Chromium"]
async fn strict_csp_script_and_cycles() -> Result<()> {
    let (_server, mut s) = session().await;
    s.command("POST",&["url"],json!({"url":"data:text/html,<meta http-equiv=Content-Security-Policy content=\"script-src 'none'\"><body>"})).await?;
    let result = s
        .command(
            "POST",
            &["execute", "sync"],
            json!({"script":"return arguments[0]+1","args":[41]}),
        )
        .await?;
    assert_eq!(result, 42);
    let e = s
        .command(
            "POST",
            &["execute", "sync"],
            json!({"script":"let a={};a.a=a;return a","args":[]}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.0, "javascript error");
    assert!(e.1.contains("cyclic"));
    Ok(())
}
#[test]
fn loopback_only_json_post() {
    let mut headers = axum::http::HeaderMap::new();
    for bad in [
        "example.org",
        "localhost.attacker.test:4444",
        "127.0.0.1@example.org",
    ] {
        headers.insert("host", bad.parse().unwrap());
        assert_eq!(
            crate::authorize(&Method::GET, &headers, &[]),
            Err(StatusCode::FORBIDDEN)
        );
    }
    headers.insert("host", "LOCALHOST:4444".parse().unwrap());
    assert!(crate::authorize(&Method::POST, &headers, &[]).is_ok());
    headers.insert("host", "[::1]:4444".parse().unwrap());
    assert!(crate::authorize(&Method::POST, &headers, &[]).is_ok());
    headers.insert("content-type", "text/plain".parse().unwrap());
    assert_eq!(
        crate::authorize(&Method::POST, &headers, &[]),
        Err(StatusCode::UNSUPPORTED_MEDIA_TYPE)
    );
    headers.insert(
        "content-type",
        "application/json; charset=utf-8".parse().unwrap(),
    );
    assert!(crate::authorize(&Method::POST, &headers, &[]).is_ok());
    headers.insert("origin", "null".parse().unwrap());
    assert!(crate::authorize(&Method::POST, &headers, &[]).is_err());
}
#[tokio::test]
#[ignore = "requires Chromium"]
async fn large_file_through_axum() -> Result<()> {
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::{Cursor, Write};
    use tower::ServiceExt;
    let pool = browser::Pool::with_script(1, None, DOM).await?;
    let app = crate::application(pool, Default::default());
    let post = |path: String, body: Value| {
        let service = app.clone();
        async move {
            let req = Request::post(path)
                .header("host", "127.0.0.1:4444")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            let res = service.oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let data = to_bytes(res.into_body(), 4096).await.unwrap();
            serde_json::from_slice::<Value>(&data).unwrap()["value"].clone()
        }
    };
    let session = post(
        "/session".into(),
        json!({"capabilities":{"alwaysMatch":{}}}),
    )
    .await;
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file(
        "large.bin",
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
    )
    .unwrap();
    zip.write_all(&vec![1; 3 << 20]).unwrap();
    let file = STANDARD.encode(zip.finish().unwrap().into_inner());
    let path = post(
        format!("/session/{}/se/file", text(&session["sessionId"])?),
        json!({"file":file}),
    )
    .await;
    assert_eq!(std::fs::metadata(text(&path)?).unwrap().len(), 3 << 20);
    Ok(())
}
#[tokio::test]
#[ignore = "requires Chromium"]
async fn url_does_not_wait_for_ready_state_and_webauthn_preserves_errors() -> Result<()> {
    let (_server, mut s) = session().await;
    s.command("POST",&["execute","sync"],json!({"script":"Object.defineProperty(document,'readyState',{value:'loading'})","args":[]})).await?;
    s.set_timeouts(&json!({"pageLoad":500}))?;
    assert_eq!(s.command("GET", &["url"], json!({})).await?, "about:blank");
    let e = s
        .command(
            "GET",
            &[
                "webauthn",
                "authenticator",
                "00000000-0000-0000-0000-000000000000",
                "credentials",
            ],
            json!({}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.0, "unknown error");
    assert!(e.1.contains("WebAuthn.getCredentials"));
    Ok(())
}

#[tokio::test]
#[ignore = "requires Chromium"]
async fn contact_devices_emit_native_pointer_types() -> Result<()> {
    let (_server, mut s) = session().await;
    s.command(
        "POST",
        &["execute", "sync"],
        json!({"args":[],"script":"window.events=[];onpointerdown=e=>events.push(e.pointerType)"}),
    )
    .await?;
    for device in ["pen", "touch"] {
        s.command("POST",&["actions"],json!({"actions":[{"type":"pointer","id":device,"parameters":{"pointerType":device},"actions":[{"type":"pointerMove","x":50,"y":50},{"type":"pointerDown","button":0},{"type":"pointerUp","button":0}]}]})).await?;
    }
    let result = s
        .command(
            "POST",
            &["execute", "sync"],
            json!({"args":[],"script":"return events"}),
        )
        .await?;
    assert_eq!(result, json!(["pen", "touch"]));
    Ok(())
}

#[test]
fn unsafe_options_rejected_before_matching() {
    for options in [
        json!({"args":["--lang=en\r"]}),
        json!({"args":["--user-agent=x\n"]}),
        json!({"mobileEmulation":{"deviceMetrics":{"width":16385,"height":5}}}),
        json!({"mobileEmulation":{"deviceMetrics":{"width":1,"height":5,"pixelRatio":17}}}),
        json!({"prefs":{"download.default_directory":"/tmp"}}),
        json!({"unknown":true}),
    ] {
        assert!(
            capabilities::select(
                &json!({"alwaysMatch":{"goog:chromeOptions":options}}),
                "151"
            )
            .is_err(),
            "{options}"
        );
    }
}
#[test]
fn options_fallback() {
    let result=capabilities::select(&json!({"firstMatch":[{"goog:chromeOptions":{"args":["--unsupported"]}},{"browserName":"chrome"}]}),"151").unwrap();
    assert_eq!(result["browserName"], "chrome");
}

#[test]
// @provenance verification: examples
// @provenance rule: rule_mw_webdriver_context
fn packed_rejects_bidi_before_allocation() {
    let caps = json!({"alwaysMatch":{"webSocketUrl":true}});
    assert!(capabilities::select_for(&caps, "151", None, true).is_err());
    assert!(capabilities::select_for(&caps, "151", None, false).is_ok());
    let fallback = json!({"firstMatch":[{"webSocketUrl":true},{"webSocketUrl":false}]});
    assert_eq!(
        capabilities::select_for(&fallback, "151", None, true)
            .unwrap()
            .0["webSocketUrl"],
        false
    );
}

#[test]
fn packed_options_fail_before_allocation() {
    let temp = tempfile::tempdir().unwrap();
    for request in [
        json!({"proxy":{"proxyType":"direct"}}),
        json!({"acceptInsecureCerts":true}),
        json!({"goog:chromeOptions":{"prefs":{"download.default_directory":temp.path()}}}),
    ] {
        assert!(capabilities::select_for(
            &json!({"alwaysMatch":request}),
            "151",
            Some(temp.path()),
            true
        )
        .is_err());
    }
}
#[test]
fn manual_proxy_is_bound_to_context() {
    let params=capabilities::context(&json!({"proxyType":"manual","httpProxy":"proxy.test:80","sslProxy":"proxy.test:443","noProxy":["internal.test","localhost"]})).unwrap();
    assert_eq!(
        params.proxy_server.as_deref(),
        Some("http=proxy.test:80;https=proxy.test:443")
    );
    assert_eq!(params.bypass, "internal.test;localhost");
}
#[test]
fn allowed_hosts_do_not_bypass_origin_or_media_policy() {
    let hosts = vec!["grid.test".to_owned()];
    let mut headers = axum::http::HeaderMap::new();
    headers.insert("host", "grid.test:4444".parse().unwrap());
    assert!(crate::authorize(&Method::POST, &headers, &hosts).is_ok());
    for content in [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
    ] {
        headers.insert("content-type", content.parse().unwrap());
        assert_eq!(
            crate::authorize(&Method::POST, &headers, &hosts),
            Err(StatusCode::UNSUPPORTED_MEDIA_TYPE)
        );
    }
    headers.insert("origin", "https://grid.test".parse().unwrap());
    assert_eq!(
        crate::authorize(&Method::GET, &headers, &hosts),
        Err(StatusCode::FORBIDDEN)
    );
}

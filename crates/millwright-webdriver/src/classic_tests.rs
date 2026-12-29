use super::*;

#[test]
fn capability_candidates_are_validated_before_matching() {
    for caps in [
        json!({"firstMatch":[]}),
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
    refs.result("one", &[1], &json!({"issued":[["a",false],["b",true]]}))
        .unwrap();
    for (id, unknown, stale) in [
        ("a", "no such element", "stale element reference"),
        ("b", "no such shadow root", "detached shadow root"),
    ] {
        let missing = json!({"error":unknown,"missing":id});
        assert_eq!(refs.result("two", &[1], &missing).unwrap_err().0, unknown);
        assert_eq!(refs.result("one", &[], &missing).unwrap_err().0, unknown);
        assert_eq!(refs.result("one", &[1], &missing).unwrap_err().0, stale);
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
    let pool = browser::Pool::with_options(1, None).await.unwrap();
    let session = Session::new(pool.take().await.unwrap());
    (
        Arc::new(Server {
            pool,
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

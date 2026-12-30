use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};
use tokio_tungstenite::tungstenite;

#[test]
fn cli_validation_precedes_port_reservation() {
    let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
    for args in [
        vec!["--help"],
        vec!["--unknown"],
        vec!["--port=invalid"],
        vec!["--host=0.0.0.0"],
        vec!["--allowed-hosts="],
        vec!["--download-root=/dev/null"],
        vec!["--pack-renderers"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_millwright-webdriver"))
            .env("PORT", occupied.local_addr().unwrap().port().to_string())
            .args(&args)
            .output()
            .unwrap();
        assert_eq!(output.status.success(), args[0] == "--help", "{args:?}");
        assert!(!String::from_utf8_lossy(&output.stderr).contains("Address already in use"));
    }
}

#[test]
fn selenium_status_is_ready_after_devtools_handshake() {
    let devtools = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = devtools.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let chrome = dir.path().join("chrome");
    fs::write(
        &chrome,
        format!("#!/bin/sh\necho 'DevTools listening on ws://{addr}/browser' >&2\nread -r line\n"),
    )
    .unwrap();
    fs::set_permissions(&chrome, fs::Permissions::from_mode(0o700)).unwrap();
    let mut driver = Command::new(env!("CARGO_BIN_EXE_millwright-webdriver"))
        .env("MW_REAL_CHROME", chrome)
        .args(["--port=0", "--host=127.0.0.1"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let cdp = std::thread::spawn(move || {
        let mut ws = tungstenite::accept(devtools.accept().unwrap().0).unwrap();
        for method in ["Target.setDiscoverTargets", "Browser.getVersion"] {
            let msg = ws.read().unwrap();
            let request: serde_json::Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            assert_eq!(request["method"], method);
            let reply = serde_json::json!({"id":request["id"],"result":{"product":"Chrome/151"}});
            ws.send(tungstenite::Message::text(reply.to_string()))
                .unwrap();
        }
        ws
    });
    let mut url = String::new();
    BufReader::new(driver.stdout.take().unwrap())
        .read_line(&mut url)
        .unwrap();
    let mut client = TcpStream::connect(url.trim().strip_prefix("http://").unwrap()).unwrap();
    let _ws = cdp.join().unwrap();
    client
        .write_all(b"GET /status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut response = String::new();
    client.read_to_string(&mut response).unwrap();
    driver.kill().unwrap();
    driver.wait().unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with("HTTP/1.1 200 "));
    let status: serde_json::Value = serde_json::from_str(body).unwrap();
    assert_eq!(status["value"]["ready"], true);
}

#[test]
fn selenium_cannot_connect_before_chrome_starts() {
    let dir = tempfile::tempdir().unwrap();
    let chrome = dir.path().join("chrome");
    fs::write(&chrome, "#!/bin/sh\necho starting >&2\nread -r line\n").unwrap();
    fs::set_permissions(&chrome, fs::Permissions::from_mode(0o700)).unwrap();
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let mut driver = Command::new(env!("CARGO_BIN_EXE_millwright-webdriver"))
        .env("MW_REAL_CHROME", chrome)
        .env("PORT", addr.port().to_string())
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(driver.stderr.take().unwrap());
    let mut line = String::new();
    stderr.read_line(&mut line).unwrap();
    let probe = TcpStream::connect(addr);
    assert!(!driver.wait().unwrap().success());
    assert_eq!(line.trim(), "starting");
    assert_eq!(
        probe.unwrap_err().kind(),
        std::io::ErrorKind::ConnectionRefused
    );
}

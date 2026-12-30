use std::{
    fs,
    io::{BufRead, BufReader},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};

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

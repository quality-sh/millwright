use super::{decode, encode, BrowserBeginFrameScheduler};
use anyhow::{bail, ensure, Result};
use serde_json::{json, Value};
use std::{
    env,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    path::PathBuf,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{unix::pipe, UnixStream},
    process::{Child, Command},
    sync::mpsc,
    time,
};

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Json,
    Cbor,
}

fn flags(args: impl IntoIterator<Item = String>, format: Format) -> Vec<String> {
    let mut args: Vec<_> = args
        .into_iter()
        .filter(|a| a.split('=').next() != Some("--remote-debugging-pipe"))
        .collect();
    for (name, sep) in [
        ("--disable-features=", ","),
        ("--js-flags=", " "),
        ("--blink-settings=", ","),
    ] {
        let mut items = indexmap::IndexMap::new();
        args.retain(|arg| {
            if let Some(value) = arg.strip_prefix(name) {
                for item in value.split(sep).filter(|s| !s.is_empty()) {
                    items.insert(item.split('=').next().unwrap().to_owned(), item.to_owned());
                }
                false
            } else {
                true
            }
        });
        if !items.is_empty() {
            args.push(format!(
                "{name}{}",
                items.into_values().collect::<Vec<_>>().join(sep)
            ))
        }
    }
    for flag in [
        "--enable-begin-frame-control",
        "--run-all-compositor-stages-before-draw",
        "--disable-threaded-animation",
        match format {
            Format::Cbor => "--remote-debugging-pipe=cbor",
            Format::Json => "--remote-debugging-pipe",
        },
    ] {
        if !args.iter().any(|s| s == flag) {
            args.push(flag.into());
        }
    }
    args
}
fn chrome() -> Result<PathBuf> {
    for var in ["MW_REAL_CHROME", "CHROME_BIN"] {
        if let Some(path) = env::var_os(var) {
            return Ok(path.into());
        }
    }
    let cache = env::var_os("PLAYWRIGHT_BROWSERS_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".cache/ms-playwright")
        });
    let mut paths: Vec<_> = std::fs::read_dir(cache)
        .into_iter()
        .flatten()
        .flatten()
        .map(|p| {
            p.path()
                .join("chrome-headless-shell-linux64/chrome-headless-shell")
        })
        .filter(|p| p.is_file())
        .collect();
    paths.sort();
    Ok(paths
        .pop()
        .unwrap_or_else(|| "chrome-headless-shell".into()))
}
fn spawn(format: Format) -> Result<(Child, UnixStream)> {
    let (parent, child) = std::os::unix::net::UnixStream::pair()?;
    parent.set_nonblocking(true)?;
    let fd = child.as_raw_fd();
    let mut cmd = Command::new(chrome()?);
    cmd.args(flags(env::args().skip(1), format))
        .kill_on_drop(true);
    let pid = std::process::id();
    // Only async-signal-safe syscalls between fork and exec. Check the parent
    // after installing the signal to cover death between fork and prctl.
    unsafe {
        cmd.pre_exec(move || {
            #[cfg(target_os = "linux")]
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0
                || libc::getppid() != pid as i32
            {
                return Err(std::io::Error::last_os_error());
            }
            for dest in [3, 4] {
                if libc::dup2(fd, dest) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok((cmd.spawn()?, UnixStream::from_std(parent)?))
}

const MAX: usize = 256 * 1024 * 1024;
async fn read<R: AsyncRead + Unpin>(reader: &mut BufReader<R>, format: Format) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    if format == Format::Json {
        (&mut *reader)
            .take(MAX as u64)
            .read_until(0, &mut buf)
            .await?;
        ensure!(buf.pop() == Some(0), "CDP pipe closed or oversized frame");
    } else {
        let mut header = [0; 7];
        reader.read_exact(&mut header).await?;
        ensure!(header[..3] == [0xd8, 24, 0x5a], "invalid CRDTP envelope");
        let size = u32::from_be_bytes(header[3..].try_into()?) as usize;
        ensure!(size <= MAX, "oversized CDP frame");
        buf.extend(header);
        buf.resize(size + 7, 0);
        reader.read_exact(&mut buf[7..]).await?;
    }
    Ok(buf)
}
fn frames<R: AsyncRead + Unpin + Send + 'static>(
    reader: BufReader<R>,
    format: Format,
) -> mpsc::Receiver<Result<Vec<u8>>> {
    let (tx, rx) = mpsc::channel(32);
    tokio::spawn(async move {
        let mut r = reader;
        loop {
            let frame = read(&mut r, format).await;
            let done = frame.is_err();
            if tx.send(frame).await.is_err() || done {
                break;
            }
        }
    });
    rx
}
async fn send(w: &mut (impl AsyncWrite + Unpin), format: Format, msg: &Value) -> Result<()> {
    let buf = match format {
        Format::Cbor => encode(msg)?,
        Format::Json => {
            let mut bytes = serde_json::to_vec(msg)?;
            bytes.push(0);
            bytes
        }
    };
    w.write_all(&buf).await?;
    Ok(())
}
async fn connect(format: Format) -> Result<(Child, BufReader<UnixStream>)> {
    let (child, stream) = spawn(format)?;
    let mut io = BufReader::new(stream);
    send(
        io.get_mut(),
        format,
        &json!({"id":-2000000000,"method":"Browser.getVersion"}),
    )
    .await?;
    let frame = time::timeout(Duration::from_secs(5), read(&mut io, format)).await??;
    let reply = match format {
        Format::Cbor => decode(&frame)?,
        Format::Json => serde_json::from_slice(&frame)?,
    };
    ensure!(reply["result"]["product"].is_string(), "CDP probe failed");
    Ok((child, io))
}

pub async fn run() -> Result<()> {
    let factor = env::var("MW_TIMEWARP_FACTOR")
        .ok()
        .map(|s| s.parse::<f64>())
        .transpose()?;
    ensure!(
        factor.is_none_or(|n| n.is_finite() && n > 0.),
        "invalid timewarp factor"
    );
    let mut format = match env::var("MW_PIPE_FORMAT").as_deref() {
        Ok("json") => Format::Json,
        Ok("cbor") | Err(_) => Format::Cbor,
        _ => bail!("expected cbor or json"),
    };
    // Playwright transfers ownership of both pipe endpoints to the executable.
    for fd in [3, 4] {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        ensure!(flags >= 0, "missing Playwright pipe");
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } >= 0,
            "cannot enable nonblocking I/O"
        );
    }
    // Node may pass a socket pair rather than FIFO descriptors.
    let input = pipe::Receiver::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(3) })?;
    let mut out = pipe::Sender::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(4) })?;
    let (mut child, io) = match connect(format).await {
        Err(e) if format == Format::Cbor && env::var_os("MW_REQUIRE_CBOR").is_none() => {
            eprintln!("CBOR unavailable: {e}; retrying JSON");
            format = Format::Json;
            connect(format).await?
        }
        result => result?,
    };
    eprintln!(
        "mw-cdp-shim: pipe={} pid={}",
        if format == Format::Cbor {
            "cbor"
        } else {
            "json"
        },
        child.id().unwrap()
    );
    let (r, mut w) = tokio::io::split(io);
    let mut from_chrome = frames(BufReader::new(r), format);
    let mut from_pw = frames(BufReader::new(input), Format::Json);
    let mut scheduler = BrowserBeginFrameScheduler::default();
    let mut clock = time::interval(Duration::from_millis(16));
    clock.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = child.wait() => break,
            _ = clock.tick(), if scheduler.active() => scheduler.tick(),
            cmd = from_pw.recv() => {
                let Some(Ok(mut bytes)) = cmd else { break };
                if format == Format::Json && memchr::memmem::find(&bytes,b"sessionId").is_none() {
                    bytes.push(0);
                    w.write_all(&bytes).await?;
                    continue;
                }
                if let Some(cmd) = scheduler.queue(serde_json::from_slice(&bytes)?) {
                    send(&mut w,format,&cmd).await?;
                }
            }
            msg = from_chrome.recv() => {
                let Some(Ok(mut bytes)) = msg else { break };
                if format == Format::Json && !needs_inspection(&bytes) {
                    bytes.push(0);
                    out.write_all(&bytes).await?;
                    continue;
                }
                let v = match format {
                    Format::Cbor => decode(&bytes)?,
                    Format::Json => serde_json::from_slice(&bytes)?,
                };
                if let Some(n) = v["id"].as_i64().filter(|n| *n <= -1000000) {
                    scheduler.complete(n);
                } else {
                    if let Some(sid) = scheduler.event(&v) {
                        for (method,params) in setup_commands(factor) {
                            let message = json!({"sessionId":sid,"id":scheduler.id(),"method":method,"params":params});
                            send(&mut w,format,&message).await?;
                        }
                    }
                    send(&mut out,Format::Json,&v).await?;
                }
            }
        }
        while let Some(cmd) = scheduler.next() {
            send(&mut w, format, &cmd).await?;
        }
    }
    let _ = child.kill().await;
    Ok(())
}
#[test]
fn merge_keeps_distinct_switches_and_last_setting() {
    let args = flags(
        [
            "--disable-features=A,B",
            "--js-flags=--jitless",
            "--blink-settings=a=1,b=2",
            "--disable-features=B,C",
            "--blink-settings=a=3",
            "--js-flags=--no-lazy",
        ]
        .map(String::from),
        Format::Cbor,
    );
    for expected in [
        "--disable-features=A,B,C",
        "--js-flags=--jitless --no-lazy",
        "--blink-settings=a=3,b=2",
    ] {
        assert!(args.iter().any(|s| s == expected));
    }
}

fn needs_inspection(bytes: &[u8]) -> bool {
    [
        b"\"id\"".as_slice(),
        b"Target.",
        b"Network.",
        b"Page.",
        b"Animation.",
    ]
    .iter()
    .any(|key| memchr::memmem::find(bytes, key).is_some())
}
fn setup_commands(factor: Option<f64>) -> Vec<(&'static str, Value)> {
    let mut setup = vec![("Animation.enable", json!({}))];
    if let Some(n) = factor {
        setup.push(("Animation.setPlaybackRate", json!({"playbackRate":n})));
        let source = include_str!("timewarp.js").replace("FACTOR", &n.to_string());
        setup.push((
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source":source}),
        ));
    }
    setup
}

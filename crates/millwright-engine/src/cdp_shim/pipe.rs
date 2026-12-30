use super::codec::transcode;
use super::{decode, encode, BrowserBeginFrameScheduler};
use crate::process;
use anyhow::{bail, ensure, Result};
use serde_json::{json, Value};
use std::{
    env,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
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

fn frame_control(args: &[String]) -> bool {
    !args.iter().any(|arg| {
        let (name, value) = arg.split_once('=').unwrap_or((arg, ""));
        matches!(
            name,
            "--site-per-process" | "--isolate-origins" | "--strict-origin-isolation"
        ) || (name == "--enable-features"
            && value.split(',').any(|feature| {
                matches!(
                    feature.split(['<', ':']).next(),
                    Some("SitePerProcess" | "IsolateOrigins" | "StrictOriginIsolation")
                )
            }))
    })
}
fn flags(args: impl IntoIterator<Item = String>, format: Format, controlled: bool) -> Vec<String> {
    let mut args: Vec<_> = args
        .into_iter()
        .filter(|a| a.split('=').next() != Some("--remote-debugging-pipe"))
        .collect();
    args.retain(|a| a.split('=').next() != Some("--enable-begin-frame-control"));
    if controlled {
        args.push("--enable-begin-frame-control".into());
        for flag in [
            "--run-all-compositor-stages-before-draw",
            "--disable-threaded-animation",
        ] {
            if !args.iter().any(|s| s == flag) {
                args.push(flag.into());
            }
        }
    }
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
    args.push(match format {
        Format::Cbor => "--remote-debugging-pipe=cbor".into(),
        Format::Json => "--remote-debugging-pipe".into(),
    });
    args
}
fn spawn(format: Format, controlled: bool) -> Result<(Child, UnixStream)> {
    let (parent, child) = std::os::unix::net::UnixStream::pair()?;
    parent.set_nonblocking(true)?;
    let fd = child.as_raw_fd();
    let mut cmd = Command::new(process::chrome());
    cmd.args(flags(env::args().skip(1), format, controlled))
        .kill_on_drop(true);
    process::isolate(&mut cmd);
    unsafe {
        cmd.pre_exec(move || {
            for dest in [3, 4] {
                if libc::dup2(fd, dest) < 0 || libc::fcntl(dest, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let parent = UnixStream::from_std(parent)?;
    Ok((cmd.spawn()?, parent))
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
async fn connect(format: Format, controlled: bool) -> Result<(Child, UnixStream)> {
    let (mut child, stream) = spawn(format, controlled)?;
    match probe(stream, format).await {
        Ok(stream) => Ok((child, stream)),
        Err(e) => {
            stop(&mut child).await;
            Err(e)
        }
    }
}
async fn stop(child: &mut Child) {
    if let Some(pid) = child.id() {
        process::kill_group(pid);
        let _ = child.kill().await;
    }
    let _ = child.wait().await;
}
async fn probe(stream: UnixStream, format: Format) -> Result<UnixStream> {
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
    ensure!(
        io.buffer().is_empty(),
        "unexpected CDP traffic during version probe"
    );
    Ok(io.into_inner())
}

// @provenance rule: rule_mw_shim_cbor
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
    for fd in [3, 4] {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        ensure!(flags >= 0, "missing Playwright pipe");
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } >= 0,
            "cannot enable nonblocking I/O"
        );
    }
    let input = pipe::Receiver::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(3) })?;
    let out = pipe::Sender::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(4) })?;
    let controlled = env::var_os("MW_NO_LAZY_PAINT").is_none()
        && frame_control(&env::args().skip(1).collect::<Vec<_>>());
    let (mut child, io) = match connect(format, controlled).await {
        Err(e) if format == Format::Cbor && env::var_os("MW_REQUIRE_CBOR").is_none() => {
            eprintln!("CBOR unavailable: {e}; retrying JSON");
            format = Format::Json;
            connect(format, controlled).await?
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
    let pid = child.id().unwrap();
    let result = relay(&mut child, io, input, out, format, factor, controlled).await;
    process::kill_group(pid);
    stop(&mut child).await;
    result
}
fn writer(
    mut w: impl AsyncWrite + Unpin + Send + 'static,
) -> (
    mpsc::Sender<Vec<u8>>,
    tokio::task::JoinHandle<std::io::Result<()>>,
) {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    let task = tokio::spawn(async move {
        while let Some(buf) = rx.recv().await {
            w.write_all(&buf).await?;
        }
        Ok(())
    });
    (tx, task)
}
async fn enqueue(tx: &mpsc::Sender<Vec<u8>>, bytes: Vec<u8>) -> Result<()> {
    time::timeout(Duration::from_secs(5), tx.send(bytes)).await??;
    Ok(())
}
async fn command(tx: &mpsc::Sender<Vec<u8>>, format: Format, value: &Value) -> Result<()> {
    let buf = match format {
        Format::Cbor => encode(value)?,
        Format::Json => {
            let mut bytes = serde_json::to_vec(value)?;
            bytes.push(0);
            bytes
        }
    };
    enqueue(tx, buf).await
}
async fn relay(
    child: &mut Child,
    io: UnixStream,
    input: pipe::Receiver,
    out: pipe::Sender,
    format: Format,
    factor: Option<f64>,
    controlled: bool,
) -> Result<()> {
    let (r, w) = io.into_split();
    let (w, mut chrome_writer) = writer(w);
    let (out, mut pw_writer) = writer(out);
    let mut from_chrome = frames(BufReader::new(r), format);
    let mut from_pw = frames(BufReader::new(input), Format::Json);
    let exit = child.wait();
    tokio::pin!(exit);
    let mut scheduler = BrowserBeginFrameScheduler::default();
    let mut clock = time::interval(Duration::from_millis(16));
    clock.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = &mut exit => break,
            result=&mut chrome_writer=>{result??;break},
            result=&mut pw_writer=>{result??;break},
            _ = clock.tick(), if controlled && scheduler.active() => scheduler.tick(),
            cmd = from_pw.recv() => {
                let Some(Ok(mut bytes)) = cmd else { break };
                if format == Format::Json && (!controlled || memchr::memmem::find(&bytes,b"sessionId").is_none()) {
                    bytes.push(0);
                    enqueue(&w,bytes).await?;
                    continue;
                }
                let cmd = serde_json::from_slice(&bytes)?;
                if let Some(cmd) = if controlled { scheduler.queue(cmd) } else { Some(cmd) } {
                    if format==Format::Json { bytes.push(0); enqueue(&w,bytes).await?; } else {command(&w,format,&cmd).await?;}
                }
            }
            msg = from_chrome.recv() => {
                let Some(Ok(mut bytes)) = msg else { break };
                if format == Format::Cbor {
                    let Some(json) = transcode(&bytes)? else {continue};
                    bytes = json;
                }
                if (!controlled && factor.is_none()) || forward_reply(&mut scheduler, &bytes, &w, format, factor).await? {
                    bytes.push(0);
                    enqueue(&out,bytes).await?;
                }
            }
        }
        while let Some(cmd) = scheduler.next() {
            command(&w, format, &cmd).await?;
        }
    }
    Ok(())
}
async fn forward_reply(
    scheduler: &mut BrowserBeginFrameScheduler,
    bytes: &[u8],
    writer: &mpsc::Sender<Vec<u8>>,
    format: Format,
    factor: Option<f64>,
) -> Result<bool> {
    if let Some(id) = reply_id(bytes) {
        scheduler.reply(
            id,
            id <= -1000000 && memchr::memmem::find(bytes, b"Another frame is pending").is_some(),
        );
        return Ok(id > -1000000);
    }
    if needs_inspection(bytes) {
        let Ok(event) = serde_json::from_slice::<Value>(bytes) else {
            return Ok(true);
        };
        if let Some(id) = event["id"].as_i64() {
            scheduler.event(&event);
            return Ok(id > -1000000);
        }
        if let Some(sid) = scheduler.event(&event) {
            for (method, params) in setup_commands(factor) {
                let message =
                    json!({"sessionId":sid,"id":scheduler.id(),"method":method,"params":params});
                command(writer, format, &message).await?;
            }
        }
    }
    Ok(true)
}
#[test]
fn isolation_keeps_native_pipe_without_frame_control() {
    for flag in [
        "--site-per-process",
        "--isolate-origins=https://example.org",
        "--enable-features=SitePerProcess",
    ] {
        let raw = [flag, "--enable-begin-frame-control"].map(String::from);
        let controlled = frame_control(&raw);
        let args = flags(raw, Format::Cbor, controlled);
        assert!(args.iter().any(|a| a == flag));
        assert!(args.iter().any(|a| a == "--remote-debugging-pipe=cbor"));
        assert!(!args.iter().any(|a| a == "--enable-begin-frame-control"));
        assert!(!args.iter().any(|a| a == "--disable-threaded-animation"));
    }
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
        true,
    );
    for expected in [
        "--disable-features=A,B,C",
        "--js-flags=--jitless --no-lazy",
        "--blink-settings=a=3,b=2",
    ] {
        assert!(args.iter().any(|s| s == expected));
    }
}

fn reply_id(bytes: &[u8]) -> Option<i64> {
    let rest = bytes.strip_prefix(br#"{"id":"#)?;
    let end = memchr::memchr2(b',', b'}', rest)?;
    std::str::from_utf8(&rest[..end]).ok()?.trim().parse().ok()
}
fn needs_inspection(bytes: &[u8]) -> bool {
    if reply_id(bytes).is_some() {
        return false;
    }
    let Some(method) = bytes.strip_prefix(br#"{"method":""#) else {
        return true;
    };
    [b"Target.".as_slice(), b"Network.", b"Page.", b"Animation."]
        .iter()
        .any(|key| method.starts_with(key))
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

#[test]
fn large_replies_and_unrelated_events_skip_json_materialization() {
    assert!(!needs_inspection(
        br#"{"method":"Runtime.consoleAPICalled","params":{"args":[{"id":2}]}}"#
    ));
    assert!(!needs_inspection(
        br#"{"id":23,"result":{"data":"Page.captureScreenshot"}}"#
    ));
}

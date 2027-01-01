use super::codec::{escaped_command, scheduler_view, transcode};
use super::events::{Events, ExitCause};
use super::paint::Command as Scheduled;
use super::{decode, encode, BrowserBeginFrameScheduler};
use crate::process;
use anyhow::{bail, ensure, Result};
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    env,
    io::ErrorKind,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::{unix::pipe, UnixStream},
    process::{Child, Command},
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
    cmd.env_remove("MW_BROWSER_EVENTS");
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
fn frames(
    reader: impl AsyncRead + Unpin,
    format: Format,
) -> impl stream::Stream<Item = Result<Vec<u8>>> {
    stream::try_unfold(BufReader::new(reader), move |mut reader| async move {
        match reader.fill_buf().await {
            Ok([]) => return Ok(None),
            Err(e) if e.kind() == ErrorKind::ConnectionReset => return Ok(None),
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        let frame = read(&mut reader, format).await?;
        Ok(Some((frame, reader)))
    })
}
fn command(format: Format, msg: &Value) -> Result<Vec<u8>> {
    Ok(match format {
        Format::Cbor => encode(msg)?,
        Format::Json => {
            let mut bytes = serde_json::to_vec(msg)?;
            bytes.push(0);
            bytes
        }
    })
}
fn incoming(format: Format, mut bytes: Vec<u8>) -> Result<Scheduled> {
    let (message, wire) = match serde_json::from_slice(&bytes) {
        Ok(value) => (value, None),
        Err(error) => {
            let view = scheduler_view(&bytes).map_err(|_| error)?;
            let wire = (format == Format::Cbor)
                .then(|| escaped_command(&bytes))
                .transpose()?;
            (view, wire)
        }
    };
    if format == Format::Json {
        bytes.push(0);
        return Ok(Scheduled {
            message,
            wire: Some(bytes),
        });
    }
    Ok(Scheduled { message, wire })
}
fn outgoing(format: Format, cmd: Scheduled) -> Result<Vec<u8>> {
    match cmd.wire {
        Some(bytes) => Ok(bytes),
        None => command(format, &cmd.message),
    }
}
async fn send(w: &mut (impl AsyncWrite + Unpin), format: Format, msg: &Value) -> Result<()> {
    w.write_all(&command(format, msg)?).await?;
    Ok(())
}
async fn connect(format: Format, controlled: bool) -> Result<(Child, UnixStream)> {
    let (mut child, stream) = spawn(format, controlled)?;
    match probe(stream, format).await {
        Ok(stream) => Ok((child, stream)),
        Err(e) => {
            let _ = stop(&mut child).await;
            Err(e)
        }
    }
}
async fn stop(child: &mut Child) -> std::io::Result<std::process::ExitStatus> {
    if let Some(pid) = child.id() {
        process::kill_group(pid);
        let _ = child.start_kill();
    }
    child.wait().await
}
async fn probe(stream: UnixStream, format: Format) -> Result<UnixStream> {
    let mut io = BufReader::new(stream);
    send(
        io.get_mut(),
        format,
        &json!({"id":-2000000000,"method":"Browser.getVersion"}),
    )
    .await?;
    let frame = time::timeout(Duration::from_secs(15), read(&mut io, format)).await??;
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
    let mut input = pipe::Receiver::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(3) })?;
    let mut out = pipe::Sender::from_owned_fd_unchecked(unsafe { OwnedFd::from_raw_fd(4) })?;
    let controlled = env::var("MW_LAZY_PAINT").as_deref() == Ok("1")
        && env::var_os("MW_NO_LAZY_PAINT").is_none()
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
    let events = Events::start(pid);
    let (result, status, cause) = tokio::select! {
        status = child.wait() => (Ok(()), status, ExitCause::ChildExit),
        result = relay_streams(io, &mut input, &mut out, format, factor, controlled, HIGH_WATER) =>
            match result {
                Ok(Closed::Chrome) => match time::timeout(Duration::from_secs(2), child.wait()).await {
                    Ok(status) => (Ok(()), status, ExitCause::ChromeEof),
                    Err(_) => (Ok(()), stop(&mut child).await, ExitCause::ChromeExitTimeout),
                },
                Ok(Closed::Playwright) => (Ok(()), stop(&mut child).await, ExitCause::PlaywrightEof),
                Err(error) => (Err(error), stop(&mut child).await, ExitCause::RelayError),
            },
    };
    if matches!(cause, ExitCause::ChildExit | ExitCause::ChromeEof) {
        process::kill_group(pid);
    }
    if let Err(e) = &result {
        eprintln!("mw-cdp-shim: relay exited: {e:#}");
    }
    let status = status?;
    if let Some(events) = events {
        events.exit(status, cause);
    }
    result
}
const HIGH_WATER: usize = 128 * 1024 * 1024;

#[derive(Default)]
struct Outbox {
    queued: VecDeque<Bytes>,
    bytes: usize,
}
impl Outbox {
    fn push(&mut self, frame: Vec<u8>) {
        self.bytes += frame.len();
        self.queued.push_back(frame.into());
    }

    async fn write_some(&mut self, writer: &mut (impl AsyncWrite + Unpin)) -> std::io::Result<()> {
        if let Some(frame) = self.queued.front_mut() {
            let written = match writer.write_buf(frame).await {
                Err(e) if e.kind() == ErrorKind::Interrupted => return Ok(()),
                result => result?,
            };
            if written == 0 {
                return Err(ErrorKind::WriteZero.into());
            }
            self.bytes -= written;
            if frame.is_empty() {
                self.queued.pop_front();
            }
        }
        Ok(())
    }
}
#[derive(Debug, Clone, Copy)]
enum Closed {
    Chrome,
    Playwright,
}

async fn relay_streams(
    io: UnixStream,
    input: impl AsyncRead + Unpin,
    mut out: impl AsyncWrite + Unpin,
    format: Format,
    factor: Option<f64>,
    controlled: bool,
    high_water: usize,
) -> Result<Closed> {
    let (r, mut w) = io.into_split();
    let mut to_chrome = Outbox::default();
    let mut to_pw = Outbox::default();
    let from_chrome = frames(r, format);
    let from_pw = frames(input, Format::Json);
    tokio::pin!(from_chrome, from_pw);
    let mut scheduler = BrowserBeginFrameScheduler::default();
    let mut clock = time::interval(Duration::from_millis(16));
    clock.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let mut closing = None;
    let mut chrome_write_closed = false;
    loop {
        if let Some(side) = closing.filter(|_| to_pw.bytes == 0) {
            return Ok(side);
        }
        let both_saturated = to_chrome.bytes >= high_water && to_pw.bytes >= high_water;
        let can_send = closing.is_none() && !chrome_write_closed;
        tokio::select! {
            result = to_chrome.write_some(&mut w), if can_send && to_chrome.bytes != 0 => {
                match result {
                    Err(e) if matches!(e.kind(), ErrorKind::BrokenPipe | ErrorKind::ConnectionReset) => {
                        chrome_write_closed = true;
                        to_chrome = Outbox::default();
                    }
                    result => result?,
                }
                continue;
            }
            result = to_pw.write_some(&mut out), if to_pw.bytes != 0 => { result?; continue; }
            _ = clock.tick(), if can_send && controlled && scheduler.active() => scheduler.tick(),
            cmd = from_pw.next(), if can_send && (to_chrome.bytes < high_water || both_saturated) => {
                let Some(mut bytes) = cmd.transpose()? else { closing = Some(Closed::Playwright); continue };
                if format == Format::Json && (!controlled || memchr::memmem::find(&bytes,b"sessionId").is_none()) {
                    bytes.push(0);
                    to_chrome.push(bytes);
                    continue;
                }
                let cmd = incoming(format, bytes)?;
                if let Some(cmd) = if controlled { scheduler.queue(cmd) } else { Some(cmd) } {
                    to_chrome.push(outgoing(format, cmd)?);
                }
            }
            msg = from_chrome.next(), if closing.is_none() && (to_pw.bytes < high_water || both_saturated) => {
                let Some(mut bytes) = msg.transpose()? else {
                    closing = Some(Closed::Chrome);
                    continue;
                };
                if format == Format::Cbor {
                    let Some(json) = transcode(&bytes)? else { continue };
                    bytes = json;
                }
                let writer = can_send.then_some(&mut to_chrome);
                if (!controlled && factor.is_none())
                    || forward_reply(&mut scheduler, &bytes, writer, format, factor)?
                {
                    bytes.push(0);
                    to_pw.push(bytes);
                }
            }
        }
        if can_send {
            while let Some(cmd) = scheduler.next() {
                to_chrome.push(outgoing(format, cmd)?);
            }
        }
    }
}
fn forward_reply(
    scheduler: &mut BrowserBeginFrameScheduler,
    bytes: &[u8],
    writer: Option<&mut Outbox>,
    format: Format,
    factor: Option<f64>,
) -> Result<bool> {
    if let Some(id) = reply_id(bytes) {
        let busy = scheduler.waiting_for(id)
            && memchr::memmem::find(bytes, b"Another frame is pending").is_some()
            && serde_json::from_slice::<Value>(bytes)
                .is_ok_and(|m| m["error"]["message"] == "Another frame is pending");
        scheduler.reply(id, busy);
        return Ok(id > -1000000);
    }
    if needs_inspection(bytes) {
        let Ok(event) = serde_json::from_slice::<Value>(bytes).or_else(|_| scheduler_view(bytes))
        else {
            return Ok(true);
        };
        if let Some(id) = event["id"].as_i64() {
            scheduler.event(&event);
            return Ok(id > -1000000);
        }
        if let (Some(sid), Some(writer)) = (scheduler.event(&event), writer) {
            for (method, params) in setup_commands(factor) {
                let message =
                    json!({"sessionId":sid,"id":scheduler.id(),"method":method,"params":params});
                writer.push(command(format, &message)?);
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

#[cfg(test)]
mod relay_tests {
    use super::*;

    // @provenance verification: examples
    // @provenance rule: rule_mw_shim_cbor
    #[test]
    fn unpaired_title_does_not_skip_attached_target_setup() -> Result<()> {
        let mut scheduler = BrowserBeginFrameScheduler::default();
        let mut out = Outbox::default();
        let event = br#"{"method":"Target.attachedToTarget","params":{"sessionId":"p\u0061ge","targetInfo":{"type":"page","title":"\ud800"}}}"#;
        assert!(forward_reply(
            &mut scheduler,
            event,
            Some(&mut out),
            Format::Cbor,
            None,
        )?);
        assert_eq!(out.queued.len(), 1);
        let setup = decode(&out.queued[0])?;
        assert_eq!(setup["method"], "Animation.enable");
        assert_eq!(setup["sessionId"], "page");
        Ok(())
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_shim_cbor
    #[test]
    fn unpaired_argument_does_not_change_frame_barriers() -> Result<()> {
        let bytes = br#"{"id":1,"sessionId":"one","meth\u006fd":"Runtime.callFunctionOn","params":{"functionDeclaration":"foc\u0075sNode(","arguments":[{"value":"\udfff"}]}}"#;
        for format in [Format::Json, Format::Cbor] {
            let mut scheduler = BrowserBeginFrameScheduler::default();
            assert!(scheduler.queue(incoming(format, bytes.to_vec())?).is_none());
            assert_eq!(
                scheduler.next().unwrap()["method"],
                "HeadlessExperimental.beginFrame"
            );
            assert!(incoming(format, br#"{"title":"\ud800\u0zz0"}"#.to_vec()).is_err());
        }
        Ok(())
    }

    fn pair(
        format: Format,
        high_water: usize,
    ) -> (
        UnixStream,
        UnixStream,
        tokio::task::JoinHandle<Result<Closed>>,
    ) {
        let (pw, shim) = UnixStream::pair().unwrap();
        let (chrome, io) = UnixStream::pair().unwrap();
        let (input, out) = shim.into_split();
        let task = tokio::spawn(relay_streams(
            io, input, out, format, None, true, high_water,
        ));
        (pw, chrome, task)
    }

    fn frame(i: usize, event: bool) -> Value {
        let data = "x".repeat(4096);
        if event {
            json!({"method":"Runtime.consoleAPICalled","params":{"index":i,"data":data}})
        } else {
            json!({"id":i,"method":"Runtime.evaluate","params":{"expression":data}})
        }
    }

    async fn burst(
        w: &mut (impl AsyncWrite + Unpin),
        format: Format,
        event: bool,
        n: usize,
    ) -> Result<()> {
        for i in 0..n {
            send(w, format, &frame(i, event)).await?;
        }
        Ok(())
    }

    async fn verify(
        r: impl AsyncRead + Unpin,
        format: Format,
        event: bool,
        n: usize,
    ) -> Result<()> {
        let mut reader = BufReader::new(r);
        for i in 0..n {
            let bytes = read(&mut reader, format).await?;
            let value: Value = match format {
                Format::Json => serde_json::from_slice(&bytes)?,
                Format::Cbor => decode(&bytes)?,
            };
            assert_eq!(value, frame(i, event));
        }
        Ok(())
    }

    async fn saturate(format: Format, high_water: usize) -> Result<()> {
        let (mut pw, mut chrome, mut task) = pair(format, high_water);
        tokio::select! {
            result = &mut task => { result??; bail!("premature exit") }
            result = async {
                tokio::try_join!(burst(&mut pw, Format::Json, false, 300), burst(&mut chrome, format, true, 300))?;
                tokio::try_join!(verify(&mut pw, Format::Json, true, 300), verify(&mut chrome, format, false, 300))
            } => { result?; }
        }
        pw.shutdown().await?;
        assert!(matches!(task.await??, Closed::Playwright));
        Ok(())
    }

    #[tokio::test]
    // @provenance verification: examples
    // @provenance rule: rule_mw_shim_cbor
    async fn bidirectional_saturation() -> Result<()> {
        for format in [Format::Json, Format::Cbor] {
            time::timeout(Duration::from_secs(2), saturate(format, HIGH_WATER)).await??;
        }
        Ok(())
    }

    #[tokio::test]
    // @provenance verification: examples
    // @provenance rule: rule_mw_shim_cbor
    async fn javascript_code_units_survive_a_queued_command_and_keep_the_pipe_open() -> Result<()> {
        for format in [Format::Cbor, Format::Json] {
            let (mut pw, chrome, task) = pair(format, HIGH_WATER);
            let mut reader = BufReader::new(chrome);
            let command = br#"{"id":1,"sessionId":"one","method":"Runtime.callFunctionOn","params":{"functionDeclaration":"focusNode(","arguments":[{"value":"a\ud800\\ud800\u005c\udfff\u0000\ud83d\ude00"}]}}"#;
            pw.write_all(command).await?;
            pw.write_u8(0).await?;
            let mut next = frame(2, false);
            next["sessionId"] = json!("one");
            send(&mut pw, Format::Json, &next).await?;
            let mut frames = Vec::new();
            for _ in 0..4 {
                let wire =
                    time::timeout(Duration::from_secs(2), read(&mut reader, format)).await??;
                let bytes = match format {
                    Format::Json => wire,
                    Format::Cbor => transcode(&wire)?.unwrap(),
                };
                if frames.len() < 2 {
                    let id = serde_json::from_slice::<Value>(&bytes)?["id"].clone();
                    send(reader.get_mut(), format, &json!({"id":id,"result":{}})).await?;
                }
                frames.push(String::from_utf8(bytes)?);
            }
            assert!(frames[0].contains("HeadlessExperimental.beginFrame"));
            assert!(frames[1].contains("HeadlessExperimental.beginFrame"));
            assert!(frames[2].contains(r#""id":1"#));
            let value = match format {
                Format::Json => r#"a\ud800\\ud800\u005c\udfff\u0000\ud83d\ude00"#,
                Format::Cbor => {
                    r#"\u0061\ud800\u005c\u0075\u0064\u0038\u0030\u0030\u005c\udfff\u0000\ud83d\ude00"#
                }
            };
            assert!(frames[2].contains(value));
            assert_eq!(serde_json::from_str::<Value>(&frames[3])?, next);
            pw.shutdown().await?;
            task.await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn simultaneous_high_water_keeps_reading() -> Result<()> {
        time::timeout(Duration::from_secs(2), saturate(Format::Json, 64 * 1024)).await?
    }

    #[tokio::test]
    async fn paused_playwright_reader() -> Result<()> {
        time::timeout(Duration::from_secs(2), async {
            let (mut pw, mut chrome, task) = pair(Format::Json, HIGH_WATER);
            let (r, mut w) = chrome.split();
            tokio::try_join!(burst(&mut w, Format::Json, true, 200), async {
                burst(&mut pw, Format::Json, false, 50).await?;
                verify(r, Format::Json, false, 50).await
            })?;
            verify(&mut pw, Format::Json, true, 200).await?;
            chrome.shutdown().await?;
            assert!(matches!(task.await??, Closed::Chrome));
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn high_water_pauses_only_events_and_drains_on_eof() -> Result<()> {
        time::timeout(Duration::from_secs(2), async {
            let (mut pw, input) = UnixStream::pair()?;
            let (mut chrome, io) = UnixStream::pair()?;
            let (out, mut events) = tokio::io::duplex(128);
            let task = tokio::spawn(relay_streams(io, input, out, Format::Json, None, true, 256));
            let event = command(Format::Json, &frame(0, true))?;
            chrome.write_all(&event).await?;
            let mut received = vec![events.read_u8().await?];
            burst(&mut pw, Format::Json, false, 1).await?;
            verify(&mut chrome, Format::Json, false, 1).await?;
            pw.shutdown().await?;
            events.read_to_end(&mut received).await?;
            task.await??;
            assert_eq!(received, event);
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn chrome_close_flushes_events_with_commands_pending() -> Result<()> {
        time::timeout(Duration::from_secs(2), async {
            let (mut pw, input) = UnixStream::pair()?;
            let (mut chrome, io) = UnixStream::pair()?;
            let (out, mut events) = tokio::io::duplex(128);
            let task = tokio::spawn(relay_streams(
                io,
                input,
                out,
                Format::Json,
                None,
                true,
                HIGH_WATER,
            ));
            burst(&mut pw, Format::Json, false, 300).await?;
            let mut expected = Vec::new();
            burst(&mut expected, Format::Json, true, 3).await?;
            chrome.write_all(&expected).await?;
            let mut received = vec![events.read_u8().await?];
            drop(chrome);
            events.read_to_end(&mut received).await?;
            task.await??;
            assert_eq!(received, expected);
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn chrome_write_close_waits_for_buffered_events() -> Result<()> {
        time::timeout(Duration::from_secs(2), async {
            let (mut pw, input) = tokio::io::duplex(8192);
            let (mut chrome, io) = UnixStream::pair()?;
            let (out, mut events) = tokio::io::duplex(128);
            let relay = relay_streams(io, input, out, Format::Json, None, true, 1024);
            tokio::pin!(relay);
            tokio::select! {
                result = &mut relay => { result?; bail!("premature exit"); }
                result = async {
                    burst(&mut pw, Format::Json, false, 1).await?;
                    verify(&mut chrome, Format::Json, false, 1).await?;
                    burst(&mut chrome, Format::Json, true, 1).await?;
                    verify(&mut events, Format::Json, true, 1).await
                } => result?,
            }
            let mut expected = Vec::new();
            for i in 0..256 {
                send(
                    &mut expected,
                    Format::Json,
                    &json!({"method":"Runtime.consoleAPICalled","params":{"index":i}}),
                )
                .await?;
            }
            chrome.write_all(&expected).await?;
            burst(&mut pw, Format::Json, false, 1).await?;
            drop(chrome);
            let mut received = Vec::new();
            tokio::try_join!(&mut relay, async {
                events.read_to_end(&mut received).await?;
                Ok(())
            })?;
            assert_eq!(received, expected);
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn playwright_eof_stops_writes_to_stalled_chrome() -> Result<()> {
        time::timeout(Duration::from_secs(2), async {
            let (mut pw, input) = UnixStream::pair()?;
            let (mut chrome, io) = UnixStream::pair()?;
            let (out, mut events) = tokio::io::duplex(128);
            let task = tokio::spawn(relay_streams(
                io,
                input,
                out,
                Format::Json,
                None,
                true,
                1024 * 1024,
            ));
            burst(&mut pw, Format::Json, false, 200).await?;
            let mut data = Vec::new();
            burst(&mut data, Format::Json, true, 500).await?;
            chrome.writable().await?;
            let write = chrome.write_all(&data);
            tokio::pin!(write);
            assert!(futures_util::poll!(&mut write).is_pending());
            let mut received = vec![events.read_u8().await?];
            assert!(futures_util::poll!(&mut write).is_pending());
            pw.shutdown().await?;
            events.read_to_end(&mut received).await?;
            task.await??;
            assert_eq!(received.last(), Some(&0));
            assert_eq!(received, data[..received.len()]);
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn broken_output_is_reported() -> Result<()> {
        let (_pw, input) = UnixStream::pair()?;
        let (mut chrome, io) = UnixStream::pair()?;
        let (out, events) = tokio::io::duplex(128);
        drop(events);
        burst(&mut chrome, Format::Json, true, 1).await?;
        let relay = relay_streams(io, input, out, Format::Json, None, true, HIGH_WATER);
        let error = time::timeout(Duration::from_secs(2), relay)
            .await?
            .unwrap_err();
        assert_eq!(
            error.downcast::<std::io::Error>()?.kind(),
            std::io::ErrorKind::BrokenPipe
        );
        Ok(())
    }

    #[tokio::test]
    async fn truncated_frame_is_not_clean_eof() -> Result<()> {
        let (_pw, mut chrome, task) = pair(Format::Cbor, HIGH_WATER);
        chrome.write_all(&[0xd8, 24]).await?;
        chrome.shutdown().await?;
        let error = time::timeout(Duration::from_secs(2), task)
            .await??
            .unwrap_err();
        assert_eq!(
            error.downcast::<std::io::Error>()?.kind(),
            std::io::ErrorKind::UnexpectedEof
        );
        Ok(())
    }
}

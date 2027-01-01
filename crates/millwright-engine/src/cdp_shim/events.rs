use std::{
    env,
    fs::{File, OpenOptions},
    io::Write,
    os::unix::{fs::OpenOptionsExt, process::ExitStatusExt},
    path::PathBuf,
    process::ExitStatus,
    time::SystemTime,
};

#[derive(serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum ExitCause {
    ChildExit,
    ChromeEof,
    ChromeExitTimeout,
    PlaywrightEof,
    RelayError,
}

pub(super) struct Events {
    file: File,
    pid: u32,
}

impl Events {
    pub fn start(pid: u32) -> Option<Self> {
        let path = PathBuf::from(env::var_os("MW_BROWSER_EVENTS")?);
        let parent = path.parent()?;
        if parent.canonicalize().ok()? != parent {
            return None;
        }
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut events = Self { file, pid };
        events.emit("chrome-start", None, None);
        Some(events)
    }

    pub fn exit(mut self, status: ExitStatus, cause: ExitCause) {
        self.emit("chrome-exit", Some(status), Some(cause));
    }

    fn emit(&mut self, event: &str, status: Option<ExitStatus>, cause: Option<ExitCause>) {
        let record = serde_json::json!({
            "event": event, "pid": self.pid, "shim": std::process::id(),
            "at": SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default().as_millis(),
            "code": status.and_then(|s| s.code()), "signal": status.and_then(|s| s.signal()),
            "cause": cause
        });
        let _ = self.file.write_all(format!("{record}\n").as_bytes());
    }
}

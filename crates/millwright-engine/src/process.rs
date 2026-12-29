use std::{env, io, path::PathBuf};
use tokio::process::Command;

pub fn chrome() -> PathBuf {
    for var in ["MW_REAL_CHROME", "CHROME_BIN"] {
        if let Some(path) = env::var_os(var) {
            return path.into();
        }
    }
    let cache = env::var_os("PLAYWRIGHT_BROWSERS_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".cache/ms-playwright")
        });
    discover(&cache).unwrap_or_else(|| "chrome-headless-shell".into())
}
fn discover(cache: &std::path::Path) -> Option<PathBuf> {
    std::fs::read_dir(cache)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let build = entry
                .file_name()
                .to_str()?
                .strip_prefix("chromium_headless_shell-")?
                .parse::<u64>()
                .ok()?;
            let path = entry
                .path()
                .join("chrome-headless-shell-linux64/chrome-headless-shell");
            path.is_file().then_some((build, path))
        })
        .max_by_key(|(build, _)| *build)
        .map(|(_, path)| path)
}
pub fn isolate(cmd: &mut Command) {
    cmd.process_group(0).kill_on_drop(true);
    #[cfg(target_os = "linux")]
    {
        let parent = std::process::id();
        // The spawning OS thread must outlive Chrome. Only signal-safe calls after fork.
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent as i32 {
                    return Err(io::Error::from_raw_os_error(libc::EPIPE));
                }
                Ok(())
            });
        }
    }
}
pub fn kill_group(pid: u32) {
    if pid > 1 {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}
#[test]
fn numeric_build_order() {
    let dir = tempfile::tempdir().unwrap();
    for n in [999, 1000] {
        let p = dir.path().join(format!(
            "chromium_headless_shell-{n}/chrome-headless-shell-linux64"
        ));
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("chrome-headless-shell"), []).unwrap();
    }
    assert!(discover(dir.path())
        .unwrap()
        .to_string_lossy()
        .contains("-1000/"));
}

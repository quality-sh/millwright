#![cfg(target_os = "linux")]
use std::{
    fs,
    io::{BufRead, BufReader},
    os::{
        fd::AsRawFd,
        unix::{fs::PermissionsExt, net::UnixStream, process::CommandExt},
    },
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[test]
fn chrome_dies_if_the_shim_is_killed() {
    let dir = tempfile::tempdir().unwrap();
    let probe = dir.path().join("probe");
    fs::write(&probe, "#!/bin/sh\necho $$\nexec sleep 10\n").unwrap();
    fs::set_permissions(&probe, fs::Permissions::from_mode(0o700)).unwrap();
    let (_peer, pipe) = UnixStream::pair().unwrap();
    let fd = pipe.as_raw_fd();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_mw-cdp-shim"));
    cmd.env("MW_REAL_CHROME", probe).stdout(Stdio::piped());
    // Give the child copies of the same socket on both Playwright descriptors.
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
    let mut shim = cmd.spawn().unwrap();
    let pid = BufReader::new(shim.stdout.take().unwrap())
        .lines()
        .next()
        .unwrap()
        .unwrap();
    shim.kill().unwrap();
    shim.wait().unwrap();
    let start = Instant::now();
    while let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
        if stat.contains(") Z ") {
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "child survived shim"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

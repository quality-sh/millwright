use crate::{process, Fault, Result};
use tempfile::TempDir;
use tokio::{
    process::{ChildStderr, Command},
    sync::oneshot,
};

// Linux ties PDEATHSIG to the thread that called fork, not the whole runtime.
// A dedicated owner also reaps failed launches and cancelled warmups.
pub(super) struct Chrome {
    stop: Option<oneshot::Sender<()>>,
    owner: Option<std::thread::JoinHandle<()>>,
}
impl Chrome {
    pub(super) async fn spawn(mut cmd: Command, profile: TempDir) -> Result<(Self, ChildStderr)> {
        let (stop, shutdown) = oneshot::channel();
        let (started, ready) = oneshot::channel();
        process::isolate(&mut cmd);
        let owner = std::thread::Builder::new()
            .name("mw-chrome".into())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(e) => {
                        let _ = started.send(Err(e));
                        return;
                    }
                };
                runtime.block_on(async move {
                    let mut child = match cmd.spawn() {
                        Ok(child) => child,
                        Err(e) => {
                            let _ = started.send(Err(e));
                            return;
                        }
                    };
                    let pid = child.id().unwrap();
                    let _ = started.send(Ok(child.stderr.take().unwrap()));
                    tokio::select! {_ = shutdown=>(),_=child.wait()=>()}
                    process::kill_group(pid);
                    let _ = child.wait().await;
                    let _ = tokio::task::spawn_blocking(move || drop(profile)).await;
                });
            })
            .map_err(Fault::internal)?;
        let child = Self {
            stop: Some(stop),
            owner: Some(owner),
        };
        let stderr = ready
            .await
            .map_err(Fault::internal)?
            .map_err(Fault::internal)?;
        Ok((child, stderr))
    }
    fn stop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
    }
    #[cfg(any(test, feature = "simulation"))]
    pub(super) async fn kill(&mut self) -> std::io::Result<()> {
        self.stop();
        if let Some(owner) = self.owner.take() {
            tokio::task::spawn_blocking(move || owner.join().unwrap()).await?;
        }
        Ok(())
    }
}
impl Drop for Chrome {
    fn drop(&mut self) {
        self.stop();
        if let Some(owner) = self.owner.take() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn_blocking(move || owner.join().unwrap());
            } else {
                let _ = owner.join();
            }
        }
    }
}
#[tokio::test]
async fn reap_before_profile_removal() {
    let profile = tempfile::tempdir().unwrap();
    let path = profile.path().to_owned();
    let mut cmd = Command::new("sleep");
    cmd.arg("30").stderr(std::process::Stdio::piped());
    let (mut chrome, _) = Chrome::spawn(cmd, profile).await.unwrap();
    assert!(path.is_dir());
    chrome.kill().await.unwrap();
    assert!(!path.exists());
}

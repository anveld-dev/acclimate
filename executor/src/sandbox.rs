use super::*;

impl Worker {
    pub(super) fn mount(&self, dir: &Path) -> String {
        match &self.volume {
            Some(v) => format!(
                "type=volume,source={v},volume-subpath={},target=/lease,readonly",
                dir.file_name().unwrap().to_string_lossy()
            ),
            None => format!("type=bind,source={},target=/lease,readonly", dir.display()),
        }
    }
    /// `command` replaces the runner's entrypoint. Rollouts pass none.
    pub(super) async fn create_sandbox(
        &self,
        name: &str,
        mount: &str,
        command: &[&str],
    ) -> Result<(), Failure> {
        let mut docker = Command::new("docker");
        docker.args(sandbox_args(
            &self.runtime,
            name,
            mount,
            &self.image,
            command,
        ));
        let result = bounded_command(&mut docker, Duration::from_secs(30))
            .await
            .map_err(start_failure)?
            .map_err(start_failure)?;
        if !result.status.success() {
            return Err(start_failure(String::from_utf8_lossy(&result.stderr)));
        }
        Ok(())
    }
    /// Run one throwaway sandbox exactly as a rollout does, so a missing runtime fails at startup
    /// rather than in every rollout. Provider verification runs outside the sandbox and cannot
    /// show it.
    pub(super) async fn preflight(&self) -> Result<(), String> {
        let name = format!("acclimate-preflight-{}", Uuid::new_v4());
        let (dir, _lock, socket) = open_lease(&self.root, b"{}").map_err(|error| {
            format!(
                "Sandbox preflight could not prepare a lease directory in {}: {error}",
                self.root.display()
            )
        })?;
        let answered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server = tokio::spawn({
            let answered = answered.clone();
            async move {
                while let Ok((stream, _)) = socket.accept().await {
                    if stream.writable().await.is_ok() && stream.try_write(b"ok").is_ok() {
                        answered.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                }
            }
        });
        let outcome = match self
            .create_sandbox(&name, &self.mount(dir.path()), PREFLIGHT_COMMAND)
            .await
        {
            Err(failure) => Err(PreflightStage::Create(failure.message)),
            Ok(()) => {
                let run = bounded_command(
                    Command::new("docker").args(["start", "-a", &name]),
                    Duration::from_secs(60),
                )
                .await;
                match run {
                    Err(_) => Err(PreflightStage::Timeout),
                    Ok(Err(error)) => Err(PreflightStage::Run(error.to_string())),
                    Ok(Ok(out)) => match out.status.code() {
                        Some(0) if answered.load(std::sync::atomic::Ordering::SeqCst) => Ok(()),
                        Some(3) | Some(0) => Err(PreflightStage::Socket),
                        Some(4) => Err(PreflightStage::Input),
                        _ => Err(PreflightStage::Run(format!(
                            "{}: {}",
                            out.status,
                            String::from_utf8_lossy(&out.stderr).trim()
                        ))),
                    },
                }
            }
        };
        server.abort();
        let removed = remove(&name).await;
        drop(dir);
        outcome.map_err(|stage| preflight_message(&stage, &self.runtime, &self.image))?;
        removed.map_err(|failure| {
            format!(
                "Sandbox preflight could not remove its container {name}: {}",
                failure.message
            )
        })
    }
}

fn lease_dir(root: &std::path::Path) -> std::io::Result<(tempfile::TempDir, fs::File)> {
    let guard = fs::File::open(root)?;
    guard.lock()?;
    let dir = tempfile::Builder::new().prefix("lease-").tempdir_in(root)?;
    let lock = fs::File::open(dir.path())?;
    lock.lock()?;
    Ok((dir, lock))
}
/// A lease directory holding the runner input and the gateway socket, readable by the runner's
/// unprivileged user.
pub(super) fn open_lease(
    root: &Path,
    input: &[u8],
) -> std::io::Result<(tempfile::TempDir, fs::File, UnixListener)> {
    let (dir, lock) = lease_dir(root)?;
    fs::write(dir.path().join("input"), input)?;
    let socket = UnixListener::bind(dir.path().join("gateway"))?;
    for (path, mode) in [
        (dir.path().to_owned(), 0o711),
        (dir.path().join("gateway"), 0o666),
        (dir.path().join("input"), 0o444),
    ] {
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    Ok((dir, lock, socket))
}
pub(super) fn cleanup_stale(root: &std::path::Path) -> std::io::Result<()> {
    let guard = fs::File::open(root)?;
    guard.lock()?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with("lease-") && entry.file_type()?.is_dir()
        {
            match fs::File::open(entry.path()) {
                Ok(file) if file.try_lock().is_ok() => fs::remove_dir_all(entry.path())?,
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => (),
            }
        }
    }
    Ok(())
}

fn sandbox_args(
    runtime: &str,
    name: &str,
    mount: &str,
    image: &str,
    command: &[&str],
) -> Vec<String> {
    let mut args = [
        "create",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--network",
        "none",
        "--runtime",
        if runtime == "docker" { "runc" } else { runtime },
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit",
        "64",
        "--memory",
        "256m",
        "--memory-swap",
        "256m",
        "--cpus",
        "1",
        "--log-driver",
        "none",
        "--mount",
        mount,
    ]
    .map(String::from)
    .to_vec();
    if let Some((entrypoint, rest)) = command.split_first() {
        args.extend(["--entrypoint".into(), entrypoint.to_string()]);
        args.push(image.into());
        args.extend(rest.iter().map(|arg| arg.to_string()));
    } else {
        args.push(image.into());
    }
    args
}
/// Reads the input and reaches the gateway socket the way the chat runner does. Exit 4 means the
/// lease directory was not readable and 3 that the socket could not be reached.
const PREFLIGHT_COMMAND: &[&str] = &[
    "node",
    "-e",
    "try{require('fs').readFileSync('/lease/input')}catch{process.exit(4)}\
     const s=require('net').connect('/lease/gateway');\
     s.on('data',d=>process.exit(String(d)==='ok'?0:3));\
     s.on('error',()=>process.exit(3));\
     setTimeout(()=>process.exit(3),10000);",
];
enum PreflightStage {
    Create(String),
    Run(String),
    Timeout,
    Input,
    Socket,
}
fn preflight_message(stage: &PreflightStage, runtime: &str, image: &str) -> String {
    let runtime = if runtime == "docker" { "runc" } else { runtime };
    let registered = format!(
        "the Docker daemon has the `{runtime}` runtime registered: `docker info --format '{{{{json .Runtimes}}}}'` must list it"
    );
    let gvisor = "for gVisor, register `runsc` in /etc/docker/daemon.json with \"runtimeArgs\": [\"--host-uds=open\"] and restart Docker";
    let runner = format!(
        "the runner image {image} exists and matches this executor: `docker compose build acclimate-runner`"
    );
    let (what, checks) = match stage {
        PreflightStage::Create(detail) => (
            format!("could not create a sandbox container: {}", detail.trim()),
            vec![registered, gvisor.into(), runner],
        ),
        PreflightStage::Run(detail) => (
            format!("the sandbox container did not run: {detail}"),
            vec![registered, gvisor.into(), runner],
        ),
        PreflightStage::Timeout => (
            "the sandbox container did not finish within 60 seconds".into(),
            vec![registered, gvisor.into()],
        ),
        PreflightStage::Input => (
            "the sandboxed process could not read its lease directory".into(),
            vec![
                "Docker Engine is 26 or later, which the lease volume subpath mount needs".into(),
                "ACCLIMATE_SANDBOX_VOLUME names the volume mounted at ACCLIMATE_SANDBOX_DIR".into(),
            ],
        ),
        PreflightStage::Socket => (
            "the sandboxed process could not reach the gateway socket in its lease directory"
                .into(),
            vec![gvisor.into(), registered],
        ),
    };
    format!(
        "Sandbox preflight failed: {what}. Every rollout would fail the same way, so the executor will not start. Check that:\n{}",
        checks
            .iter()
            .map(|check| format!("- {check}"))
            .collect::<Vec<_>>()
            .join("\n")
    )
}

/// The sandbox containers this executor's workers have started and not yet removed. A worker
/// that is aborted leaves its name here, so the executor can remove the container on exit.
pub(super) static SANDBOXES: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());
/// Remove every sandbox left by an aborted worker. Each removal is bounded, and they run
/// together, so this cannot hold up the exit for long.
pub(super) async fn remove_sandboxes() {
    let names = std::mem::take(&mut *SANDBOXES.lock().unwrap());
    let mut removals = tokio::task::JoinSet::new();
    for name in names {
        removals.spawn(async move {
            if let Err(failure) = remove(&name).await {
                eprintln!("Could not remove sandbox {name}: {}", failure.message);
            }
        });
    }
    let _ = timeout(Duration::from_secs(20), removals.join_all()).await;
}
pub(super) async fn remove(name: &str) -> Result<(), Failure> {
    timeout(Duration::from_secs(15), async {
        loop {
            let res = Command::new("docker")
                .args(["rm", "-f", name])
                .kill_on_drop(true)
                .output()
                .await
                .map_err(start_failure)?;
            let error = String::from_utf8_lossy(&res.stderr);
            if res.status.success() || error.contains("No such container") {
                return Ok(());
            }
            if !removal_in_progress(&error, name) {
                return Err(start_failure(error));
            }
            // Docker's automatic removal may have won the race with explicit cleanup.
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(start_failure)?
}
fn removal_in_progress(error: &str, name: &str) -> bool {
    error.contains(&format!(
        "removal of container {name} is already in progress"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recognizes_only_the_pending_removal_of_this_container() {
        let message =
            "Error response from daemon: removal of container acclimate-1 is already in progress";
        assert!(removal_in_progress(message, "acclimate-1"));
        assert!(!removal_in_progress(message, "acclimate-2"));
        assert!(!removal_in_progress("permission denied", "acclimate-1"));
    }
    #[tokio::test]
    async fn exit_removes_the_sandboxes_aborted_workers_left() {
        let name = format!("acclimate-{}", Uuid::new_v4());
        SANDBOXES.lock().unwrap().insert(name.clone());
        // Removing a container that does not exist succeeds, and a missing Docker is logged.
        remove_sandboxes().await;
        assert!(!SANDBOXES.lock().unwrap().contains(&name));
    }
    #[test]
    fn preflight_uses_the_rollout_sandbox_flags() {
        let rollout = sandbox_args("runsc", "n", "type=bind", "image", &[]);
        let preflight = sandbox_args("runsc", "n", "type=bind", "image", PREFLIGHT_COMMAND);
        assert_eq!(rollout.last().unwrap(), "image");
        let flags = &rollout[..rollout.len() - 1];
        assert_eq!(&preflight[..flags.len()], flags);
        assert_eq!(
            &preflight[flags.len()..flags.len() + 3],
            ["--entrypoint", "node", "image"]
        );
        assert_eq!(&preflight[flags.len() + 3..], &PREFLIGHT_COMMAND[1..]);
        for flag in [
            "--network",
            "none",
            "--read-only",
            "--cap-drop=ALL",
            "runsc",
        ] {
            assert!(rollout.iter().any(|arg| arg == flag));
        }
        assert!(
            sandbox_args("docker", "n", "m", "i", &[])
                .windows(2)
                .any(|w| w == ["--runtime", "runc"])
        );
    }
    #[test]
    fn preflight_failures_say_what_to_check() {
        let created = preflight_message(
            &PreflightStage::Create("unknown or invalid runtime name: runsc\n".into()),
            "runsc",
            "sha256:abc",
        );
        assert!(created.contains("unknown or invalid runtime name: runsc. Every rollout"));
        assert!(created.contains("`runsc` runtime registered"));
        assert!(created.contains("docker info --format '{{json .Runtimes}}'"));
        assert!(created.contains("--host-uds=open"));
        assert!(created.contains("sha256:abc"));
        let socket = preflight_message(&PreflightStage::Socket, "runsc", "i");
        assert!(socket.contains("gateway socket"));
        assert!(socket.lines().nth(1).unwrap().contains("--host-uds=open"));
        assert!(
            preflight_message(&PreflightStage::Create(String::new()), "docker", "i")
                .contains("`runc`")
        );
    }
    #[test]
    fn removes_only_stale_lease_dirs() {
        let root = tempfile::tempdir().unwrap();
        let (live, _lock) = lease_dir(root.path()).unwrap();
        let stale = root.path().join("lease-stale");
        fs::create_dir(&stale).unwrap();
        cleanup_stale(root.path()).unwrap();
        assert!(live.path().is_dir() && !stale.exists());
    }
}

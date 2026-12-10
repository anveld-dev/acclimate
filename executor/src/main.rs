mod gateway;
mod grading;
mod sandbox;

use acclimate_executor_protocol::{
    CHAT_HARNESS, CHAT_HARNESS_VERSION, Counts, ErrorCode, ExecutorIdentity, InfraError, Job,
    LeaseRequest, LeaseResponse, MAX_REPORT_BYTES, OutputReport, OutputResponse, ProbeModelResult,
    Provider, ResultBody, StopReason, Tokens, WAIT_SECONDS_MAX,
};
use gateway::{Gateway, Record};
use sandbox::{SANDBOXES, cleanup_stale, open_lease, remove, remove_sandboxes};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};
use tokio::{
    net::UnixListener,
    process::Command,
    sync::watch,
    time::{sleep, timeout},
};
use uuid::Uuid;

struct Lease {
    wire: LeaseResponse,
    task_record: Arc<Mutex<Record>>,
    judge_record: Arc<Mutex<Record>>,
}

impl Lease {
    fn new(wire: LeaseResponse) -> Self {
        Self {
            wire,
            task_record: Default::default(),
            judge_record: Default::default(),
        }
    }
}

struct Worker {
    client: reqwest::Client,
    leases: String,
    token: String,
    allowlist: String,
    runtime: String,
    image: String,
    identity: ExecutorIdentity,
    root: PathBuf,
    volume: Option<String>,
}
impl Worker {
    fn post(&self, l: &Lease, route: &str) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}/{}/{}", self.leases, l.wire.lease_id, route))
            .bearer_auth(&l.wire.lease_token)
    }
    async fn expired(&self, l: &Lease) {
        loop {
            sleep(Duration::from_secs(l.wire.heartbeat_seconds.max(1))).await;
            match self
                .post(l, "heartbeat")
                .timeout(Duration::from_secs(15))
                .json(&json!({}))
                .send()
                .await
            {
                Ok(r) if r.status() == 409 => return,
                // A long rollout does not poll, so its heartbeats keep the executor healthy.
                Ok(r) if r.status().is_success() => touch_health(),
                _ => (),
            }
        }
    }
    async fn rollout(
        &self,
        l: &Lease,
        name: &str,
        created: tokio::sync::oneshot::Sender<()>,
    ) -> Result<ResultBody, Failure> {
        let (bundle, input, task_model) = match &l.wire.job {
            Job::Probe { models } => {
                let mut results: Vec<ProbeModelResult> = Vec::new();
                for model in models {
                    let gateway = Gateway::new(
                        &l.wire.provider,
                        model,
                        u64::MAX,
                        &self.allowlist,
                        Default::default(),
                        watch::channel(()).1,
                    );
                    results.push(gateway.probe().await);
                }
                return Ok(ResultBody::Probe { models: results });
            }
            Job::Grade {
                grader,
                output,
                judge_model,
                judge_runs,
            } => {
                return self
                    .grade(
                        l,
                        grader,
                        judge_model.as_deref(),
                        *judge_runs,
                        output,
                        &[],
                        (0, 0),
                        StopReason::Completed,
                        None,
                    )
                    .await;
            }
            Job::Conversion {
                material,
                judge_model,
            } => {
                return self.convert(l, material, judge_model).await;
            }
            Job::Rollout {
                harness,
                bundle,
                input,
                task_model,
            } if harness == CHAT_HARNESS && !l.wire.provider.api_key.is_empty() => {
                (bundle, input, task_model)
            }
            _ => return Err(ErrorCode::Executor.into()),
        };
        let limits = l.wire.limits.as_ref().ok_or(ErrorCode::Executor)?;
        let payload = json!({"bundle":bundle,"input":input,"model":task_model,"timeoutSeconds":limits.timeout_seconds});
        let (dir, _lock, socket) =
            open_lease(&self.root, payload.to_string().as_bytes()).map_err(start_failure)?;
        let record = l.task_record.clone();
        let (shutdown, closed) = watch::channel(());
        let gateway = Gateway::new(
            &l.wire.provider,
            task_model,
            limits.max_tokens,
            &self.allowlist,
            record.clone(),
            closed.clone(),
        );
        let mut server = tokio::spawn(async move {
            let mut closed = closed;
            let _ = axum::serve(socket, gateway::router(gateway))
                .with_graceful_shutdown(async move {
                    let _ = closed.changed().await;
                })
                .await;
        });
        self.create_sandbox(name, &self.mount(dir.path()), &[])
            .await?;
        let _ = created.send(());
        let run = bounded_command(
            Command::new("docker").args(["start", "-a", name]),
            Duration::from_secs(limits.timeout_seconds),
        )
        .await;
        drop(shutdown);
        if timeout(Duration::from_secs(2), &mut server).await.is_err() {
            server.abort();
            let _ = server.await;
        }
        let (stop, output, reason, log, input, completion) = {
            let record = record.lock().unwrap();
            let (stop, output, reason) = classify_runner(run, &record)?;
            (
                stop,
                output,
                reason,
                record.log.clone(),
                record.input,
                record.output,
            )
        };
        let report = OutputReport {
            output: output.clone(),
            stop,
            gateway_log: log.clone(),
        };
        let bytes = checked_size(&report)?;
        let grade: OutputResponse = self
            .post(l, "output")
            .timeout(Duration::from_secs(60))
            .header("content-type", "application/json")
            .body(bytes)
            .send()
            .await
            .map_err(executor_failure)?
            .error_for_status()
            .map_err(executor_failure)?
            .json()
            .await
            .map_err(executor_failure)?;
        self.grade(
            l,
            &grade.grader,
            grade.judge_model.as_deref(),
            grade.judge_runs,
            &json!(output),
            &log,
            (input, completion),
            stop,
            reason,
        )
        .await
    }
    async fn once(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let response = self
            .client
            .post(&self.leases)
            .timeout(Duration::from_secs(45))
            .bearer_auth(&self.token)
            .json(&LeaseRequest {
                executor: self.identity.clone(),
                wait_seconds: WAIT_SECONDS_MAX,
            })
            .send()
            .await?;
        if credential_refused(response.status()) {
            return Err(Box::new(CredentialRefused));
        }
        let response = response.error_for_status()?;
        touch_health();
        if response.status() == 204 {
            return Ok(());
        }
        let lease = Lease::new(response.json().await?);
        let name = format!("acclimate-{}", Uuid::new_v4());
        let rollout = matches!(lease.wire.job, Job::Rollout { .. });
        let probe = matches!(lease.wire.job, Job::Probe { .. });
        if rollout {
            SANDBOXES.lock().unwrap().insert(name.clone());
        }
        let (created, ready) = tokio::sync::oneshot::channel();
        let result = tokio::select! {
            _=async {
                self.expired(&lease).await;
                if rollout {let _=ready.await;}
            }=>None,
            result=self.rollout(&lease,&name,created)=>Some(result),
        };
        let cleanup = if rollout {
            let removed = remove(&name).await;
            SANDBOXES.lock().unwrap().remove(&name);
            removed
        } else {
            Ok(())
        };
        if let Some(result) = result {
            let bytes = match cleanup.and(result).and_then(|body| checked_size(&body)) {
                Ok(bytes) => Some(bytes),
                Err(err) if probe => {
                    self.log_failure(&lease, err);
                    None
                }
                Err(err) => Some(serde_json::to_vec(&self.error_report(&lease, err))?),
            };
            if let Some(bytes) = bytes {
                self.post(&lease, "result")
                    .timeout(Duration::from_secs(60))
                    .header("content-type", "application/json")
                    .body(bytes)
                    .send()
                    .await?
                    .error_for_status()?;
            }
        } else if let Err(err) = cleanup {
            // The service ended the lease, so no result can carry the cleanup failure.
            self.log_failure(&lease, err);
        }
        Ok(())
    }
    /// Logs the failure with lease and executor secrets redacted, and returns it redacted.
    fn log_failure(&self, lease: &Lease, mut err: Failure) -> Failure {
        for secret in [
            &lease.wire.provider.api_key,
            &lease.wire.lease_token,
            &self.token,
        ] {
            if !secret.is_empty() {
                err.message = err.message.replace(secret, "[redacted]");
            }
        }
        eprintln!("{}: {}", err.code, err.message);
        err
    }
    fn error_report(&self, lease: &Lease, err: Failure) -> ResultBody {
        let Failure { code, message } = self.log_failure(lease, err);
        let counts = |record: &Mutex<Record>| {
            let r = record.lock().unwrap();
            Counts {
                input: r.input,
                output: r.output,
            }
        };
        ResultBody::Error {
            error: InfraError { code, message },
            tokens: Some(Tokens {
                task: counts(&lease.task_record),
                judge: counts(&lease.judge_record),
            }),
        }
    }
}
/// Exit status for configuration the executor cannot run with (EX_CONFIG).
const EXIT_CONFIG: i32 = 78;
const CREDENTIAL_HELP: &str = "Create a credential with `acclimate-service --create-executor-token`, save its output in the file that ACCLIMATE_EXECUTOR_TOKEN_FILE names, and restart the executor.";
/// The credential file holds a bare token or the `{"id":…,"token":…}` JSON that
/// `acclimate-service --create-executor-token` prints. An empty file gives an empty token.
fn credential_token(text: &str) -> Option<String> {
    let text = text.trim();
    if !text.starts_with('{') {
        return Some(text.to_owned());
    }
    #[derive(Deserialize)]
    struct Created {
        token: String,
    }
    serde_json::from_str::<Created>(text)
        .ok()
        .map(|created| created.token.trim().to_owned())
}
fn fatal(message: impl std::fmt::Display) -> ! {
    eprintln!("{message}");
    std::process::exit(EXIT_CONFIG)
}
#[derive(Debug)]
struct CredentialRefused;
impl std::fmt::Display for CredentialRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "The service refused the executor credential (HTTP 401): the token is wrong, revoked or missing. {CREDENTIAL_HELP}"
        )
    }
}
impl std::error::Error for CredentialRefused {}
/// The lease route answers 401 only for a bad credential. Retrying cannot fix it.
fn credential_refused(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::UNAUTHORIZED
}
const HEALTH_MAX_AGE: Duration = Duration::from_secs(120);
fn health_path() -> PathBuf {
    env::var_os("ACCLIMATE_EXECUTOR_HEALTH_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| "/tmp/acclimate-executor-health".into())
}
static HEALTH_FILE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
/// Record that the service answered. The health check reads only the modification time.
fn touch_health() {
    if let Some(path) = HEALTH_FILE.get() {
        touch(path);
    }
}
fn touch(path: &Path) {
    if let Err(error) = fs::File::create(path).and_then(|file| file.set_modified(SystemTime::now()))
    {
        eprintln!(
            "Could not update the health file {}: {error}",
            path.display()
        );
    }
}
fn healthy(path: &Path, now: SystemTime) -> bool {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .is_ok_and(|modified| {
            now.duration_since(modified)
                .is_ok_and(|age| age <= HEALTH_MAX_AGE)
                || modified > now
        })
}
#[derive(Debug)]
struct Failure {
    code: ErrorCode,
    message: String,
}
impl From<ErrorCode> for Failure {
    fn from(code: ErrorCode) -> Self {
        Self {
            code,
            message: code.as_str().into(),
        }
    }
}
fn executor_failure(error: impl std::fmt::Display) -> Failure {
    Failure {
        code: ErrorCode::Executor,
        message: error.to_string(),
    }
}
fn start_failure(error: impl std::fmt::Display) -> Failure {
    Failure {
        code: ErrorCode::SandboxStart,
        message: error.to_string(),
    }
}
fn checked_size<T: serde::Serialize>(body: &T) -> Result<Vec<u8>, Failure> {
    let bytes = serde_json::to_vec(body).map_err(executor_failure)?;
    if bytes.len() > MAX_REPORT_BYTES {
        return Err(Failure {
            code: ErrorCode::Executor,
            message: "Executor report exceeds 16 MiB".into(),
        });
    }
    Ok(bytes)
}
type CommandResult = Result<std::io::Result<std::process::Output>, tokio::time::error::Elapsed>;
/// A provider failure that may clear by waiting (rate limit, server error, transport error or
/// timeout) is `gateway-upstream`; one that will not is `provider-rejected`.
fn provider_failure_code(r: &Record) -> ErrorCode {
    if r.rejected {
        ErrorCode::ProviderRejected
    } else {
        ErrorCode::GatewayUpstream
    }
}
fn upstream_deadline() -> Failure {
    Failure {
        code: ErrorCode::GatewayUpstream,
        message: "Gateway call still pending at rollout deadline".into(),
    }
}
fn classify_runner(
    run: CommandResult,
    r: &Record,
) -> Result<(StopReason, Option<String>, Option<&'static str>), Failure> {
    let (mut stop, mut output) = (StopReason::Completed, None);
    if let Some(message) = &r.failure {
        return Err(Failure {
            code: provider_failure_code(r),
            message: message.clone(),
        });
    }
    match run {
        _ if r.invalid.is_some() => stop = StopReason::InvalidOutput,
        Err(_) if r.pending => return Err(upstream_deadline()),
        Ok(Ok(ref p)) if p.status.code() == Some(124) && r.pending => {
            return Err(upstream_deadline());
        }
        Err(_) => stop = StopReason::TimeLimit,
        Ok(Ok(ref p)) if p.status.code() == Some(124) => stop = StopReason::TimeLimit,
        Ok(Ok(ref p)) if p.status.success() => {
            output = serde_json::from_slice(&p.stdout).map_err(executor_failure)?;
            if r.capped {
                stop = StopReason::TokenLimit;
            }
        }
        _ if r.capped => stop = StopReason::TokenLimit,
        Ok(Ok(ref p)) if p.status.code() == Some(65) => {
            return Err(Failure {
                code: ErrorCode::ProviderRejected,
                message: "Provider reply did not contain text".into(),
            });
        }
        Ok(Ok(ref p))
            if !matches!(p.status.code(), Some(125..=127))
                && !p.stderr.starts_with(b"Error response from daemon:") =>
        {
            return Err(Failure {
                code: ErrorCode::Executor,
                message: format!(
                    "Runner exited with {}: {}",
                    p.status,
                    String::from_utf8_lossy(&p.stderr)
                ),
            });
        }
        Ok(Ok(p)) => return Err(start_failure(String::from_utf8_lossy(&p.stderr))),
        Ok(Err(e)) => return Err(start_failure(e)),
    }

    Ok((
        stop,
        output,
        r.invalid.or(r
            .truncated
            .then_some("Provider truncated the answer (finish_reason=length)")),
    ))
}
async fn bounded_command(command: &mut Command, limit: Duration) -> CommandResult {
    timeout(limit, command.kill_on_drop(true).output()).await
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let health = health_path();
    if env::args().nth(1).as_deref() == Some("--health") {
        if healthy(&health, SystemTime::now()) {
            return Ok(());
        }
        eprintln!(
            "The executor has not reached the service in the last {} seconds. Read its logs.",
            HEALTH_MAX_AGE.as_secs()
        );
        std::process::exit(1);
    }
    // A file left by an earlier run of this container must not report this one healthy.
    let _ = fs::remove_file(&health);
    let _ = HEALTH_FILE.set(health);
    let runtime = env::var("ACCLIMATE_SANDBOX_RUNTIME").unwrap_or_else(|_| "runsc".into());
    match runtime.as_str() {
        "docker" => eprintln!("WARNING: plain Docker sandbox isolation is weaker than gVisor"),
        "runsc" => (),
        _ => fatal(format!(
            "Unsupported sandbox runtime {runtime:?}. Set ACCLIMATE_SANDBOX_RUNTIME to runsc (gVisor) or docker."
        )),
    }
    let token = match env::var_os("ACCLIMATE_EXECUTOR_TOKEN_FILE") {
        Some(path) => {
            let text = fs::read_to_string(&path).unwrap_or_else(|error| {
                fatal(format!(
                    "Cannot read the executor credential file {} that ACCLIMATE_EXECUTOR_TOKEN_FILE names: {error}. {CREDENTIAL_HELP}",
                    Path::new(&path).display()
                ))
            });
            credential_token(&text).unwrap_or_else(|| {
                fatal(format!(
                    "The executor credential file {} is neither a token nor the JSON that `acclimate-service --create-executor-token` prints. {CREDENTIAL_HELP}",
                    Path::new(&path).display()
                ))
            })
        }
        None => env::var("ACCLIMATE_EXECUTOR_TOKEN").unwrap_or_default(),
    };
    if token.is_empty() {
        fatal(format!(
            "The executor credential is empty. {CREDENTIAL_HELP}"
        ));
    }
    let runner = env::var("ACCLIMATE_RUNNER_IMAGE").unwrap_or_else(|_| "acclimate-chat:1".into());
    let inspect = bounded_command(
        Command::new("docker").args(["image", "inspect", "--format", "{{.Id}}", &runner]),
        Duration::from_secs(15),
    )
    .await??;
    if !inspect.status.success() {
        fatal(format!(
            "Inspecting the runner image {runner} failed: {}. Build or pull it before starting the executor (`docker compose build acclimate-runner` or `docker compose pull acclimate-runner`), or set ACCLIMATE_RUNNER_IMAGE.",
            String::from_utf8_lossy(&inspect.stderr).trim()
        ));
    }
    let image = String::from_utf8(inspect.stdout)?.trim().to_owned();
    let build = option_env!("ACCLIMATE_EXECUTOR_BUILD").unwrap_or(env!("CARGO_PKG_VERSION"));
    let identity = ExecutorIdentity {
        build: build.into(),
        harnesses: json!({ CHAT_HARNESS: CHAT_HARNESS_VERSION }),
        sandbox_runtime: runtime.clone(),
        runner_image: image.clone(),
    };
    let root = PathBuf::from(
        env::var("ACCLIMATE_SANDBOX_DIR").unwrap_or_else(|_| "/var/lib/acclimate-executor".into()),
    );
    fs::create_dir_all(&root)?;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
    cleanup_stale(&root)?;
    let worker = Arc::new(Worker {
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()?,
        leases: format!(
            "{}/internal/executor/leases",
            env::var("ACCLIMATE_EXECUTOR_SERVICE")?.trim_end_matches('/')
        ),
        token,
        allowlist: env::var("ACCLIMATE_PROVIDER_HTTP_HOSTS").unwrap_or_default(),
        runtime,
        image,
        identity,
        root,
        volume: env::var("ACCLIMATE_SANDBOX_VOLUME").ok(),
    });
    let count: std::num::NonZeroUsize = env::var("ACCLIMATE_EXECUTOR_CONCURRENCY")
        .unwrap_or_else(|_| "1".into())
        .parse()?;
    if let Err(message) = worker.preflight().await {
        fatal(message);
    }
    let mut workers = tokio::task::JoinSet::new();
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let (drain, stop) = watch::channel(false);
    for _ in 0..count.get() {
        let w = worker.clone();
        let stop = stop.clone();
        workers.spawn(async move {
            while !*stop.borrow() {
                match w.once().await {
                    Ok(()) => (),
                    Err(error) if error.is::<CredentialRefused>() => return Err(error.to_string()),
                    Err(error) => {
                        eprintln!("Executor lease request or report failed: {error}");
                        sleep(Duration::from_secs(1)).await;
                    }
                }
            }
            Ok(())
        });
    }
    tokio::select! {
        _ = terminate.recv() => (),
        _ = tokio::signal::ctrl_c() => (),
        stopped = workers.join_next() => {
            if let Some(Ok(Err(message))) = stopped {
                refused(message, &mut workers).await;
            }
            abort_and_clean(&mut workers).await;
            if let Some(Err(join_err)) = stopped {
                return Err(join_err.into());
            }
            return Err("Executor worker stopped".into());
        }
    };
    drain.send_replace(true);
    while let Some(result) = workers.join_next().await {
        match result {
            Ok(Ok(())) => (),
            Ok(Err(message)) => refused(message, &mut workers).await,
            Err(join_err) => {
                abort_and_clean(&mut workers).await;
                return Err(join_err.into());
            }
        }
    }
    Ok(())
}
async fn abort_and_clean(workers: &mut tokio::task::JoinSet<Result<(), String>>) {
    workers.abort_all();
    while workers.join_next().await.is_some() {}
    remove_sandboxes().await;
}
/// Stop the other workers and remove the sandboxes they started before exiting. Aborting a
/// worker stops its own work, but a sandbox container keeps running until it is removed.
async fn refused(message: String, workers: &mut tokio::task::JoinSet<Result<(), String>>) -> ! {
    abort_and_clean(workers).await;
    fatal(message)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn runner_deadline_depends_on_pending_upstream() {
        use std::os::unix::process::ExitStatusExt;
        let timed_out = || {
            Ok(Ok(std::process::Output {
                status: std::process::ExitStatus::from_raw(124 << 8),
                stdout: vec![],
                stderr: vec![],
            }))
        };
        assert_eq!(
            classify_runner(timed_out(), &Record::default()).unwrap().0,
            StopReason::TimeLimit
        );
        let pending = Record {
            pending: true,
            ..Default::default()
        };
        assert_eq!(
            classify_runner(timed_out(), &pending).unwrap_err().code,
            "gateway-upstream"
        );
    }
    #[test]
    fn credential_file_holds_a_bare_token_or_the_created_json() {
        assert_eq!(
            credential_token("secret-token\n").as_deref(),
            Some("secret-token")
        );
        assert_eq!(credential_token("").as_deref(), Some(""));
        let created = r#"{"id":"7d3c1a52-6c1f-4d2e-9a43-1f0b8d2c9e10","token":"secret-token"}"#;
        assert_eq!(
            credential_token(&format!("{created}\n")).as_deref(),
            Some("secret-token")
        );
        assert_eq!(credential_token(r#"{"id":"x"}"#), None);
        assert_eq!(credential_token(r#"{"token":7}"#), None);
        assert_eq!(credential_token("{not json"), None);
    }
    #[test]
    fn only_a_refused_credential_stops_the_executor() {
        assert!(credential_refused(reqwest::StatusCode::UNAUTHORIZED));
        for status in [403, 404, 409, 500, 502, 503] {
            assert!(!credential_refused(
                reqwest::StatusCode::from_u16(status).unwrap()
            ));
        }
        let message = CredentialRefused.to_string();
        assert!(message.contains("--create-executor-token"));
        assert!(message.contains("restart the executor"));
    }
    #[test]
    fn health_file_goes_stale_after_two_minutes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("health");
        let now = SystemTime::now();
        assert!(!healthy(&path, now));
        touch(&path);
        assert!(healthy(&path, now));
        assert!(healthy(&path, now + Duration::from_secs(119)));
        assert!(!healthy(&path, now + Duration::from_secs(121)));
        // A clock step backwards does not report a fresh file stale.
        assert!(healthy(&path, now - Duration::from_secs(600)));
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(now - Duration::from_secs(300))
            .unwrap();
        assert!(!healthy(&path, now));
        touch(&path);
        assert!(healthy(&path, SystemTime::now()));
    }
    #[test]
    fn report_body_limit() {
        assert!(checked_size(&json!("x".repeat(16 * 1024 * 1024))).is_err());
        assert!(checked_size(&json!({"ok":true})).is_ok());
    }
    #[tokio::test]
    async fn hanging_command_times_out() {
        assert!(
            bounded_command(Command::new("sleep").arg("60"), Duration::from_millis(5))
                .await
                .is_err()
        );
    }
    #[test]
    fn missing_bundle_rejected() {
        assert!(
            serde_json::from_value::<Job>(
                json!({"kind":"rollout","harness":"chat","taskModel":"task","input":null})
            )
            .is_err()
        );
    }
}

use acclimate_service::{
    AccessConfig, AppState, Grant, RuntimeStatus, backfill_projects, invitation_worker,
    learning_worker, recover_invitation_mail, router, runtime::SHUTDOWN_GRACE, validate_grants,
};
use sqlx::{
    Connection,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{
    env,
    ffi::OsString,
    io::Read,
    net::{Ipv6Addr, SocketAddr},
    process::ExitCode,
    sync::Arc,
    time::Duration,
};

const REMOVED_SETTINGS: &[&str] = &[
    "ACCLIMATE_CRITIC_MODEL",
    "ACCLIMATE_CRITIC_ENDPOINT",
    "ACCLIMATE_CRITIC_TOKEN",
    "ACCLIMATE_LEARNING_REVIEW_SECONDS",
    "ACCLIMATE_LEARNING_PARENT_MAX_REUSES",
    "ACCLIMATE_LEARNING_PARENT_MAX_AGE_SECONDS",
    "ACCLIMATE_LEARNING_PAIR_BUDGET",
    "ACCLIMATE_LEARNING_MAX_REPETITIONS",
    "ACCLIMATE_LEARNING_CALIBRATION_REPETITIONS",
    "ACCLIMATE_LEARNING_MAX_STEPS_BETWEEN_AUDITS",
    "ACCLIMATE_LEARNING_MAX_CHAIN_AGE_SECONDS",
    "ACCLIMATE_LEARNING_CALIBRATION_ATTEMPTS",
    "ACCLIMATE_LEARNING_FAILURE_WINDOW_SECONDS",
    "ACCLIMATE_PROPOSAL_GROWTH_FLOOR_BYTES",
    "ACCLIMATE_EVALUATION_ABANDON_SECONDS",
];

/// Service-wide singleton advisory lock: migrations, workers and crash recovery.
const QUEUE_LOCK: i64 = 729183421001;
/// Matches QUEUE_LOCK ($1) in pg_locks, which splits a bigint key into two oids.
const QUEUE_LOCK_HELD: &str = "locktype='advisory' AND granted AND objsubid=1
    AND classid=($1::int8 >> 32)::oid AND objid=($1::int8 & 4294967295)::oid";
#[derive(Debug)]
struct ServiceOwnershipLost(&'static str);
impl std::fmt::Display for ServiceOwnershipLost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "service singleton ownership lost: {}", self.0)
    }
}
impl std::error::Error for ServiceOwnershipLost {}
type RunResult = Result<(), Box<dyn std::error::Error>>;

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--check-grants" {
        return check_grants(std::io::stdin().lock());
    }
    if args.len() == 1 && args[0] == "--reset-provider-keys" {
        eprintln!(
            "Error: --reset-provider-keys deletes every stored workspace provider, including its URL, models and API key, and the provider encryption key check. Each workspace administrator must then enter their provider again. To do it, run acclimate-service --reset-provider-keys --confirm"
        );
        return ExitCode::FAILURE;
    }
    let operator_command = matches!(args.as_slice(), [cmd] if cmd == "--create-executor-token" || cmd == "--list-executor-tokens")
        || matches!(args.as_slice(), [cmd,_] if cmd == "--revoke-executor-token" || cmd == "--set-model-provider")
        || matches!(args.as_slice(), [cmd, confirm] if cmd == "--reset-provider-keys" && confirm == "--confirm");
    if !args.is_empty() && !operator_command {
        eprintln!(r#"{{"schemaVersion":1,"valid":false,"code":"command.invalid"}}"#);
        return ExitCode::FAILURE;
    }
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => {
            eprintln!("Error: runtime initialization failed");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(async {
        if operator_command {
            run_operator(&args).await
        } else {
            run().await
        }
    }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            // EX_TEMPFAIL identifies lost singleton ownership to the supervisor.
            let code = if error.is::<ServiceOwnershipLost>() {
                75
            } else {
                1
            };
            eprintln!("Error: {error}");
            ExitCode::from(code)
        }
    }
}

/// Check only the explicitly supplied static grants. This executes before even
/// constructing a Tokio runtime or reading service/provider environment config.
fn check_grants(input: impl Read) -> ExitCode {
    const MAX_INPUT: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    let parsed = if input.take(MAX_INPUT + 1).read_to_end(&mut bytes).is_ok()
        && bytes.len() <= MAX_INPUT as usize
    {
        parse_grants(&bytes).map(|_| ())
    } else {
        Err(INVALID_GRANTS)
    };
    if parsed.is_ok() {
        println!(r#"{{"schemaVersion":1,"valid":true}}"#);
        ExitCode::SUCCESS
    } else {
        // Do not render serde/I/O errors: they can carry operator input.
        eprintln!(r#"{{"schemaVersion":1,"valid":false,"code":"grants.invalid"}}"#);
        ExitCode::FAILURE
    }
}

const INVALID_GRANTS: &str = "invalid ACCLIMATE_AUTH JSON";

fn parse_grants(bytes: &[u8]) -> Result<Vec<Grant>, &'static str> {
    const INVALID: &str = INVALID_GRANTS;
    let entries: Vec<&serde_json::value::RawValue> =
        serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let mut grants = Vec::with_capacity(entries.len());
    for entry in entries {
        // Serde also accepts positional arrays for structs. Static grants require named fields.
        if !entry.get().starts_with('{') {
            return Err(INVALID);
        }
        grants.push(serde_json::from_str(entry.get()).map_err(|_| INVALID)?);
    }
    validate_grants(&grants)?;
    Ok(grants)
}
async fn run_operator(args: &[OsString]) -> RunResult {
    let connect = || async {
        sqlx::PgPool::connect(&required("DATABASE_URL")?)
            .await
            .map_err(|_| std::io::Error::other("database connection failed"))
    };
    if args[0] == "--set-model-provider" {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Provider {
            base_url: String,
            allowed_models: Vec<String>,
            api_key: String,
        }
        let input: Provider = serde_json::from_reader(std::io::stdin().lock().take(1024 * 1024))
            .map_err(|_| std::io::Error::other("invalid model provider document"))?;
        let key = acclimate_service::executor::ProviderKey::from_hex(&required(
            "ACCLIMATE_PROVIDER_ENCRYPTION_KEY",
        )?)?;
        let pool = connect().await?;
        key.verify_stored(&pool).await?;
        key.store(
            &pool,
            &args[1].to_string_lossy(),
            &input.base_url,
            &input.allowed_models,
            &input.api_key,
        )
        .await?;
    } else if args[0] == "--reset-provider-keys" {
        let pool = connect().await?;
        let removed = acclimate_service::executor::reset_provider_keys(&pool).await?;
        println!("{}", serde_json::json!({"removedProviders":removed}));
    } else if args[0] == "--list-executor-tokens" {
        let pool = connect().await?;
        let credentials = acclimate_service::executor::list_credentials(&pool).await?;
        println!("{}", serde_json::Value::Array(credentials));
    } else if let Some(id) = args.get(1) {
        let token_id: uuid::Uuid = id.to_string_lossy().parse()?;
        let pool = connect().await?;
        acclimate_service::executor::revoke_credential(&pool, token_id).await?;
    } else {
        let pool = connect().await?;
        let (id, token) = acclimate_service::executor::create_credential(&pool).await?;
        println!("{}", serde_json::json!({"id":id,"token":token}));
    }
    Ok(())
}

fn validate_internal_bind(value: &str) -> Result<(), std::io::Error> {
    let invalid = || std::io::Error::other("ACCLIMATE_INTERNAL_BIND must be host:port");
    let (host, port) = value.rsplit_once(':').ok_or_else(invalid)?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().is_err()
    {
        return Err(invalid());
    }
    if host.is_empty() || host.bytes().any(|b| b.is_ascii_whitespace()) {
        return Err(invalid());
    }
    if host.contains(':') {
        let inner = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .ok_or_else(invalid)?;
        if inner.parse::<Ipv6Addr>().is_err() {
            return Err(invalid());
        }
    } else if host.contains('[') || host.contains(']') {
        return Err(invalid());
    }
    Ok(())
}

async fn bind_or_abort(
    addr: impl tokio::net::ToSocketAddrs,
    runtime: &RuntimeStatus,
    loop_worker: &mut tokio::task::JoinHandle<()>,
    mail_worker: &mut tokio::task::JoinHandle<()>,
) -> Result<tokio::net::TcpListener, std::io::Error> {
    match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => Ok(listener),
        Err(error) => {
            runtime.begin_draining();
            loop_worker.abort();
            let _ = loop_worker.await;
            mail_worker.abort();
            let _ = mail_worker.await;
            Err(error)
        }
    }
}

fn required(name: &str) -> Result<String, std::io::Error> {
    env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| std::io::Error::other(format!("{name} is required")))
}
async fn run() -> RunResult {
    // Parse all application configuration before connecting or binding. In
    // particular, libpq's implicit local/user database defaults are unsupported.
    for name in REMOVED_SETTINGS {
        if env::var_os(name).is_some() {
            return Err(std::io::Error::other(format!("{name} has been removed")).into());
        }
    }
    let url = required("DATABASE_URL")?;
    if !url.starts_with("postgres://") && !url.starts_with("postgresql://") {
        return Err(
            std::io::Error::other("DATABASE_URL must be an explicit PostgreSQL URL").into(),
        );
    }
    let parsed_url = reqwest::Url::parse(&url)
        .map_err(|_| std::io::Error::other("invalid PostgreSQL DATABASE_URL"))?;
    if parsed_url.host_str().is_none()
        || parsed_url.username().is_empty()
        || parsed_url.path().trim_start_matches('/').is_empty()
        || parsed_url.fragment().is_some()
    {
        return Err(std::io::Error::other(
            "DATABASE_URL must explicitly identify the PostgreSQL host, user and database",
        )
        .into());
    }
    let database_options: PgConnectOptions = url
        .parse()
        .map_err(|_| std::io::Error::other("invalid PostgreSQL DATABASE_URL"))?;
    // URL query parameters can override the authority and path. PostgreSQL
    // treats an empty database override as the role-named database, so validate
    // the effective options as well as the explicitly supplied URL components.
    if database_options.get_host().is_empty()
        || database_options.get_username().is_empty()
        || database_options.get_database().is_none_or(str::is_empty)
    {
        return Err(std::io::Error::other(
            "DATABASE_URL must explicitly identify the PostgreSQL host, user and database",
        )
        .into());
    }
    let grants =
        parse_grants(required("ACCLIMATE_AUTH")?.as_bytes()).map_err(std::io::Error::other)?;
    let access = Arc::new(AccessConfig::from_env(&grants).map_err(std::io::Error::other)?);
    let bind: SocketAddr = env::var("ACCLIMATE_BIND")
        .unwrap_or_else(|_| "127.0.0.1:3000".into())
        .parse()
        .map_err(|_| std::io::Error::other("ACCLIMATE_BIND must be a socket address"))?;
    let internal_bind =
        env::var("ACCLIMATE_INTERNAL_BIND").unwrap_or_else(|_| "127.0.0.1:3001".into());
    validate_internal_bind(&internal_bind)?;
    let key = env::var("ACCLIMATE_PROVIDER_ENCRYPTION_KEY")
        .ok()
        .map(|value| acclimate_service::executor::ProviderKey::from_hex(&value))
        .transpose()?
        .map(Arc::new);
    let provider_http_hosts: Arc<str> = env::var("ACCLIMATE_PROVIDER_HTTP_HOSTS")
        .unwrap_or_default()
        .into();
    let optimizer = acclimate_service::OpenAiModel::from_env()?;
    let db = PgPoolOptions::new()
        .max_connections(32)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(database_options.clone())
        .await?;
    let mut leader_guard = Some(sqlx::PgConnection::connect_with(&database_options).await?);
    let (leader_pid, leader): (i32, bool) =
        sqlx::query_as("SELECT pg_backend_pid(),pg_try_advisory_lock($1)")
            .bind(QUEUE_LOCK)
            .fetch_one(leader_guard.as_mut().unwrap())
            .await?;
    if !leader {
        if let Some(guard) = leader_guard.take() {
            let _ = guard.close().await;
        }
        return Err(std::io::Error::other(
            "another Acclimate service process owns the invitation queue",
        )
        .into());
    }
    // Ownership serializes schema changes and attempt-limited crash recovery.
    sqlx::migrate!("./migrations").run(&db).await?;
    match &key {
        // A different key would fail every lease later, and look like a missing executor.
        Some(key) => key.verify_stored(&db).await?,
        None => eprintln!(
            "WARNING: ACCLIMATE_PROVIDER_ENCRYPTION_KEY is not set. Learning cannot store workspace provider keys until it is set: saving a provider fails with 503, and providers already stored show \"Provider key unavailable\". Set it to 64 hex characters (openssl rand -hex 32) in the service environment and restart."
        ),
    }
    let runtime = Arc::new(RuntimeStatus::new());
    runtime.ownership_acquired();
    let state = AppState {
        db: db.clone(),
        grants: Arc::new(grants),
        access,
        runtime: runtime.clone(),
        optimizer,
        provider_key: key.clone(),
        provider_http_hosts,
    };
    backfill_projects(&state).await?;
    recover_invitation_mail(&state).await?;
    let internal_app = acclimate_service::executor::router(db, key, runtime.clone());
    let app = router(state.clone());
    let mut mail_worker = tokio::spawn(invitation_worker(state.clone()));
    let mut loop_worker = tokio::spawn(learning_worker(state));
    // No socket is opened until the worker has actually entered its task.
    tokio::select! {
        _ = runtime.wait_for_worker() => {},
        result = &mut loop_worker => {
            mail_worker.abort();
            let _ = mail_worker.await;
            return Err(std::io::Error::other(format!("learning worker exited during startup: {result:?}")).into());
        }
        result = &mut mail_worker => {
            loop_worker.abort();
            let _ = loop_worker.await;
            return Err(std::io::Error::other(format!("invitation worker exited during startup: {result:?}")).into());
        }
    }
    let listener = bind_or_abort(bind, &runtime, &mut loop_worker, &mut mail_worker).await?;
    let internal_listener =
        bind_or_abort(&internal_bind, &runtime, &mut loop_worker, &mut mail_worker).await?;
    runtime.mark_initialized();
    let (stop_http, stopped) = tokio::sync::watch::channel(false);
    let mut internal_stop = stopped.clone();
    let mut public_stop = stopped;
    let mut server = tokio::spawn(async move {
        tokio::try_join!(
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = public_stop.changed().await;
                })
                .into_future(),
            axum::serve(internal_listener, internal_app)
                .with_graceful_shutdown(async move {
                    let _ = internal_stop.changed().await;
                })
                .into_future()
        )
        .map(|_| ())
    });
    let mut server_finished = false;
    let mut ownership_lost = false;
    let mut mail_finished = false;
    let mut loop_finished = false;
    // This is the only shutdown coordinator, including signals and fatal exits.
    let result: RunResult = tokio::select! {
        _ = shutdown_signal() => Ok(()),
        result = &mut server => {
            server_finished = true;
            match result { Ok(result) => result.map_err(Into::into), Err(error) => Err(error.into()) }
        },
        result = &mut loop_worker => {
            loop_finished = true;
            Err(std::io::Error::other(format!("learning worker exited unexpectedly: {result:?}")).into())
        },
        result = &mut mail_worker => {
            mail_finished = true;
            Err(std::io::Error::other(format!("invitation mail worker exited unexpectedly: {result:?}")).into())
        },
        reason = monitor_lock(&database_options, &mut leader_guard, &runtime, leader_pid) => {
            ownership_lost = true;
            Err(ServiceOwnershipLost(reason).into())
        },
    };
    runtime.begin_draining();
    if ownership_lost {
        runtime.ownership_lost();
        loop_worker.abort();
        mail_worker.abort();
    }
    let _ = stop_http.send(true);
    let drained = tokio::time::timeout(SHUTDOWN_GRACE, async {
        runtime.settle_claims().await;
        if !loop_finished {
            let _ = (&mut loop_worker).await;
            loop_finished = true;
        }
        if !mail_finished {
            let _ = (&mut mail_worker).await;
            mail_finished = true;
        }
        if !server_finished {
            let _ = (&mut server).await;
            server_finished = true;
        }
    })
    .await
    .is_ok();
    if !loop_finished {
        loop_worker.abort();
        let _ = loop_worker.await;
    }
    if !mail_finished {
        mail_worker.abort();
        let _ = mail_worker.await;
    }
    if !server_finished {
        server.abort();
        let _ = server.await;
    }
    // Close the dedicated lock session only after requests and workers have drained or been cancelled.
    if let Some(mut guard) = leader_guard {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = sqlx::query("SELECT pg_advisory_unlock($1)")
                .bind(QUEUE_LOCK)
                .execute(&mut guard)
                .await;
            let _ = guard.close().await;
        })
        .await;
    }
    if !drained && result.is_ok() {
        return Err(std::io::Error::other(
            "shutdown drain deadline exceeded; remaining tasks cancelled",
        )
        .into());
    }
    result
}

async fn monitor_lock(
    database_options: &PgConnectOptions,
    connection: &mut Option<sqlx::PgConnection>,
    runtime: &RuntimeStatus,
    mut previous_pid: i32,
) -> &'static str {
    let held_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND {QUEUE_LOCK_HELD})"
    );
    let competing_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE {QUEUE_LOCK_HELD} AND pid<>$2
         AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))"
    );
    loop {
        let guard = connection.as_mut().expect("ownership connection assigned");
        let probe = sqlx::query_scalar::<_, bool>(&held_sql)
            .bind(QUEUE_LOCK)
            .fetch_one(guard);
        if !matches!(
            tokio::time::timeout(Duration::from_secs(2), probe).await,
            Ok(Ok(true))
        ) {
            runtime.ownership_uncertain();
            runtime.settle_claims().await;
            // Drop the previous dedicated connection immediately without waiting on a stalled backend.
            drop(connection.take().expect("ownership connection assigned"));
            let mut delay = Duration::from_millis(250);
            loop {
                let reacquire = async {
                    let mut guard = sqlx::PgConnection::connect_with(database_options).await?;
                    let (pid, acquired): (i32, bool) =
                        sqlx::query_as("SELECT pg_backend_pid(),pg_try_advisory_lock($1)")
                            .bind(QUEUE_LOCK)
                            .fetch_one(&mut guard)
                            .await?;
                    if acquired {
                        return Ok::<_, sqlx::Error>((Some((guard, pid)), false));
                    }
                    // A stalled backend can keep its lock until it observes our disconnect.
                    let competing: bool = sqlx::query_scalar(&competing_sql)
                        .bind(QUEUE_LOCK)
                        .bind(previous_pid)
                        .fetch_one(&mut guard)
                        .await?;
                    let _ = guard.close().await;
                    Ok((None, competing))
                };
                match tokio::time::timeout(Duration::from_secs(5), reacquire).await {
                    Ok(Ok((Some((guard, pid)), _))) => {
                        *connection = Some(guard);
                        previous_pid = pid;
                        runtime.ownership_acquired();
                        break;
                    }
                    Ok(Ok((None, true))) => return "another service holds the advisory lock",
                    _ => {
                        tokio::time::sleep(delay).await;
                        delay = (delay * 2).min(Duration::from_secs(10));
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
}

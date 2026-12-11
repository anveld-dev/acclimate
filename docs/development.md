# Run Acclimate locally

If you already have a workspace, start with [Connect an existing agent](getting-started.md). This document covers developing and operating the service.

The Rust service uses PostgreSQL. The TypeScript and Python SDKs deliver versioned content and manage workspaces and learning loops. Start with the local stack and the delivery example. Learning rounds need an optimizer endpoint, a workspace model provider and the rollout executor, which `npm run local:up` starts.

## Configure the app

There is one production identity path, including during development. PostgreSQL 16 stores all service data. The console uses Keycloak through OIDC and HTTPS; browser users need verified sessions and workspace membership. Machine SDK credentials stay separate.

For laptop development, run `npm run local:up` from the checkout. The [local stack guide](https://acclimate.anveld.dev/docs/reference/local-stack) covers prerequisites, Caddy's local CA and the bootstrap login.

Use the [deployment guide](../deploy/README.md) for production hosting and required private configuration. The [console guide](../apps/console/README.md) lists identity settings. Builds need no runtime credentials:

```sh
npm ci --ignore-scripts
npm run build
cargo build --release
```

Inject runtime environment from your secret manager. `npm start` starts the built Rust service, `npm run start:console` starts the built console, and `npm run dev` runs Vite with the same required production configuration. Supply an explicitly provisioned PostgreSQL database and credentials for both processes.

Rust validates PostgreSQL/access/issuer configuration before listening, holds exclusive queue ownership, initializes the schema and registers the workspaces named in explicit machine grants. That registration never grants human membership. The console validates its own required settings before built or development listening. Use the public console URL through the configured TLS proxy, not its private listener.

## Use a local model proxy

The measured runs in the docs used [CLIProxyAPI](https://help.router-for.me/) with a Codex sign-in as the model provider. To reproduce them, pin the proxy to revision [`f5c5681`](https://github.com/router-for-me/CLIProxyAPI/tree/f5c5681a8361c9da53e93c60b6507816eee7468b), which the runs were checked against.

1. In the proxy's configuration file, set `server.port` to `8317`, put a private key of your choice under `access.api-keys` and set `routing.cooldown.disable-cooling: true`. Without it, one rate-limited reply blocks a model for minutes.
2. Sign in, start the proxy and list the model IDs it serves.

   ```sh
   cli-proxy-api -config /private/config.yaml -codex-login
   cli-proxy-api -config /private/config.yaml
   curl -H "Authorization: Bearer <proxy-key>" http://127.0.0.1:8317/v1/models
   ```

3. Start the stack with the models of the recorded runs.

   ```sh
   export ACCLIMATE_PROVIDER_URL=http://127.0.0.1:8317/v1
   export ACCLIMATE_PROVIDER_KEY='<proxy-key>'
   export ACCLIMATE_PROVIDER_MODELS=gpt-6-luna,gpt-6.2-sol
   export ACCLIMATE_MODEL=gpt-6.2-astra
   export ACCLIMATE_MODEL_REASONING_EFFORT=high
   npm run local:up
   ```

`local:up` gives the containers `http://host.docker.internal:8317/v1` and adds that host to `ACCLIMATE_PROVIDER_HTTP_HOSTS`. `env.sh` keeps `127.0.0.1` for the examples, which run on the host. On Linux, `host.docker.internal` is the Docker bridge address, such as `172.17.0.1`, so set the proxy's `server.host` to that address. Binding it to all interfaces also works, but exposes the proxy to your network. One Codex sign-in reaches its rate limits quickly. If rounds fail with `provider-unavailable`, lower `ACCLIMATE_EXECUTOR_CONCURRENCY`.

## Access and startup

The exact operator identities configured for the pinned issuer may create workspaces. To recover an existing machine-created workspace with no human memberships, an operator reviews its exact ID, their verified identity and a reason, then explicitly adopts it. The immutable audit never silently restores access on retry. Other access changes use current workspace admins and verified user IDs.

For a fresh install, point the service at an empty database. Startup applies pending migrations. Before upgrading an existing database, back it up as in [Upgrade and recover](https://acclimate.anveld.dev/docs/operate/upgrades-and-recovery).

Run one Rust process per database and one console process. `/health` is liveness. `/ready` requires database access, ownership, initialization and a live learning worker. Readiness is not a promise of provider availability or queue progress. SIGTERM withdraws readiness, stops new claims and drains within 35 seconds before releasing ownership. A lost ownership connection exits with code 75. Your deployment supervisor restarts it with the same explicit configuration; there is no local launcher recovery mode.

HTTP requests have a 2 MiB limit, 30-second deadline and 64-handler concurrency cap. Mutations and replay outcomes commit together. Existing prepared jobs stay pinned across releases and restarts. Keep database backups and test restoring with matching PostgreSQL tools.

## Publish and consume content

Configure `ACCLIMATE_URL`, `ACCLIMATE_WORKSPACE` and `ACCLIMATE_TOKEN` for the workspace. To publish the first version of a new bundle from a payload file or folder, build the packages and run the `acclimate` command.

```sh
npm run build:packages
npx acclimate publish "$BUNDLE_FILE" --bundle "$BUNDLE_NAME" --create --reason "$INITIAL_RELEASE_REASON"
```

The service creates the bundle, version and release in one operation. The channel defaults to `stable`. Pass `--channel` to choose another.

Set `ACCLIMATE_BUNDLE` to the printed `bundleId`. Pass a task from your application to start a paid Codex session.

```sh
npm run example:codex -- --live "$TASK"
```

The explicit --live flag authorizes a paid Luna turn using the official Codex SDK and existing app authentication. The app fetches a fresh channel mapping, verifies/caches immutable bytes, prepares native files, then starts a fresh read-only session. Only `gpt-6-luna` and `gpt-5.6-luna` are accepted; the default is `gpt-6-luna`. The service never receives Codex credentials. The example requests cancellation after 110 seconds; an SDK error does not prove external termination. Successful completion cleans the prepared inputs, while unconfirmed execution retains them and reports uncertainty. Use the [native repository starter](../examples/native-repository/README.md) for persistent private job locators and explicit quarantine recovery. No new live-provider termination guarantee is claimed.

The cache uses `ACCLIMATE_CACHE` or `~/.cache/acclimate`. Its root must be private. A symlink on the way to it is followed only when root alone could have created it, such as `/tmp` on macOS; any other symlink is refused. `ACCLIMATE_SCOPE` must identify the authenticated application identity consistently; never reuse it across unrelated principals. Refresh does not modify active sessions.

`npm run build:packages` emits JavaScript and type declarations under `dist/`. `npm run build` builds both the packages and web console. To build one tarball, run `npm run build:packages`, create `artifacts/`, and use `npm pack --workspace @anveld/acclimate-sdk --pack-destination artifacts`. Repeat for each plugin you use. Install the SDK and plugin tarballs from the same build in the external application. `npm run pack:verify` builds and retains the tarballs, the Python wheel, SHA256SUMS and a manifest under `artifacts/releases/<version>/` after checking isolated consumers. For another run, choose a new directory with `npm run pack:verify -- --output /new/private/release`. Preparation-only imports work without native peers.

The release workflow attaches the verified SDK, plugin and starter artifacts to a GitHub Release and publishes the container images to GitHub Container Registry. It then requests approval for the npm and PyPI jobs. A registry-only dispatch can retry publication of an existing GitHub Release from the files attached to it. See the [maintainer release instructions](releasing.md).

The independent package imports are `@anveld/acclimate-sdk` and `@anveld/acclimate-{codex,claude,pi,cursor,ai-sdk,openai-agents,langchain}-plugin`. SDK-dependent helpers use `@anveld/acclimate-claude-plugin/native`, `@anveld/acclimate-pi-plugin/native`, and `@anveld/acclimate-cursor-plugin/native`. Install the optional native SDK used by the application. The checked versions are Claude Agent SDK `0.3.325`, `@earendil-works/pi-coding-agent` `1.5.2`, and `@cursor/sdk` `1.3.1`. See the [framework adapter reference](https://acclimate.anveld.dev/docs/reference/typescript-sdk#framework-adapters) for the in-process SDK versions and examples.

Local scripted model checks exercised Codex, Claude and Pi turns. Cursor was checked for file preparation and SDK creation and disposal with a local fixture catalog. Cursor turns and skill discovery remain unverified. The separate `npm run test:codex-session` uses three explicit Luna turns for fresh v1, fresh v2 and resumed v1. It prints marker observations even when expected markers are missing. The external `native-codex` qualification gate checks those observations. A zero exit from the standalone script confirms the turns finished. Inspect the marker fields before treating the run as evidence that the expected resources were used.

## Use Python

Python 3.11+ is required. Run `python -m pip wheel --no-deps --wheel-dir artifacts ./python`, then install the generated wheel in your application. Runtime dependencies are standard library only. Its `AcclimateClient`, `resolve_and_cache`, and `prepare_files` helpers use the same HTTP and payload contracts. The private filesystem helpers require POSIX.

Existing cache/preparation roots must already be private and owned by the current user. Both SDKs reject unsafe existing directories instead of changing their permissions.

## Checks

Install the lint prerequisites in the repository’s development instructions. Use Python 3.11 or later on your PATH as `python3`. The database integration runners below provision disposable clusters and need PostgreSQL server binaries.

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run pack:verify
npm run test:native-starter   # after npm run build:packages
npm run test:local
npm run test:scripts            # every scripts/**/test_*.py unit test; needs behave and the Docker CLI
PYTHONPATH=python python3 -m unittest discover -s python/tests -v
python3 scripts/check-python-package.py
cargo fmt --all --check
scripts/cargo-agent clippy --workspace --locked --all-targets -- -D warnings
python3 scripts/productization/rust_tests.py --pg-bin /path/to/postgresql/bin
PG_BIN=/path/to/postgresql/bin python3 executor/tests/central_learning.py -v
cargo build
npm run test:e2e -- --pg-bin /path/to/postgresql/bin
python3 scripts/productization/container_check.py
```

Plain `cargo test` reports tests that need PostgreSQL as ignored. The Rust test runner above provisions an isolated database and executes the full suite, including those tests.

The central learning gate starts a private PostgreSQL cluster, the service, an executor container, and a scripted model endpoint. It kills and restarts the executor during a live sandbox run and waits for lease expiry. Set `ACCLIMATE_SANDBOX_RUNTIME=runsc` to exercise gVisor on a configured Linux host. Docker Desktop uses plain Docker by default.

The container check builds the Compose stack in a disposable project, signs in through a fixture identity provider, and runs the documented backup, restore, upgrade and rollback commands word for word. It needs Docker and the Playwright Chromium from `scripts/bdd/requirements.txt`, and removes its project, volumes and images when it finishes.

The process-level test checks publication, cache and preparation, release, authorization, rollback and restart persistence. `npm run test:codex` is the separate live Luna-only check: it asks for random values stored only in prepared resources. It does not claim a direct SDK discovery event or cover resumed sessions.

Back up the database before production use, use dump/restore tools matching the server major version, test restoring it, choose retention for private evidence, and keep provider access with its operator. Production configuration is mandatory. Isolated acceptance evidence still does not prove that a particular public deployment or identity provider is ready.

## Behavior tests

Run `npm run test:bdd` to check the current user flows against disposable PostgreSQL, the real Rust service, public SDKs and the built console. Setup, focused runs and coverage limits are in the [behavior test guide](../features/README.md). The command makes no paid model calls and leaves your running app's data alone.

Sign-in has two separate regression gates: `npm run test:identity:protocol` checks generic OIDC failure cases on built/Vite consoles; `npm run test:identity:keycloak` checks the actual Keycloak distribution on both runtimes. Run `npm run test:identity:contracts` for deployment and fixture checks. See [Keycloak test setup](../features/README.md#keycloak-and-sign-in-coverage) for prerequisites and report paths. A fixture pass alone does not qualify Keycloak or a public deployment.

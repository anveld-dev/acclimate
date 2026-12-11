# Disposable production fixtures

`production.service_env()` supplies mandatory production access configuration and
removes ambient service, console and database settings. The caller must supply the
owned database URL and distinct authority credentials. Empty machine grants are valid;
browser identity still requires every production access field.

`productization.qualify.Harness` owns one private PostgreSQL cluster and real Rust
process. Existing fields (`env`, `tokens`, `dir`, `base`, `pg_port`, `project`) remain
available. It waits for `/ready`, never an existing or ambient database. `identity()`
adds a disposable TLS issuer, pins that issuer in the service, and restarts if the
pin changed. Machine tests never need a browser, issuer process or console.

`identity.IdentityFixture(directory)` exposes `issuer`, `client_id`,
`client_secret`, `ca_path`, `cert_path`, `key_path`, `register_client(origin)` and
`close()`. Optional `host`/`bind` support container gates. Its HTTPS discovery,
code exchange, PKCE proof, single-use codes and RS256 JWKS use disposable keys and
subjects that exist only in test code. `TLSProxy(directory, target, api_target)`
exposes `base` and TLS paths; it strips forwarding headers and preserves
Host so the real console must reject noncanonical requests.

`bdd.browser.BrowserFixture` uses that issuer and TLS proxy for built or Vite
console startup, trusts the private issuer certificate through
`NODE_EXTRA_CA_CERTS`, and drives normal `/auth/login` browser authorization.
Disposable Chromium contexts use Playwright's context-wide `ignore_https_errors`
exception while visiting the generated test issuer and proxy. This is not
certificate pinning. Node still verifies HTTPS using the explicit fixture CA; no
production configuration disables TLS verification. `sign_in(context, subject)`
also supports native persistent Chrome contexts. It never injects session cookies.
Operator fixtures explicitly adopt their registered disposable project through the
production audited adoption route; ordinary roles use real memberships.

## Unit tests

`npm run test:scripts` runs every `test_*.py` file below `scripts/`, found by name, and CI
calls it once. A new unit test needs no entry in `package.json` or the workflow. The run needs
`behave` (`scripts/bdd/requirements.txt`), Node and the Docker CLI with Compose, which the
deployment tests use to read the Compose files without starting anything. Keep the
`test_` prefix for tests that need no PostgreSQL server, running Docker daemon, browser or Keycloak;
the gates that need them have other names and their own CI jobs. Pass directories to run a
subset, as `npm run test:local` and `npm run test:identity:contracts` do.

## Missing prerequisites

Locally, the executor gates in `executor/tests/` skip when Docker or the PostgreSQL server
tools are missing. In CI (`CI=true`), or with `ACCLIMATE_TEST_REQUIRE=1`, the same condition
fails the gate, because a skipped gate exits zero having checked nothing.
`ACCLIMATE_TEST_REQUIRE=0` keeps the skips in a shell that sets `CI`.

## After a failure

The fixture logs (`service.log`, `postgres.log`, the console, Keycloak, Mailpit and executor
logs) live in the harness directory, which is deleted on exit. Set
`ACCLIMATE_TEST_ARTIFACTS=/a/directory` to keep copies after a failed gate. Nothing is kept
after a passing one. CI sets the variable and uploads the directory.

`diagnostics.redact()` filters every kept file and every log excerpt in an error message. It
removes the credentials the fixture generated or was given, the values of credential
variables in the caller's environment, and text shaped like a bearer token, URL password,
credential parameter, `NAME_KEY=value` or `password: value` assignment, issued machine token or
long random string. SHA-256 digests, labelled digests and commit SHAs stay readable, so a
64-digit hex token is removed only because the fixture recorded it. A fixture that creates another credential passes
it to `Harness.add_secrets()`. Redaction cannot recognize a short secret that the service
issued and no fixture recorded. Such a value dies with the fixture, but read a kept log
before you share it.

## Run

```sh
npm run test:scripts
python3 -m unittest scripts.testing.test_identity
python3 scripts/testing/console_protocol.py --pg-bin /path/to/postgresql/bin
python3 scripts/productization/rust_tests.py --pg-bin /path/to/postgresql/bin
```

The protocol gate requires current Rust and console builds plus the BDD Playwright
environment. It exercises built and Vite entrypoints with actual discovery,
authorization code, token exchange, JWKS, signatures, state, nonce, replay,
rotation, logout and proxy Host checks. Console process fail-before-listen checks
are owned by `apps/console/tests/console-entrypoints.integration.ts` (the actual production
entrypoint and Vite command, not a wrapper). Test issuer success is protocol
regression evidence, never qualification of a live provider or public deployment.

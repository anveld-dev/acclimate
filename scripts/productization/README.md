# Local product qualification

Both runners create a private PostgreSQL cluster with test-owned credentials on an ephemeral port, run the real Rust binary on another ephemeral port, and stop/delete both on exit. They never load dotenv files or use an existing `DATABASE_URL`. No provider is configured and no model call is made.

After a failed run, set `ACCLIMATE_TEST_ARTIFACTS=/a/directory` to keep redacted copies of the fixture logs. See [After a failure](../testing/README.md#after-a-failure).

```sh
python3 scripts/productization/qualify.py --pg-bin /path/to/postgresql/bin
npm run build --workspace @acclimate/console
npm run test:bdd -- --lane browser --pg-bin /path/to/postgresql/bin
```

`qualify.py` checks workspace scope, immutable version uploads and channel releases. It recovers an upload by its original operation key after service restart and simulated expiration of the short-lived receipt. The same bytes replay, a different principal cannot recover the result, and changed bytes conflict.

It also packs the SDK for an external temporary consumer to resolve the release, fetch an immutable version and prepare content.

`rust_tests.py` runs the service, protocol and provider-address tests against a private cluster, setting all database test variables so new tests do not silently skip. It finds the service's integration test targets in `tests/` at startup, so a new `tests/*.rs` file runs in the parallel batch without an entry. Name a target in `SERIAL_TESTS` only when its tests cannot run side by side. CI runs the executor's own tests in a separate step.


`npm run qualify:local-recovery -- --pg-bin /path/to/postgresql/bin` starts a private PostgreSQL cluster, real Rust backend and built console. It stalls only that cluster's ownership backend, then separately terminates its connection. Both faults must produce backend-only recovery with the same console process and exact stored release; intentional shutdown must succeed. It never changes the user's running database. The same check is part of `npm run test:bdd -- --lane runtime`; process tests also cover exhausted retries, fatal errors, shutdown during backoff and budget reset after stable uptime.

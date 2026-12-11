# Changelog

All notable changes to Acclimate will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Breaking

- Removed production-correction outcomes (`POST /v1/workspaces/{workspaceId}/bundles/{bundleId}/learning/outcomes`, `AcclimateClient.reportLearningOutcome` / `report_learning_outcome`, `LearningOutcomeRequest`, `LearningOutcomeReceipt`, `LearningGrading`, and `job.expect()`). Evaluation suites are managed through task imports, the console, or the task API.
- TypeScript `createAcclimate().job(bundle, options)` no longer accepts `input` or `outcomeId` and no longer exposes `job.outcomeId` or `job.expect()`.
- Python `Acclimate.job(bundle, *, channel="stable")` no longer accepts `input` (passing `input=` raises `TypeError`) and `Job` no longer exposes `outcome_id` or `expect()`.
- The TypeScript SDK no longer exports `TaskExecutionError`, `InfrastructureError`, `ExecutionResult` or `GradeResult`, which were left over from the removed manual comparison. No SDK function threw or returned them.
- Python `Acclimate.job()`, `release()` and `rollback()` and their async forms raise `UsageError` when more than one bundle has the given name, instead of using the first match. This matches the TypeScript SDK.
- Every plugin package now requires Node.js 22.22.0 or later, the same as the SDK.
- The service rejects a judged rollout whose score doesn't match its criteria votes. It no longer accepts a plain 1 or 0 score from executors that predate partial credit.

### Added

- Added RRSI-inspired learning loop guardrails: empirical repeat-rollout noise band (`noiseBand`), lineage-scoped `bestScore`, `passingCaseIds`/`failingCaseIds` regression guards, mean task-token tracking (`meanTaskTokens`) with a relative + absolute floor cost budget, stall/exploration/pruning signals (`regularization`), and automatic incumbent retention (`no-admissible-candidates`) when no evaluated candidate clears the guardrails.
- Added the three TypeScript framework adapter packages `@anveld/acclimate-ai-sdk-plugin`, `@anveld/acclimate-openai-agents-plugin`, and `@anveld/acclimate-langchain-plugin`, in-process prompt/skill/telemetry helpers (`extractBundleSkills`, `selectApprovedMemory`, `renderBundlePrompt`, `createSkillLookup`, `telemetryAttributes`, `telemetryMetadata`, `nativeSource`), and `client.prepare({ ..., materialize: false })` returning a `Delivery` handle without staging temporary files on disk.
- Added Python `materialize=False` support on `AcclimateClient.prepare(...)` (returning `Delivery`), `Acclimate.job(..., version_id=...)`, `asyncio` wrappers (`AsyncAcclimateClient`, `AsyncAcclimate`, `AsyncJob`, `AsyncDelivery`, `AsyncPreparedDelivery`), skill/prompt/telemetry helpers (`extract_bundle_skills`, `select_approved_memory`, `render_bundle_prompt`, `SkillLookup`, `telemetry_attributes`), and zero-dependency framework integrations under `acclimate.integrations` (`claude`, `openai_agents`, `langchain`, `pydantic_ai`).

### Changed

- The service answers 400 `invalid_content` for a bundle file, name or other text that holds a NUL character, and for a path or query parameter that does not parse. These were a 503 and a plain-text 400. Adding a membership for a user who has never signed in is now 404 `not_found`, not 503.
- A learning rollout whose stored bundle version cannot be read fails with the new code `invalid-bundle` and no longer blocks other executor leases. NUL characters in executor-reported model output are stored as U+FFFD.
- `rejectedDirections` in the optimizer context no longer lists a candidate from a failed or stopped round unless the screener or a guardrail had already ruled it out.
- Python SDK retries of keyed mutations now wait with jittered exponential backoff, retry HTTP 429 and honour `Retry-After`, as the TypeScript SDK does.
- Both SDKs accept a cache directory, destination or pull `--config` file on a path through a symlink only root could have created, such as `/tmp` on macOS. Symlinks anyone else could have created are still refused, and a process running as root follows only links held directly in `/`. TypeScript `prepare` results now report the canonical directory.
- `job()` with `offline` now works when the service is unreachable, in both SDKs, once an earlier job with the same cache directory has found the bundle by that name.
- Python framework integrations accept a `Job` or `AsyncJob`, and raise `UsageError` for an input they do not recognise. A Python job reports `prepared` once, however often it is staged or handed to an integration.
- TypeScript `Workspace.role` is typed with the membership roles (`viewer`, `editor`, `admin`, `operator`). `Connection.credentials`, `LearningLoop.optimizerConfigured`, `LearningTask.group` and `LearningRoundSummary.progress`, `reverted`, `confirmedParentScore` and `confirmedAdoptionScore` are required in both SDKs, as in the OpenAPI contract.
- Console sign-in keeps an in-progress sign-in in a sealed browser cookie instead of server memory, so anonymous requests can no longer exhaust it and it survives a restart. Cancelling at the identity provider shows the **Sign in again** page with a 400.
- Console server actions return a general message for unexpected failures and write the cause to stderr as a `console_failure` line with the service request ID. They no longer return the SDK's raw error text.
- A receipt reporter built for another workspace or connection now throws `AcclimateUsageError` from TypeScript `prepare`, `resolveAndCache` and `job()` instead of silently dropping every receipt. Python `prepare`, `resolve_and_cache` and `job()` now raise `UsageError` with field `reporter` the same way, before any request, and also check the workspace when the client has no `connection_id`.
- `CONSOLE_ALLOW_EDITS` now also covers machine tokens, memberships, invitations and workspace creation and adoption. A read-only console refuses them; accepting an invitation still works.
- Executor leasing continues when one admission task or task import cannot be queued: that task is set aside with `check-failed`, or the import fails with `Conversion failed`.
- An expired invitation no longer blocks inviting the same address again, and an expired invitation still waiting to be sent can be resent.
- The provider address check applies the IPv4 rules to IPv4 addresses embedded in IPv6 (NAT64, 6to4 and IPv4-translated forms).
- The executor's gateway limits a call's completion to the remaining token budget and refuses a call when too little budget is left.
- A learning round runs its five proposal calls at once, at most three per workspace. Migration `0031_parallel_proposals.sql` allows this.
- The native repository starter grades under Node's permission model, holds a lease on each running job, and proves a job directory's ownership from its own records, so `jobs list` shows `running` jobs and cleanup survives an agent that changed its workspace.
- Published npm packages no longer include source maps. The maps pointed at source files that are not in the packages.
- Migration `0029_durable_command_requests.sql` drops the unused `legacy_fingerprint` and `legacy_normalized` columns from `durable_commands`.
- `POST /v1/workspaces/{workspaceId}/bundles` now returns `origin` and `sourceLabel`, as bundle listings and bundle setups already did. The OpenAPI `Bundle` schema and the Python `Bundle` type mark both as required.
- The error logged when the service loses its singleton database lock now reads "service singleton ownership lost". The exit code is still 75.
- Python `LearningTask` now types `group`, `source`, `author`, `sourceFile`, `sourceRow`, `confirmedBy`, `admissionReason` and `flagReason`. `Bundle` types `origin` and `sourceLabel`, and `ConnectionObservationPage` is now `Page[ConnectionObservation]`.
- TypeScript `LearningSelection` now types `reasoningEffort`, matching the Python SDK and the HTTP contract.

### Fixed

- A learning enrollment, loop control or rollback that reused an idempotency key another principal had already used failed with 503 `unavailable`. Keys now belong to the caller that sent them, as on every other write.

## [0.3.0] - 2026-11-26

### Breaking

- The SDK is now `@anveld/acclimate-sdk`. Add the `acclimate-` prefix to the four native plugin names under `@anveld` as well. Update dependency names and TypeScript imports when upgrading from `0.2.0`.

## [0.2.0] - 2026-11-26

### Breaking

- The TypeScript SDK and four native plugins now use the `@anveld` npm scope. Replace `@acclimate/sdk` with `@anveld/sdk` and change the scope in each plugin dependency and import to `@anveld`. The package entry points and the `acclimate` command keep their names within the new scope.

### Added

- `examples/gear-returns/` teaches a returns agent a shop's nine-rule policy as tasks arrive in four batches, and scores each release on 60 test tasks the loop never sees. Its recorded run, 48% to 97%, is the chart on the docs home page. Run it with `npm run example:gear-returns`.

### Changed

- The Acclimate mark is now a surveyor's bench mark, an upward arrow under a level line, in the console's favicon and the docs.
- The docs site is set in Recursive, with its monospace for code. The home page charts the gear-returns run as one bar per release; selecting a bar shows that release's `instructions.md` diffed against the one before.

## [0.1.0] - 2026-11-25

The first release, open source under Apache-2.0, with documentation at [acclimate.anveld.dev](https://acclimate.anveld.dev). The service, console, executor and runner images, `@acclimate/sdk`, the four plugin packages, the `acclimate-sdk` Python package and the starter archives are all versioned `0.1.0`; the plugins peer-depend on `@acclimate/sdk` `^0.1.0`.

### Added

- Enrolled bundles run five-sample optimization rounds with screening, evaluation, automatic release on adoption, and private held-out monitoring. The service owns the tasks and the `acclimate-executor` container runs each rollout in a sandbox. The console's **Learning** tab covers setup, task import and review, Try, round history, usage, rollback and revisioned improvement memory.
- An adopted version is reverted automatically when the held-out pass rate falls by at least 10 percentage points or half the previous version's pass rate, whichever is smaller, and at least two tasks go from passing to failing.
- Both SDKs deliver immutable bundles with verified caching. Channel preparation confirms the release online for each job. Exact-version reads can opt into verified cached content after transport failures or HTTP 502, 503 or 504. `systemPrompt(payload)` / `system_prompt(payload)` render a bundle exactly as a learning rollout's system message.
- Applications can pin a job to a verified version and feed back a known answer with `createAcclimate().job(...).expect(...)` in TypeScript or `Acclimate().job(...).expect(...)` in Python. Both SDKs publish and move releases with `release()` and `rollback()`.
- The `acclimate` command in `@acclimate/sdk` has `pull`, `publish`, `release` and `rollback`. It reads `ACCLIMATE_URL`, `ACCLIMATE_WORKSPACE` and `ACCLIMATE_TOKEN` and accepts bundle names. Python has `python -m acclimate pull`.
- Native plugins prepare bundles for Codex, Claude, Pi and Cursor. The native repository starter retains partial diffs when an agent task fails.
- Delivery receipts need only `eventId`, `versionId`, `stage`, `source` and `occurredAt`; the service fills in the rest from the path, the credential and the version.
- Self-hosting is `deploy/init.sh --domain <domain> --email <email>` and `docker compose up -d --build --wait`. `init.sh` writes the secrets to a private directory and the settings to `.env`, and Keycloak's realm import creates the first person. Learning runs under the Compose profile `learning`.
- [OpenAPI](contracts/openapi.json) documents the workspace HTTP API. The [learning contract](contracts/learning.md) covers enrollment, tasks, trials, round history, improvement memory and the [codes a script reads](contracts/learning.md#codes-a-script-reads).
- `npm run local:up` picks free ports, prepares the `local-demo` workspace with one model provider, and writes `env.sh` and `ca-bundle.pem`. `npm run local:trust` trusts the local certificate.
- Two runnable examples in TypeScript and Python: `examples/support-agent/` answers with the released bundle and reports a correction with `job.expect()`, and `examples/ticket-triage/` publishes a bundle, imports 64 labelled tickets and runs the learning loop from one script. [Examples](examples/README.md)
- CI builds the Compose stack and runs the documented backup, restore, upgrade and rollback commands word for word.

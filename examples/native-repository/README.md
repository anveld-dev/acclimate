# Test a coding agent with versioned instructions

Use the native repository helpers to run an installed coding agent against a task and a frozen repository snapshot. This starter stages verified version content, retains the agent’s edits and lets your grader test the solution against the original repository inputs.

Node 22.22+, npm 10+ and Linux/macOS (POSIX) are required. Download the starter archive and checksummed files from a [GitHub Release](https://github.com/anveld-dev/acclimate/releases), or build them with `npm run pack:verify` into `artifacts/releases/<version>/`. Verify `SHA256SUMS` before extraction. Keep the included private `package.json` and `.npmrc`. The manifest establishes the application boundary even when extracted beneath another npm workspace. The npm settings save exact versions, install optional platform packages and turn off install scripts, audit and fund messages.

Install the Acclimate SDK and the plugin for your agent at the same version as the starter. This example uses the Codex plugin from npm.

```sh
app=/absolute/path/to/native-repository-starter
npm install --prefix "$app" @anveld/acclimate-sdk@0.3.0 @anveld/acclimate-codex-plugin@0.3.0
node "$app/verify-install.mjs" codex
```

For an offline installation, use the SDK and plugin tarballs from the verified release directory.

```sh
release=/absolute/path/to/verified-release
app=/absolute/path/to/native-repository-starter
npm install --prefix "$app" --offline "$release/anveld-acclimate-sdk-0.3.0.tgz" "$release/anveld-acclimate-codex-plugin-0.3.0.tgz"
node "$app/verify-install.mjs" codex
```

## Check the installed SDK

Run `node smoke.mjs` from the extracted starter. It stages a fixed one-file payload with the SDK's `prepareFiles`, reads it back and cleans up. It does not load a plugin or your bundle. `node verify-install.mjs claude` (or `codex`, `pi`, `cursor`, `--all`) checks that the SDK and that plugin are installed inside the starter from one release. To check a plugin's layout against your real channel, run the plugin delivery check from **App setup** in the console.

## Run a repository job

The starter is a library: your application calls it. Freeze the source with `freezeSourceInventory`, then call `runRepositoryJob` from `repository-job.mjs` with the plugin's `prepare` from `installedHarness(name)` in `harnesses.mjs` and a `runHarness` that runs the matching adapter (`runCodexTask`, `runClaudeTask`, `runPiTask` or `runCursorTask`), for example in its own process group with `runInProcessGroup` from `harness-process.mjs`. Grade the retained result with `gradeRepositoryTests`.

## Grade the retained result

`gradeRepositoryTests` copies the frozen source and the retained solution files into a fresh temporary directory and calls your `runTests` there. The protected tests come from the frozen source, so an agent that edited its copy of a test is graded against the original.

Grading runs code the agent wrote, outside the agent's sandbox. The default runner, `nodeTestRunner({ testFiles, timeoutMs })`, runs `node --test` under Node's permission model as your user:

- Reads and writes are limited to the grading directory. Tests cannot import packages from outside it.
- Child processes, worker threads, native addons, WASI and the inspector are refused. All test files therefore run in one process (test isolation `none`) and share globals and module state.
- Network access is refused on Node 25 and later. Node 22 and 24 have no network permission, so the tests and the code they import can reach the network there.
- A timeout or cancellation kills the whole process group. Memory and CPU are not limited before the timeout.
- It cannot stop the code from signalling your other processes or from changing other files in the grading directory, such as a test file that has not loaded yet, which affects only this grade.

When your tests need dependencies, a shell or no network on Node 22 or 24, pass `containerTestRunner` from `container-grader.mjs` as `runTests`. It runs your command in a digest-pinned image with no network, a read-only root file system and only the grading directory mounted.

The `jobs`, `check-bundle` and `inventory` commands in `native.mjs` read a private `native.json` beside it. Put the absolute `stateRoot` and `sourceRoot` there. `check-bundle` checks a payload against the agent SDK named by `"harness"` (or each one in `"harnesses"`), Codex by default.

## Durable jobs and recovery

The calling application creates `context.privateJobDirectory/binding.json`. Before launch, the helper verifies that binding, takes the job's lease, writes owner-only `job.json` outside the disposable workspace, records the canonical workspace with its inode and birth time and those of its parent, and fsyncs `launchIntent`. It updates acknowledged handle, confirmed stop, retained-result and cleaned facts only after each event. `job.json` contains private paths/handles; public diagnostic output should use only the opaque job ID.

The lease is `lease.json` in the private job directory. It names the worker's process ID and that process's start time, so a reused process ID never passes for the original worker. The worker creates it before its first `job.json` write and removes it after its last, and cleanup must take it before removing anything. A second worker for the same job directory is refused.

Use the local `jobs` commands to find and recover jobs. Their output contains private paths and handles:

```sh
node native.mjs jobs list                        # every job: state, lease, harness, case, failure.json
node native.mjs jobs inspect JOB_ID              # the job record, process group status and failure.json
node native.mjs jobs cleanup JOB_ID --confirm-stopped
```

`jobs list` reports `running` while a live process holds the lease, whatever the job's facts say. Otherwise a job is `quarantined` (launched, stop not confirmed), `retained`, `interrupted` (stopped before results were retained) or `cleaned`. A lease held on another host, or one whose holder cannot be checked, counts as running.

`cleanup` refuses while a live process holds the lease or the job's recorded process group still exists, and `--confirm-stopped` is your statement that any external provider job also stopped. The library functions remain available: `inspectNativeJob(privateJobDirectory)` and `cleanupQuarantinedJob`, which requires an explicit termination-verification callback. The callback must actually establish that the agent and any external job stopped. PID reuse, age, an old heartbeat and a copied volume do not establish it.

Cleanup proves ownership from `job.json`, never from files inside the workspace: the workspace parent and the workspace must be the directories recorded at prepare time (same inode and, where the file system records it, birth time). An agent can delete files, change modes or lock subdirectories in its workspace without blocking cleanup; cleanup restores owner access to every directory without following symlinks, then removes the tree. A workspace that no longer exists under the recorded parent is already clean, so cleanup is safe to repeat and finishes a removal that stopped partway. A different directory at the recorded path, or a replaced parent such as a restored copy of the state volume, is an ownership error and nothing is removed. Recover against the original state volume. Job records written by earlier releases have no recorded identity and still need their workspace marker, `.acclimate/native-job-owner.json`.

The owner-only artifact directory stores the complete `result.patch`, `output.json`, retained solution files and their manifest. The calling application receives hashes, sizes, declared-file changes, a protected-change count, undeclared changes, a failure summary (reason, code and the private `failure.json` path) when there was one, an opaque job reference and up to 64 KiB of agent output. Larger outputs stay private and the inline `result` becomes null. The private output limit is 8 MiB. Review retained evidence in the private state directory.

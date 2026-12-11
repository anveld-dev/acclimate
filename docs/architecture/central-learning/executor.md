# Executor

**Status: built.** Follow-up work is listed in the [release plan](plan.md#after-the-first-release).

The executor runs each rollout and grades its output. Its internal API is documented in [API and data](api-and-data.md).

## The container

`acclimate-executor` is a second binary, run as its own container in the same Compose stack as the service.

- It has no database access and no optimizer credentials.
- It hosts the gateway. The workspace's provider endpoint and key are stored encrypted by the service and sent with each lease over the internal listener. The executor keeps them in memory only. It never writes them to disk, a log or a sandbox.
- It reaches the service over an internal listener that is not published outside the Compose network and is not routed through the public proxy.
- It authenticates with its own executor token. The token is separate from workspace machine tokens, can be revoked, and identifies the executor in each lease. `acclimate-service --list-executor-tokens` lists the tokens without their secrets.
- It checks its configuration at startup and exits with status 78 and a plain message when it cannot work: a missing or empty credential, a credential the service refuses with 401, an unsupported runtime, a missing runner image, or a failed sandbox preflight. The preflight runs one throwaway sandbox with the rollout's flags and checks that it can read its lease directory and reach the gateway socket.
- It touches a health file after each successful lease request and heartbeat. `acclimate-executor --health` reports stale after 120 seconds, and Compose uses it as the container health check.

Remote executors on other hosts, and the mutual TLS they need, are not planned for the first release.

## Rollouts and leases

When the service queues an evaluation, it writes one `learning_rollouts` row per task and rollout in the same transaction. A trial writes one `learning_trials` row, and its rollouts carry that `trial_id`. The executor works through them:

1. **Lease.** The executor asks for work. The service marks rows `running` with an owner, and returns the bundle payload, the task input, the harness, the pinned models, the limits, the provider endpoint and key, and a per-lease token.
2. **Run.** The executor starts a fresh sandbox, runs the harness inside it and sends heartbeats. The sandbox receives the bundle payload and the task input, and nothing else. A lease whose heartbeats stop is expired.
3. **Grade.** The row moves to `grading`. Grading is a separate step with its own inputs: the output, the gateway log, and the reference and criteria. Those grading inputs never enter the agent's sandbox.
4. **Report.** The executor posts the output and the gateway log, and then one result per rollout: the verdict, judge reasons, judge log and token counts. The service records it and writes an audit entry, as it does for each lease.
5. **Assemble.** When all rollouts of an evaluation have results, the service scores it. Five rollouts per task and the scoring rule are unchanged. See [loop](loop.md).

| Status | Meaning |
| --- | --- |
| `queued` | Waiting for an executor. |
| `running` | An executor holds the lease and is running the harness. |
| `grading` | The harness finished and the grader is running. |
| `scored` | The grader gave a verdict. |
| `converted` | The executor returned task cards for a material conversion batch. |
| `failed` | An infrastructure failure. Not a score. |
| `cancelled` | Its round ended first. |

Rules:

- An expired lease returns to `queued`. A crash therefore requeues one rollout, not a round.
- Only infrastructure failures are retried, once. They are gateway upstream failures, executor crashes, sandbox start failures, and a judge that runs out of budget or returns no valid judgment.
- A rollout whose stored bundle version cannot be read is `failed` with `invalid-bundle` when an executor asks for work, without a retry, and the same request leases the next rollout. The service parses the stored bytes itself, so one unreadable version cannot fail every lease request.
- A lease request also queues the oldest pending admission check and import conversion, each in its own savepoint. A row that fails the same way on every attempt, such as a stored grader that no longer parses or import rows that no longer fit a conversion batch, is closed instead: the task is set aside with `check-failed` and the import fails with `Conversion failed`. The service logs why, and the same request goes on to lease other work. A database outage still fails the request.
- A version stored before file text was checked for NUL characters still leases, because the service can read it. A learning proposal built on it is rejected as malformed unless it rewrites or deletes that file, so the round keeps the incumbent. Release a corrected version to learn from it.
- The service replaces each NUL character in a reported output, gateway log, judge log or reason with U+FFFD, because PostgreSQL cannot store one. Model output that holds a NUL is still graded and recorded.
- An agent that hits its token or time limit is not an infrastructure failure. The rollout is `scored` as a fail. A deadline reached while a gateway request is awaiting the upstream is a `gateway-upstream` infrastructure failure.
- A provider failure that may clear by waiting (429, a 5xx, a transport error or timeout) is `gateway-upstream`. One that will not is `provider-rejected`: another 4xx except the context-length case, which is a scored fail, or a reply the gateway cannot use, such as one without choices, token usage or text.
- **Errors are never scores.** A rollout that fails twice makes its evaluation fail, and a failed incumbent evaluation fails the round. A failed candidate is skipped. A failed initial held-out evaluation completes the round with an error. The worker retries failed baseline and confirmation measurements. A `failed` rollout is never counted as a failed task and never dropped from the count.

Prior art behind these rules: Harbor deleted unfinished runs on resume, so a sleeping laptop lost hours of work. Inspect dropped errored samples from the denominator without saying so.

## Sandboxes

**Every rollout runs in a sandbox, from the first release.** The harness runs inside it, and nothing else does.

- **Fresh per run.** Each rollout gets a new sandbox, destroyed afterward.
- **No network.** The sandbox has no network interface. The gateway is the only way out, and it only reaches a model.
- **Runner image.** The executor ships one pinned runner image holding the built-in `chat` runner. The bundle payload and the task input are mounted read-only. Nothing is installed at run time.
- **Grading is outside.** The reference answer and criteria never enter the agent's sandbox. `exact` and the judge run in the executor process, which runs no user code. A grader sandbox arrives with `check` scripts, the first grader that runs user code. It receives only the files the agent produced.
- **Runtime.** Production uses gVisor (`runsc`). The local Compose stack uses plain Docker and prints a warning that isolation is weaker. This is an operator setting on the executor, not a product mode.
- **Fail closed.** If the configured runtime can't provide the isolation asked for, the startup preflight stops the executor, and a rollout that still cannot start fails as an infrastructure failure. It does not fall back.

The `chat` runner runs no user code, but the bundle it renders is written by the optimizer, and the `codex` harness will run code. Shipping the sandbox first means the later harness reuses isolation that already carries every round.


## The gateway

The gateway is the only path from a rollout to a model. It runs inside the executor, outside every sandbox.

- **Key custody.** It uses the provider key that arrived with the lease and drops it when the lease ends. The key never enters a sandbox, a task or a log.
- **Pass-through.** It forwards request and response bodies unchanged apart from the rules below. It does not translate between APIs. Inspect's proxy translates, and that is where its message-corruption bugs came from.
- **Routes.** The first release allows `POST /chat/completions` only. Anthropic Messages and OpenAI Responses are added later as more pass-through routes.
- **Model list.** A request must name the task model or judge model the round pinned. Anything else is refused.
- **Provider errors.** The gateway makes up to four attempts on transport errors, HTTP 429 and HTTP 5xx. Without Retry-After, delays start at one second and double, with jitter. When the provider sends Retry-After, the gateway waits that long, at most 30 seconds at a time, and keeps asking for up to seven minutes while the provider keeps sending it. A provider that reports itself overloaded can name a wait of five minutes and still answer the next request, so the gateway asks again sooner but does not give up early. The time limit of the rollout, judgment or conversion still applies, and a probe gives up after 60 seconds. A request that ran for the gateway's whole ten-minute request timeout is not sent again. A context overflow or missing or null reply content yields a failing task verdict.
- **Token caps.** It counts prompt and completion tokens against the cap of each rollout and of each judgment or conversion row. It lowers a completion limit the request sets above the remaining budget, in the field the request used. A request without one gets `max_completion_tokens` once at most 4,096 tokens remain; before that the model's own maximum output bounds the reply, because providers refuse a limit above it. A reply cut at that limit counts as reaching the cap. Prompt tokens cannot be limited, so one call can still pass the cap by its prompt. The gateway refuses a call once the budget is spent, or when an earlier call left fewer than 16 tokens. A rollout that reaches its cap is scored as a fail with `token-limit`, and a judgment that reaches its cap is a `judge-budget` failure.
- **No hosted tools.** It refuses provider-hosted tools such as web search and code execution, because they run outside the sandbox. Function tools are allowed.
- **No server-side state.** It forces `store: false` and refuses references to stored responses or conversations.
- **Gateway log.** It writes every request and response. The judge reads the non-system messages from the final request and the final reply, and the optimizer reads it for evolve rollouts only. Neither reads a transcript the agent wrote.

Inside the sandbox the gateway is a Unix socket the executor owns, mounted at `/lease/gateway`. The socket is the only way out of the sandbox. The chat runner sends its request straight to the socket with `node:http`.

The upstream is an OpenAI-compatible endpoint, which today means Codex through CLIProxyAPI.

## The chat harness

`chat` is the first harness and needs no code from the developer. It is a small built-in runner in the runner image, and it runs inside the rollout's sandbox.

1. Render the bundle as the system prompt: instructions as `# path` followed by the text, then skills, then memory.
2. Append the task input: a string as one user message, a `{messages}` list as given, and any other JSON as one user message holding the JSON text.
3. Send one request to the gateway's Unix socket with the round's task model.
4. Take the reply as the output.

Grading follows [tasks and grading](tasks-and-grading.md). Both graders run in the executor, outside the sandbox. `exact` compares with no model. `criteria` calls the loop's judge model through the same gateway, three times.

The harness follows from where the bundle is delivered, so the developer is not asked to choose one.

## Trials

A trial is a Try run from the console, an admission check or a material conversion job. It uses the same lease path, harness, gateway and grader as a round.

- A trial is a `learning_trials` row, apart from rounds. Its rollouts carry the `trial_id`.
- A trial never enters round history, memory or the optimizer's input, and a test asserts it.
- A trial of an evolve task shows the full gateway log to whoever ran it. A trial of a held-out task shows its log only to a person signed in to the console, never to a machine token. See the [custody rules](tasks-and-grading.md#held-out-custody).
- Trials lease ahead of round rollouts so that Try feels immediate.

## Runtime identity

`start_round` already pins the channel head, the task and memory revisions, and the optimizer model and effort. It also pins a runtime identity:

- the executor build;
- the harness and its version;
- the sandbox runtime and the runner image digest, and later the environment image digest;
- the task model, the judge model and the gateway upstream.

An executor leases only rollouts whose pinned runtime it matches. To upgrade, drain the executor, replace it, and let the next round pin the new identity. A round never mixes runtimes, so scores within a round are comparable.

## Later: the codex harness and environments

Coding agents come after the chat harness ships. They reuse the sandbox, lease and gateway that already ship.

- **Environment.** A versioned object made of a base image, a setup script and a stored token the service uses to clone the repository. There is no GitHub app.
- **Build.** The service builds the image, with network on, and caches it by digest. The digest is pinned on the round. Harbor's most persistent operational problem was agents installing themselves at run time, so everything is installed at build.
- **Run.** The agent CLI runs in a fresh no-network sandbox with the bundle installed by the same code that delivery uses, and reaches the model through the gateway's Responses route.
- **Grade.** A `check` script runs in a separate grader sandbox against the agent's output files.

What was considered and is not planned is listed in [plan](plan.md).

## Provider verification

Saving provider settings queues a probe lease. The executor sends one minimal, non-streaming chat completion per model through the gateway transport and reports whether the provider answered and supplied prompt and completion token counts. Probes run outside the sandbox and use the same lease heartbeat as rollouts.

For each upstream attempt the executor checks the endpoint and every resolved address, pins the approved addresses for the connection and disables redirects. An address refusal is reported per model for probes and as a gateway failure for rollout, grade and conversion leases. Failed attempts report the task and judge tokens already recorded.

HTTP 400 or 413 errors indicate context overflow when the error code, type or message contains “context length”, “maximum context”, “context window”, “too many tokens” or “prompt is too long” (case-insensitive, underscores treated as spaces).

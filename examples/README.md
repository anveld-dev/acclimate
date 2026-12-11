# Examples

Each example runs against an Acclimate service. The quickest service is the [local stack](https://acclimate.anveld.dev/docs/reference/local-stack), started with `npm run local:up`. The documentation has a walkthrough for each learning example under [Examples](https://acclimate.anveld.dev/docs/tutorials/first-learning-round).

| Example | Shows | Needs |
| --- | --- | --- |
| [`support-agent/`](support-agent/README.md) | An application that answers with the released bundle and picks up improved releases without a deploy, in TypeScript and Python. | A machine token with read access and an OpenAI-compatible model. |
| [`ticket-triage/`](ticket-triage/README.md) | A script that publishes a bundle, imports 64 labelled tickets, starts the learning loop and reports each round, in TypeScript and Python. | A machine token with read, write and promote, a verified model provider and an optimizer model. |
| [`gear-returns/`](gear-returns/README.md) | A returns desk that learns a shop's hidden policy as new tasks arrive in batches, measured after each batch on a test set the loop never sees. Its run is the chart on the docs home page. | A machine token with read, write and promote, a verified model provider and an optimizer model. |
| [`learning/`](learning/README.md) | 60 support tasks with their own grading criteria, ready to import in the console. | The local stack's **Example agent** bundle. |
| [`delivery-check.ts`](delivery-check.ts), [`delivery_check.py`](../python/examples/delivery_check.py) | Preparing a released version for a connection and reading back the verified files. | A connection and its content-read credential. |
| [`claude-agent.ts`](claude-agent.ts), [`codex-agent.ts`](codex-agent.ts), [`cursor-agent.ts`](cursor-agent.ts) | Running a coding agent on prepared files with the native plugins. See [native integration](native-integration.md). | The agent's SDK and credentials. |
| [`native-repository/`](native-repository/README.md) | A starter that stages an existing repository for Codex, Claude, Cursor or Pi, with an offline replay harness. | Node.js 22.22 or later. |

Run the TypeScript examples from the repository root with `npx tsx`, after `npm ci --ignore-scripts`. The Python examples need Python 3.11 or later and the SDK, installed with `python -m pip install ./python`.

[`self-improvement-memory/experiment.md`](self-improvement-memory/experiment.md) is the plan of a parked experiment on the removed application-side loop. Its code is no longer in the tree.

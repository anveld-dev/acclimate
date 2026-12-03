# @anveld/acclimate-openai-agents-plugin

Deliver versioned Acclimate bundles into the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) (`@openai/agents`).

## Install

Build the SDK and plugin tarballs with `npm run pack:verify` in the Acclimate checkout. Install both tarballs from the same build in your application. The example uses OpenAI Agents SDK 0.23.1.

```sh
npm install /path/to/release/anveld-acclimate-sdk-0.3.0.tgz \
  /path/to/release/anveld-acclimate-openai-agents-plugin-0.3.0.tgz @openai/agents@0.23.1
```

## Use

```ts
import { Agent, Runner } from '@openai/agents';
import { prepare } from '@anveld/acclimate-openai-agents-plugin';

const delivery = await client.prepare({ workspaceId, bundleId, channel: 'stable', materialize: false, reporter });
const prepared = prepare(delivery);
try {
  const agent = new Agent({
    name: 'support-agent',
    instructions: prepared.instructions,
  });
  const runner = new Runner({ traceMetadata: prepared.traceMetadata });
  const detach = prepared.attach(runner);
  try {
    const result = await runner.run(agent, userRequest);
  } finally {
    detach();
  }
} finally {
  await prepared.cleanup();
}
```

For progressive skill reads, pass `{ includeSkillsInPrompt: false }` to `prepare`. Each member of `prepared.skillToolDefinitions` supplies a strict JSON schema and an executor for validated arguments. When registering with `tool()`, wrap the executor so it accepts `unknown` and validates the input before forwarding it. For `readSkill`, require a string `name` and a `filePath` that is a string or `null`. In strict TypeScript, passing the raw definitions directly to `tool()` fails.

The example awaits cleanup in `finally`. If you enable `cleanupOnEnd` with `attach()`, its event listener starts cleanup in the background. Await `prepared.cleanup()` when your application needs to know that release has completed.

# @anveld/acclimate-ai-sdk-plugin

Deliver versioned Acclimate bundles into [Vercel AI SDK](https://ai-sdk.dev/) applications (`generateText`, `streamText`, `ToolLoopAgent`, and `wrapLanguageModel`).

## Install

Build the SDK and plugin tarballs with `npm run pack:verify` in the Acclimate checkout. Install both tarballs from the same build in your application. This example uses AI SDK 6.0.341.

```sh
npm install /path/to/release/anveld-acclimate-sdk-0.3.0.tgz \
  /path/to/release/anveld-acclimate-ai-sdk-plugin-0.3.0.tgz ai@6.0.341
```

## Use

```ts
import { generateText, wrapLanguageModel } from 'ai';
import { prepare } from '@anveld/acclimate-ai-sdk-plugin';

const delivery = await client.prepare({ workspaceId, bundleId, channel: 'stable', materialize: false, reporter });
const prepared = prepare(delivery);
try {
  const model = wrapLanguageModel({ model: baseModel, middleware: prepared.middleware });
  const result = await generateText({
    model,
    prompt: userRequest,
    experimental_telemetry: { isEnabled: true, metadata: { ...prepared.telemetry.metadata } },
  });
} finally {
  await prepared.cleanup();
}
```

Pass `{ includeSkillsInPrompt: false }` to `prepare` and use `tools: prepared.createSkillTools(jsonSchema)`, with `jsonSchema` imported from `ai`, to expose `list_acclimate_skills` and `read_acclimate_skill`. Middleware and this tool registration also work with AI SDK 7.0.187 in local model fixtures.

On AI SDK 7, `experimental_telemetry.metadata` is ignored. To include Acclimate attributes on OpenTelemetry spans, copy `prepared.telemetry.metadata` into `runtimeContext`, allow those keys through `telemetry.includeRuntimeContext`, and register the `@ai-sdk/otel` `OpenTelemetry` integration with its `runtimeContext` option enabled.

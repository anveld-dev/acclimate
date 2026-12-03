# @anveld/acclimate-langchain-plugin

Deliver versioned Acclimate bundles into [LangChain.js and LangGraph.js](https://js.langchain.com/).

## Install

Build the SDK and plugin tarballs with `npm run pack:verify` in the Acclimate checkout. Install both tarballs from the same build in your application. The example uses LangChain Core 1.5.1 and LangGraph 1.7.6.

```sh
npm install /path/to/release/anveld-acclimate-sdk-0.3.0.tgz \
  /path/to/release/anveld-acclimate-langchain-plugin-0.3.0.tgz \
  @langchain/core@1.5.1 @langchain/langgraph@1.7.6
```

## Use

```ts
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { RunnableConfig } from '@langchain/core/runnables';
import { prepare } from '@anveld/acclimate-langchain-plugin';

const delivery = await client.prepare({ workspaceId, bundleId, channel: 'stable', materialize: false, reporter });
const prepared = prepare(delivery);
try {
  const config: RunnableConfig = {
    configurable: { thread_id: jobId },
    metadata: { ...prepared.metadata },
    tags: prepared.tags,
    callbacks: [BaseCallbackHandler.fromMethods(prepared.callbackHandler)],
  };
  const result = await graph.invoke(
    { messages: [prepared.systemMessage, { role: 'user', content: userRequest }] },
    config,
  );
} finally {
  await prepared.cleanup();
}
```

The callback reports the start once per delivery. `prepared.runnableConfig()` also merges these fields at runtime. Its structural callback type is incompatible with LangGraph's `RunnableConfig` under strict TypeScript, so the example constructs the typed config using LangChain's own callback class.

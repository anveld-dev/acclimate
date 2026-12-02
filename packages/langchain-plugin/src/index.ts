import type { DeliveryReceiptRequest } from '../../sdk/src/types.js';
import {
  nativeSource,
  type NativeInput,
  type PrepareInProcessOptions,
  type StrictSkillToolJsonSchema,
} from '../../sdk/src/plugin-prep.js';
import type { BundleSkill } from '../../sdk/src/skills.js';
import type { AcclimateTelemetryAttributes } from '../../sdk/src/telemetry.js';

export type PrepareLangChainOptions = PrepareInProcessOptions;

/** Structural callback handler compatible with `@langchain/core/callbacks/base`. */
export interface AcclimateLangChainCallbackHandler {
  readonly name: 'acclimate_delivery_callback';
  handleChainStart(): Promise<void>;
  handleLLMStart(): Promise<void>;
  handleChatModelStart(): Promise<void>;
}

/** Minimal structural type for a LangChain `CallbackManager`. */
interface CallbackManagerLike {
  copy(additionalHandlers?: unknown[], inheritHandlers?: boolean): CallbackManagerLike;
  addHandler?(handler: unknown, inherit?: boolean): void;
}

function isCallbackManager(value: unknown): value is CallbackManagerLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Partial<CallbackManagerLike>).copy === 'function'
  );
}

export interface LangChainRunnableConfig {
  metadata?: Record<string, unknown>;
  tags?: string[];
  callbacks?: unknown[] | CallbackManagerLike;
  [key: string]: unknown;
}

export interface LangChainSkillToolSpec<TArgs, TResult> {
  name: string;
  description: string;
  schema: StrictSkillToolJsonSchema;
  func(args: TArgs): Promise<TResult>;
}

export interface PreparedLangChainVersion {
  versionId: string;
  digest: string;
  /** Rendered system prompt string. */
  systemPrompt: string;
  /** Message object ready to prepend to LangGraph state messages (`{ role: 'system', content }`). */
  systemMessage: { role: 'system'; content: string };
  /** Structured skills parsed from the bundle. */
  skills: readonly BundleSkill[];
  /** Approved memory files from the bundle. */
  memoryFiles: Array<{ path: string; text: string }>;
  /** Flat metadata for `RunnableConfig.metadata` / LangSmith traces. */
  metadata: AcclimateTelemetryAttributes;
  /** Standard tags (`acclimate`, `acclimate:version:<id>`, and optional channel tag). */
  tags: string[];
  /** Callback handler that fires `reportStarted()` when a chain, LLM, or chat model run begins. */
  callbackHandler: AcclimateLangChainCallbackHandler;
  /** Merge Acclimate metadata, tags, and `callbackHandler` into a LangChain/LangGraph `RunnableConfig`. */
  runnableConfig<T extends LangChainRunnableConfig = LangChainRunnableConfig>(base?: T): T & {
    metadata: Record<string, unknown>;
    tags: string[];
    callbacks: unknown[] | CallbackManagerLike;
  };
  /** Progressive-disclosure skill tool specs ready for `tool()` / `DynamicStructuredTool`. */
  skillTools: {
    listSkills: LangChainSkillToolSpec<Record<string, never>, string>;
    readSkill: LangChainSkillToolSpec<{ name: string; filePath?: string | null }, string>;
  };
  /** Queue the delivery's start receipt when `prepare` received `client.prepare()` output; otherwise null. */
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  /** Release the underlying delivery if one was provided. */
  cleanup(): Promise<void>;
}

/**
 * Prepare a verified Acclimate bundle for LangChain.js and LangGraph.js.
 */
export function prepare(
  input: NativeInput,
  options: PrepareLangChainOptions = {},
): PreparedLangChainVersion {
  const core = nativeSource.prepareInProcess(input, options);
  const { listSkills, readSkill } = core.skillTools;
  const tags = [
    'acclimate',
    `acclimate:bundle:${core.version.version.bundleId}`,
    `acclimate:version:${core.versionId}`,
    ...(core.version.resolution ? [`acclimate:channel:${core.version.resolution.channel}`] : []),
  ];

  const callbackHandler: AcclimateLangChainCallbackHandler = {
    name: 'acclimate_delivery_callback',
    async handleChainStart() {
      core.reportStarted();
    },
    async handleLLMStart() {
      core.reportStarted();
    },
    async handleChatModelStart() {
      core.reportStarted();
    },
  };

  return {
    versionId: core.versionId,
    digest: core.digest,
    systemPrompt: core.systemPrompt,
    systemMessage: { role: 'system', content: core.systemPrompt },
    skills: core.skills,
    memoryFiles: core.memoryFiles,
    metadata: core.telemetry,
    tags,
    callbackHandler,
    runnableConfig<T extends LangChainRunnableConfig = LangChainRunnableConfig>(base?: T) {
      const existingTags = Array.isArray(base?.tags) ? base.tags : [];
      let mergedCallbacks: unknown[] | CallbackManagerLike;
      if (isCallbackManager(base?.callbacks)) {
        const copied = base.callbacks.copy([callbackHandler]);
        if (copied === base.callbacks && typeof copied.addHandler === 'function') {
          copied.addHandler(callbackHandler);
        }
        mergedCallbacks = copied;
      } else {
        const existingCallbacks = Array.isArray(base?.callbacks) ? base.callbacks : [];
        mergedCallbacks = [...existingCallbacks, callbackHandler];
      }
      return {
        ...(base ?? ({} as T)),
        metadata: { ...core.telemetry, ...(base?.metadata ?? {}) },
        tags: [...new Set([...existingTags, ...tags])],
        callbacks: mergedCallbacks,
      };
    },
    skillTools: {
      listSkills: {
        name: listSkills.name,
        description: listSkills.description,
        schema: listSkills.strictSchema,
        async func() {
          return JSON.stringify(await listSkills.execute({}));
        },
      },
      readSkill: {
        name: readSkill.name,
        description: readSkill.description,
        schema: {
          ...readSkill.schema,
          required: readSkill.schema.required ?? ['name'],
        },
        func: readSkill.execute,
      },
    },
    reportStarted: core.reportStarted,
    cleanup: core.cleanup,
  };
}

import {
  nativeSource,
  type BundleSkill,
  type DeliveryReceiptRequest,
  type NativeInput,
  type PrepareInProcessOptions,
  type SkillSummary,
  type StrictSkillToolJsonSchema,
} from '@anveld/acclimate-sdk';

export interface PrepareOpenAiAgentsOptions extends PrepareInProcessOptions {
  /** Automatically call `cleanup()` when `agent_end` / `hooks.onAgentEnd` runs. Defaults to `false`. */
  cleanupOnEnd?: boolean;
}

export interface OpenAiAgentsToolDefinition<TArgs, TResult> {
  name: string;
  description: string;
  parameters: StrictSkillToolJsonSchema;
  execute(args: TArgs): Promise<TResult>;
}

/** Structural lifecycle hooks for custom runners or wrappers. */
export interface OpenAiAgentsHooks {
  onAgentStart(context?: unknown, agent?: unknown): Promise<void>;
  onAgentEnd(context?: unknown, agent?: unknown, output?: unknown): Promise<void>;
}

/** Structural EventEmitter interface matching `@openai/agents` `Agent` and `Runner`. */
export interface OpenAiAgentsEventEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PreparedOpenAiAgentsVersion {
  versionId: string;
  digest: string;
  /** Rendered prompt string for static `Agent({ instructions })`. */
  systemPrompt: string;
  /**
   * Dynamic instructions function for `new Agent({ instructions: prepared.instructions })`.
   * Records `reportStarted()` on invocation and returns `systemPrompt`.
   */
  instructions: (runContext?: unknown, agent?: unknown) => string;
  /** Structured skills parsed from the bundle. */
  skills: readonly BundleSkill[];
  /** Approved memory files from the bundle. */
  memoryFiles: Array<{ path: string; text: string }>;
  /** String-valued metadata map for `new Runner({ traceMetadata: prepared.traceMetadata })`. */
  traceMetadata: Record<string, string>;
  /**
   * Attach `agent_start` (and optional `agent_end` cleanup) listeners to an
   * `@openai/agents` `Agent` or `Runner` EventEmitter. Returns a detach function.
   */
  attach(emitter: OpenAiAgentsEventEmitter): () => void;
  /** Async lifecycle hook callbacks for wrappers that invoke hooks directly. */
  hooks: OpenAiAgentsHooks;
  /**
   * Progressive-disclosure skill tool definitions compatible with OpenAI strict
   * structured outputs (all properties listed in `required`, optional fields nullable).
   */
  skillToolDefinitions: {
    listSkills: OpenAiAgentsToolDefinition<Record<string, never>, SkillSummary[]>;
    readSkill: OpenAiAgentsToolDefinition<{ name: string; filePath: string | null }, string>;
  };
  /** Queue the delivery's start receipt when `prepare` received `client.prepare()` output; otherwise null. */
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  /** Release the underlying delivery if one was provided. */
  cleanup(): Promise<void>;
}

/**
 * Prepare a verified Acclimate bundle for the OpenAI Agents SDK (`@openai/agents`).
 */
export function prepare(
  input: NativeInput,
  options: PrepareOpenAiAgentsOptions = {},
): PreparedOpenAiAgentsVersion {
  const core = nativeSource.prepareInProcess(input, options);
  const { listSkills, readSkill } = core.skillTools;
  const cleanupOnEnd = options.cleanupOnEnd ?? false;

  return {
    versionId: core.versionId,
    digest: core.digest,
    systemPrompt: core.systemPrompt,
    instructions() {
      core.reportStarted();
      return core.systemPrompt;
    },
    skills: core.skills,
    memoryFiles: core.memoryFiles,
    traceMetadata: core.stringTelemetry,
    attach(emitter: OpenAiAgentsEventEmitter) {
      const onStart = () => {
        core.reportStarted();
      };
      const onEnd = () => {
        if (cleanupOnEnd) {
          void core.cleanup().catch(() => {});
        }
      };
      emitter.on('agent_start', onStart);
      if (cleanupOnEnd) emitter.on('agent_end', onEnd);
      return () => {
        (emitter.off ?? emitter.removeListener)?.call(emitter, 'agent_start', onStart);
        if (cleanupOnEnd) {
          (emitter.off ?? emitter.removeListener)?.call(emitter, 'agent_end', onEnd);
        }
      };
    },
    hooks: {
      async onAgentStart() {
        core.reportStarted();
      },
      async onAgentEnd() {
        if (cleanupOnEnd) await core.cleanup();
      },
    },
    skillToolDefinitions: {
      listSkills: {
        name: listSkills.name,
        description: listSkills.description,
        parameters: listSkills.strictSchema,
        execute: listSkills.execute,
      },
      readSkill: {
        name: readSkill.name,
        description: readSkill.description,
        parameters: readSkill.strictSchema,
        execute: readSkill.execute,
      },
    },
    reportStarted: core.reportStarted,
    cleanup: core.cleanup,
  };
}

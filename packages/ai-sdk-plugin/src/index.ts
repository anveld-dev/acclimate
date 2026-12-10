import {
  nativeSource,
  type AcclimateTelemetryAttributes,
  type BundleSkill,
  type DeliveryReceiptRequest,
  type NativeInput,
  type PrepareInProcessOptions,
  type SkillSummary,
  type SkillToolJsonSchema,
} from '@anveld/acclimate-sdk';

export type PrepareAiSdkOptions = PrepareInProcessOptions;

export type AiSdkJsonSchema = SkillToolJsonSchema;

export interface AiSdkSkillTool<TArgs, TResult, TSchema = AiSdkJsonSchema> {
  description: string;
  inputSchema: TSchema;
  execute(args: TArgs): Promise<TResult>;
}

/**
 * Minimal structural type matching Vercel AI SDK `LanguageModelV3Middleware`
 * (`specificationVersion: 'v3'` + `transformParams`).
 */
export interface AcclimateAiSdkMiddleware {
  readonly specificationVersion: 'v3';
  transformParams: <TParams extends { prompt: Array<{ role: string; content: unknown }> }>(options: {
    type: 'generate' | 'stream';
    params: TParams;
  }) => Promise<TParams>;
}

export interface PreparedAiSdkVersion {
  versionId: string;
  digest: string;
  /** Rendered system prompt for `generateText({ system })`, `streamText({ system })`, or `ToolLoopAgent`. */
  system: string;
  /** Instruction-only text, joined by blank lines. */
  instructions: string;
  /** Structured skills parsed from the bundle. */
  skills: readonly BundleSkill[];
  /** Approved memory files from the bundle. */
  memoryFiles: Array<{ path: string; text: string }>;
  /** Spread into `experimental_telemetry` to tag OTel spans with the pinned bundle version. */
  telemetry: { metadata: AcclimateTelemetryAttributes };
  /**
   * Middleware for `wrapLanguageModel({ model, middleware: prepared.middleware })`.
   * Injects or merges the bundle system prompt and records `reportStarted()` on model call.
   */
  middleware: AcclimateAiSdkMiddleware;
  /**
   * Raw progressive-disclosure skill tool definitions. Wrap `inputSchema` with
   * `jsonSchema()` from `'ai'` (or call `createSkillTools(jsonSchema)`) before
   * passing to `generateText({ tools })`.
   */
  skillTools: {
    list_acclimate_skills: AiSdkSkillTool<Record<string, never>, SkillSummary[]>;
    read_acclimate_skill: AiSdkSkillTool<{ name: string; filePath?: string | null }, string>;
  };
  /**
   * Build Vercel AI SDK-ready tool objects by wrapping each tool's raw JSON
   * Schema with `jsonSchema` imported from `'ai'`.
   */
  createSkillTools<TSchema>(wrapSchema: (schema: AiSdkJsonSchema) => TSchema): {
    list_acclimate_skills: AiSdkSkillTool<Record<string, never>, SkillSummary[], TSchema>;
    read_acclimate_skill: AiSdkSkillTool<{ name: string; filePath?: string | null }, string, TSchema>;
  };
  /** Queue the delivery's start receipt when `prepare` received `client.prepare()` output; otherwise null. */
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  /** Release the underlying delivery if one was provided. */
  cleanup(): Promise<void>;
}

/**
 * Prepare a verified Acclimate bundle for Vercel AI SDK (`generateText`,
 * `streamText`, `ToolLoopAgent`, or `wrapLanguageModel`).
 */
export function prepare(
  input: NativeInput,
  options: PrepareAiSdkOptions = {},
): PreparedAiSdkVersion {
  const core = nativeSource.prepareInProcess(input, options);
  const { listSkills, readSkill } = core.skillTools;

  const middleware: AcclimateAiSdkMiddleware = {
    specificationVersion: 'v3',
    async transformParams({ params }) {
      core.reportStarted();
      if (!core.systemPrompt) return params;
      const existing = params.prompt;
      const first = existing[0];
      if (first?.role === 'system' && typeof first.content === 'string') {
        if (first.content === core.systemPrompt || first.content.startsWith(`${core.systemPrompt}\n\n`)) {
          return params;
        }
        return {
          ...params,
          prompt: [
            { ...first, content: `${core.systemPrompt}\n\n${first.content}` },
            ...existing.slice(1),
          ],
        };
      }
      return {
        ...params,
        prompt: [{ role: 'system', content: core.systemPrompt }, ...existing],
      };
    },
  };

  const skillTools: PreparedAiSdkVersion['skillTools'] = {
    list_acclimate_skills: {
      description: listSkills.description,
      inputSchema: listSkills.schema,
      execute: listSkills.execute,
    },
    read_acclimate_skill: {
      description: readSkill.description,
      inputSchema: readSkill.schema,
      execute: readSkill.execute,
    },
  };

  return {
    versionId: core.versionId,
    digest: core.digest,
    system: core.systemPrompt,
    instructions: core.instructions,
    skills: core.skills,
    memoryFiles: core.memoryFiles,
    telemetry: { metadata: core.telemetry },
    middleware,
    skillTools,
    createSkillTools<TSchema>(wrapSchema: (schema: AiSdkJsonSchema) => TSchema) {
      return {
        list_acclimate_skills: {
          description: listSkills.description,
          inputSchema: wrapSchema(listSkills.schema),
          execute: listSkills.execute,
        },
        read_acclimate_skill: {
          description: readSkill.description,
          inputSchema: wrapSchema(readSkill.schema),
          execute: readSkill.execute,
        },
      };
    },
    reportStarted: core.reportStarted,
    cleanup: core.cleanup,
  };
}

/**
 * Convenience wrapper returning only the Vercel AI SDK language-model middleware.
 * Pass a `VerifiedVersion` when you do not own a delivery lifecycle; when
 * passing a `DeliveredVersion` (such as `client.prepare()` output), call
 * `prepare()` instead so your caller retains and awaits `cleanup()`.
 */
export function createAcclimateMiddleware(
  input: NativeInput,
  options: PrepareAiSdkOptions = {},
): AcclimateAiSdkMiddleware {
  return prepare(input, options).middleware;
}

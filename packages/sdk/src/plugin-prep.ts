import type { DeliveryReceiptRequest, VerifiedVersion } from './types.js';
import {
  createIdempotentCleanup,
  extractNativeSource,
  notifyDeliveryPrepared,
  type DeliveredVersion,
  type NativeInput,
  type NativeSource,
} from './delivery-source.js';
import {
  createSkillLookup,
  extractBundleSkills,
  renderBundlePrompt,
  selectApprovedMemory,
  type BundleSkill,
  type SkillLookup,
  type SkillSummary,
} from './skills.js';
import { telemetryAttributes, type AcclimateTelemetryAttributes } from './telemetry.js';

export type { DeliveredVersion, NativeInput, NativeSource };

export interface PrepareInProcessOptions {
  /** Include skill files inline in the rendered system prompt. Defaults to `true`. */
  includeSkillsInPrompt?: boolean;
  /**
   * Restrict memory files included in the rendered prompt and `memoryFiles`.
   * When omitted, all memory files are included. Pass `[]` to omit all memory.
   */
  approvedMemoryPaths?: readonly string[];
}

export interface SkillToolSchemaProperty {
  type: string | string[];
  description: string;
}

export interface SkillToolJsonSchema {
  type: 'object';
  properties: Record<string, SkillToolSchemaProperty>;
  required?: string[];
  additionalProperties: false;
}

export interface StrictSkillToolJsonSchema extends SkillToolJsonSchema {
  required: string[];
}

export interface SkillToolDescriptor<TName extends string, TArgs, TResult> {
  readonly name: TName;
  readonly description: string;
  readonly schema: SkillToolJsonSchema;
  readonly strictSchema: StrictSkillToolJsonSchema;
  execute(args: TArgs): Promise<TResult>;
}

export interface PreparedInProcessBundle {
  readonly version: VerifiedVersion;
  readonly versionId: string;
  readonly digest: string;
  readonly systemPrompt: string;
  readonly instructions: string;
  readonly skills: readonly BundleSkill[];
  readonly memoryFiles: Array<{ path: string; text: string }>;
  readonly telemetry: AcclimateTelemetryAttributes;
  readonly stringTelemetry: Record<string, string>;
  readonly skillTools: {
    readonly listSkills: SkillToolDescriptor<'list_acclimate_skills', Record<string, never>, SkillSummary[]>;
    readonly readSkill: SkillToolDescriptor<
      'read_acclimate_skill',
      { name: string; filePath?: string | null },
      string
    >;
  };
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  cleanup(): Promise<void>;
}

const LIST_SKILLS_DESCRIPTION =
  'List available Acclimate bundle skills with their names, descriptions, and supporting files.';
const READ_SKILL_DESCRIPTION =
  'Read a skill manifest (SKILL.md) or a supporting file from a named Acclimate bundle skill.';
const SKILL_NAME_DESCRIPTION = 'Skill name from list_acclimate_skills.';
const SKILL_FILE_PATH_DESCRIPTION =
  'Optional relative supporting file path inside the skill folder; defaults to SKILL.md.';
const STRICT_SKILL_FILE_PATH_DESCRIPTION =
  'Relative supporting file path inside the skill folder, or null for SKILL.md.';

/**
 * Shared in-process bundle preparation for app-agent framework plugins
 * (Vercel AI SDK, LangChain/LangGraph, OpenAI Agents). Keeps rendering,
 * memory filtering, lazy skill lookup, telemetry attributes and race-free
 * idempotent cleanup in one pure, Node-free seam.
 */
export function prepareInProcessBundle(
  input: NativeInput,
  options: PrepareInProcessOptions = {},
): PreparedInProcessBundle {
  const { version: verified, reportStarted, release } = extractNativeSource(input);
  let systemPrompt: string;
  let instructions: string;
  let memoryFiles: Array<{ path: string; text: string }>;
  let skills: readonly BundleSkill[];
  let telemetry: AcclimateTelemetryAttributes;
  let stringTelemetry: Record<string, string>;
  try {
    systemPrompt = renderBundlePrompt(verified.payload, {
      includeSkills: options.includeSkillsInPrompt ?? true,
      approvedMemoryPaths: options.approvedMemoryPaths,
    });
    instructions = verified.payload.files
      .filter((file) => file.kind === 'instruction')
      .map((file) => file.text)
      .join('\n\n');
    memoryFiles = selectApprovedMemory(verified.payload, options.approvedMemoryPaths);
    skills = Object.freeze(extractBundleSkills(verified.payload));
    telemetry = telemetryAttributes(verified);
    stringTelemetry = Object.fromEntries(
      Object.entries(telemetry).map(([key, value]) => [key, String(value)]),
    );
  } catch (error) {
    // Release any staged delivery handle passed inline so a validation failure never strands its temp dir.
    void release().catch(() => {});
    throw error;
  }
  let cachedLookup: SkillLookup | undefined;
  const getLookup = () => (cachedLookup ??= createSkillLookup(verified.payload));
  const cleanup = createIdempotentCleanup(release);

  const listSchema: SkillToolJsonSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
  const listStrictSchema: StrictSkillToolJsonSchema = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  };
  const readSchema: SkillToolJsonSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: SKILL_NAME_DESCRIPTION },
      filePath: { type: ['string', 'null'], description: SKILL_FILE_PATH_DESCRIPTION },
    },
    required: ['name'],
    additionalProperties: false,
  };
  const readStrictSchema: StrictSkillToolJsonSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: SKILL_NAME_DESCRIPTION },
      filePath: { type: ['string', 'null'], description: STRICT_SKILL_FILE_PATH_DESCRIPTION },
    },
    required: ['name', 'filePath'],
    additionalProperties: false,
  };

  notifyDeliveryPrepared(input);

  return {
    version: verified,
    versionId: verified.version.id,
    digest: verified.version.digest,
    systemPrompt,
    instructions,
    skills,
    memoryFiles,
    telemetry,
    stringTelemetry,
    skillTools: {
      listSkills: {
        name: 'list_acclimate_skills',
        description: LIST_SKILLS_DESCRIPTION,
        schema: listSchema,
        strictSchema: listStrictSchema,
        async execute() {
          return getLookup().listSkills();
        },
      },
      readSkill: {
        name: 'read_acclimate_skill',
        description: READ_SKILL_DESCRIPTION,
        schema: readSchema,
        strictSchema: readStrictSchema,
        async execute({ name, filePath }) {
          return getLookup().readSkill(name, filePath ?? undefined);
        },
      },
    },
    reportStarted,
    cleanup,
  };
}

export type NativeSourceFn = ((input: NativeInput) => NativeSource) & {
  prepareInProcess(input: NativeInput, options?: PrepareInProcessOptions): PreparedInProcessBundle;
};

/**
 * Split plugin input into the verified version plus its optional delivery receipt hooks.
 * Also exposes `nativeSource.prepareInProcess` for in-process framework plugins.
 */
export const nativeSource: NativeSourceFn = Object.assign(
  function nativeSource(input: NativeInput): NativeSource {
    return extractNativeSource(input);
  },
  { prepareInProcess: prepareInProcessBundle },
);

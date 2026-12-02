export { AcclimateClient } from './client.js';
export type { ClientOptions, ChannelOptions, ChannelResult } from './client.js';
export {
  AcclimateError,
  AcclimateUsageError,
  ApiError,
  DeliveryError,
  TransportError,
} from './errors.js';
export type {
  ApiErrorCode,
  DeliveryErrorCode,
  TransportErrorCode,
  UsageErrorCode,
} from './errors.js';
export { resolveAndCache } from './cache.js';
export { validatePayload, fileKindForPath } from './validation.js';
export { verifyPayloadBytes } from './verification.js';
export type { Selection, CachePolicy, OfflinePolicy } from './cache.js';
export { prepareFiles, defaultCacheDir, systemPrompt } from './prepare.js';
export type {
  Delivery,
  PrepareOptions,
  PreparedFiles,
  PreparedFile,
  ResolveDeliveryOptions,
  PrepareDeliveryOptions,
  PreparedDelivery,
} from './prepare.js';
export * from './types.js';
export { createReceiptReporter } from './reporting.js';
export type {
  ReceiptReporterOptions,
  DeliveryObservation,
  DeliveryObserver,
  DeliveryReporter,
} from './reporting.js';
export { TaskExecutionError, InfrastructureError } from './compare.js';
export type { ExecutionResult, GradeResult } from './compare.js';

export { compatibilityIssues, assertCompatible } from './compatibility.js';
export type { CompatibilityIssue } from './compatibility.js';
export { createAcclimate } from './jobs.js';
export type { AcclimateJob, AcclimateOptions, JobOptions } from './jobs.js';
export { payloadDigest } from './release.js';
export type { ReleaseOptions, ReleaseResult, RollbackOptions } from './release.js';
export {
  extractBundleSkills,
  selectApprovedMemory,
  renderBundlePrompt,
  createSkillLookup,
} from './skills.js';
export type {
  BundleSkill,
  BundleSkillFile,
  RenderBundlePromptOptions,
  SkillSummary,
  SkillLookup,
} from './skills.js';
export { telemetryAttributes, telemetryMetadata } from './telemetry.js';
export type { AcclimateTelemetryAttributes } from './telemetry.js';
export { nativeSource } from './plugin-prep.js';
export type {
  DeliveredVersion,
  NativeInput,
  NativeSource,
  NativeSourceFn,
  PrepareInProcessOptions,
  PreparedInProcessBundle,
  SkillToolSchemaProperty,
  SkillToolJsonSchema,
  StrictSkillToolJsonSchema,
  SkillToolDescriptor,
} from './plugin-prep.js';

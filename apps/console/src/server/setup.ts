import { consoleClient } from './console-client';
import { allPages, CHANNEL_READ_CONCURRENCY, mapConcurrent } from './listing';
import { ApiError, validatePayload } from '@anveld/acclimate-sdk';
import { isChannelName } from '../lib/identifiers';
import { closeOperation, exactOperation, lookupOperation } from './exact-operation';
import { setupOperationPath, setupRequest } from '../lib/content-operation';
import { isOperationKey, MAX_OPERATION_BYTES } from '../lib/pending-operation';
import type { BundleSetup, CompatibilityTarget, BundlePayload } from '@anveld/acclimate-sdk';
import {
  actorScope,
  creationRecoveryServiceIdentity,
  requireSession,
  SessionRequiredError,
  scopedEnvironment,
  type BundleScope,
  type Environment,
} from './selection';
import { reportFailure } from './failure-log';

const COMPATIBILITY_TARGETS = new Set<string>(['generic', 'codex', 'claude', 'pi', 'cursor']);
const SETUP_BODY_KEYS = new Set([
  'name',
  'channel',
  'origin',
  'payload',
  'compatibilityTarget',
  'reason',
]);

export type SetupStructuredInput = {
  workspaceId: string;
  compatibilityTarget?: CompatibilityTarget;
  name: string;
  channel: string;
  origin: 'created' | 'imported';
  payload?: BundlePayload;
  key: string;
};

export type SetupFrozenInput = {
  workspaceId: string;
  key: string;
  body: string;
};

export type SetupInput = SetupStructuredInput | SetupFrozenInput;

export type SetupReconcileOutcome =
  | { status: 'committed'; selection: BundleScope }
  | { status: 'closed' }
  | { status: 'not_observed' };

export function setupClient(env: Environment, fetcher: typeof fetch = fetch) {
  requireSession(env);
  return consoleClient(env, fetcher);
}
export function setupError(error: unknown, context = 'setup') {
  if (error instanceof SessionRequiredError) return error.message;
  // A rejected or conflicting request is an answer for the person, not a fault.
  if (!(error instanceof ApiError && [400, 409, 413, 422].includes(error.status)))
    reportFailure(error, context);
  if (error instanceof ApiError && [401, 403].includes(error.status))
    return 'Access denied. Sign in or ask your workspace administrator for access.';
  return 'Could not confirm the service response. Current state is unknown. Refresh to retry; check Releases before repeating a creation.';
}
export async function listSetup(
  env: Environment,
  fetcher: typeof fetch = fetch,
  workspaceOnly = false,
) {
  try {
    const client = setupClient(env, fetcher);
    const projects = await allPages((cursor) => client.listWorkspaces({ limit: 100, cursor }));
    if (workspaceOnly && !projects.some((p) => p.id === env.CONSOLE_WORKSPACE))
      throw new ApiError(403, 'denied', 'Workspace unavailable', '');
    const selectedProject = projects.some((p) => p.id === env.CONSOLE_WORKSPACE)
      ? env.CONSOLE_WORKSPACE
      : projects[0]?.id;
    // One listing per workspace, then one per bundle: bound both so a refresh of a large
    // workspace does not open a request for every bundle at once.
    const listed = await mapConcurrent(
      projects.filter((p) => !workspaceOnly || p.id === selectedProject),
      CHANNEL_READ_CONCURRENCY,
      async (project) => ({
        workspaceId: project.id,
        bundles: await allPages((cursor) => client.listBundles(project.id, { limit: 100, cursor })),
      }),
    );
    const channels = await mapConcurrent(
      listed.flatMap(({ workspaceId, bundles }) =>
        bundles.map((bundle) => ({ workspaceId, bundle })),
      ),
      CHANNEL_READ_CONCURRENCY,
      async ({ workspaceId, bundle }) => ({
        workspaceId,
        bundle,
        channels: await allPages((cursor) =>
          client.listChannels(workspaceId, bundle.id, { limit: 100, cursor }),
        ),
      }),
    );
    return {
      ok: true as const,
      actorScope: actorScope(env),
      serviceIdentity: creationRecoveryServiceIdentity(env),
      projects,
      workspaceId: selectedProject,
      entries: channels,
      canEdit:
        env.CONSOLE_ALLOW_EDITS === 'true' &&
        projects.some((p) => p.id === selectedProject && ['editor', 'admin'].includes(p.role)),
    };
  } catch (error) {
    return {
      ok: false as const,
      requiresSignIn:
        error instanceof SessionRequiredError ||
        (error instanceof ApiError && error.status === 401),
      message: setupError(error, 'setup.list'),
    };
  }
}

function validateSetupBody(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid setup request.');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !SETUP_BODY_KEYS.has(key)))
    throw new Error('Invalid setup request.');
  if (!isChannelName(record.channel))
    throw new Error('Use a channel name with letters, numbers, hyphens or underscores.');
  if (
    typeof record.name !== 'string' ||
    !record.name.trim() ||
    record.name.length > 200 ||
    /[\x00-\x1f\x7f]/.test(record.name)
  )
    throw new Error('Invalid setup request.');
  if (record.origin !== 'created' && record.origin !== 'imported')
    throw new Error('Invalid origin.');
  if (
    record.compatibilityTarget !== undefined &&
    (typeof record.compatibilityTarget !== 'string' ||
      !COMPATIBILITY_TARGETS.has(record.compatibilityTarget))
  )
    throw new Error('Invalid setup request.');
  if (typeof record.reason !== 'string' || !record.reason.trim() || record.reason.length > 1100)
    throw new Error('Invalid setup request.');
  validatePayload(record.payload);
}

export async function createSetup(
  env: Environment,
  input: SetupInput,
  fetcher: typeof fetch = fetch,
) {
  let scoped: Environment;
  let exactBody: string;
  try {
    setupClient(env, fetcher);
    if (env.CONSOLE_ALLOW_EDITS !== 'true') throw new Error('Editing is disabled.');
    if (!isOperationKey(input.key)) throw new Error('Invalid setup request.');
    scoped = scopedEnvironment(env, { workspaceId: input.workspaceId });
    if ('body' in input) {
      if (
        typeof input.body !== 'string' ||
        new TextEncoder().encode(input.body).length > MAX_OPERATION_BYTES
      )
        throw new Error('Invalid setup request.');
      validateSetupBody(JSON.parse(input.body));
      exactBody = input.body;
    } else {
      const request = setupRequest(input);
      validateSetupBody(request);
      exactBody = JSON.stringify(request);
    }
  } catch (error) {
    throw new SetupValidationError(
      error instanceof Error ? error.message : 'Invalid setup request.',
    );
  }
  return exactOperation<BundleSetup>(
    scoped,
    {
      workspaceId: input.workspaceId,
      key: input.key,
      operationPath: setupOperationPath(input.workspaceId),
      body: exactBody,
    },
    fetcher,
  );
}

export async function reconcileSetupOperation(
  env: Environment,
  input: { workspaceId: string; key: string; close?: boolean },
  fetcher: typeof fetch = fetch,
): Promise<SetupReconcileOutcome> {
  const scoped = scopedEnvironment(env, { workspaceId: input.workspaceId });
  const operationPath = setupOperationPath(input.workspaceId);
  const operation = await (input.close ? closeOperation : lookupOperation)(
    scoped,
    { workspaceId: input.workspaceId, key: input.key, operationPath },
    fetcher,
  );
  if (
    operation.status === 'committed' &&
    operation.result &&
    typeof operation.result === 'object' &&
    'bundle' in operation.result &&
    typeof operation.result.bundle?.id === 'string' &&
    typeof operation.result.resolution?.channel === 'string'
  ) {
    return {
      status: 'committed',
      selection: {
        workspaceId: input.workspaceId,
        bundleId: operation.result.bundle.id,
        channel: operation.result.resolution.channel,
      },
    };
  }
  if (operation.status === 'closed') return { status: 'closed' };
  return { status: 'not_observed' };
}

export class SetupValidationError extends Error {}
export function setupFailure(error: unknown) {
  if (error instanceof ApiError && error.status === 409 && error.code === 'operation_closed') {
    return {
      ok: false as const,
      closed: true as const,
      message: 'Earlier operation closed. Review a new creation.',
      uncertain: false,
    };
  }
  const definitive =
    error instanceof SetupValidationError ||
    (error instanceof ApiError && [400, 413, 422].includes(error.status));
  return {
    ok: false as const,
    closed: false as const,
    message:
      error instanceof SetupValidationError ? error.message : setupError(error, 'setup.create'),
    uncertain: !definitive,
  };
}

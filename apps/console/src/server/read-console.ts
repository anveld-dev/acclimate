import type { BundleScope } from './selection';
import { releaseOperationPath } from '../lib/content-operation';
import { createServerFn } from '@tanstack/react-start';
import { setResponseHeader } from '@tanstack/react-start/server';

export const readConsole = createServerFn({ method: 'GET' })
  .validator((input: { scope: BundleScope }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, bundleEnvironment, storeSelection } = await import('./selection');
    const { readChannel } = await import('./channel');
    const env = bundleEnvironment(await requestEnvironment(), data.scope);
    const state = await readChannel(env);
    if (state.status === 'ready') storeSelection(env, data.scope);
    return state;
  });

export const readStoredVersion = createServerFn({ method: 'GET' })
  .validator((input: { versionId: string; scope: BundleScope }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, bundleEnvironment } = await import('./selection');
    const { readVersion } = await import('./release-history');
    return readVersion(bundleEnvironment(await requestEnvironment(), data.scope), data);
  });

export const readReleaseHistory = createServerFn({ method: 'GET' })
  .validator((input: { beforeRevision: string; scope: BundleScope }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, bundleEnvironment } = await import('./selection');
    const { readHistory } = await import('./release-history');
    return readHistory(bundleEnvironment(await requestEnvironment(), data.scope), data);
  });

// Internal audited release transport: the route is always derived from current explicit scope.
export const runReleaseOperation = createServerFn({ method: 'POST' })
  .validator((input: { scope: BundleScope; key: string; body: string }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, bundleEnvironment } = await import('./selection');
    const { exactOperation } = await import('./exact-operation');
    const { ApiError } = await import('@anveld/acclimate-sdk');
    const { reportFailure } = await import('./failure-log');
    try {
      const env = bundleEnvironment(await requestEnvironment(), data.scope);
      if (env.CONSOLE_ALLOW_EDITS !== 'true')
        return {
          ok: false as const,
          closed: false as const,
          message: 'Editing is disabled.',
          uncertain: false,
        };
      const body = JSON.parse(data.body);
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        typeof body.versionId !== 'string' ||
        typeof body.expectedRevision !== 'string' ||
        typeof body.unevaluatedReason !== 'string' ||
        !body.unevaluatedReason.trim() ||
        body.unevaluatedReason.length > 1100 ||
        Object.keys(body).some(
          (k) => !['versionId', 'expectedRevision', 'unevaluatedReason'].includes(k),
        )
      )
        return {
          ok: false as const,
          closed: false as const,
          message: 'Invalid release request.',
          uncertain: false,
        };
      const root = releaseOperationPath(data.scope);
      const promotion = await exactOperation<import('@anveld/acclimate-sdk').Release>(env, {
        workspaceId: data.scope.workspaceId,
        operationPath: root,
        key: data.key,
        body: data.body,
      });
      return { ok: true as const, promotion };
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'operation_closed')
        return {
          ok: false as const,
          closed: true as const,
          message: 'Operation closed. Review a new restore request.',
          uncertain: false,
        };
      if (error instanceof ApiError && error.status === 409 && error.code === 'revision_conflict')
        return {
          ok: false as const,
          closed: false as const,
          message: 'The release changed since you opened this restore.',
          revisionChanged: true as const,
          uncertain: false,
        };
      reportFailure(error, 'release.restore');
      return {
        ok: false as const,
        closed: false as const,
        message: 'The release could not be confirmed. Reconcile or retry this exact operation.',
        // This endpoint also handles replay; an authorization denial cannot settle an earlier write.
        uncertain: true,
      };
    }
  });
export const reconcileReleaseOperation = createServerFn({ method: 'POST' })
  .validator((input: { scope: BundleScope; key: string; close?: boolean }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, bundleEnvironment } = await import('./selection');
    const { lookupOperation, closeOperation } = await import('./exact-operation');
    const { reportFailure } = await import('./failure-log');
    try {
      const env = bundleEnvironment(await requestEnvironment(), data.scope);
      const operationPath = releaseOperationPath(data.scope);
      const operation = await (data.close ? closeOperation : lookupOperation)(env, {
        workspaceId: data.scope.workspaceId,
        operationPath,
        key: data.key,
      });
      return { ok: true as const, operation };
    } catch (error) {
      reportFailure(error, data.close ? 'release.close' : 'release.reconcile');
      return {
        ok: false as const,
        message: 'Recovery outcome unknown. Keep the operation pending.',
      };
    }
  });

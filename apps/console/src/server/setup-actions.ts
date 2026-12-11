import { createServerFn } from '@tanstack/react-start';
import { setResponseHeader } from '@tanstack/react-start/server';
import type { BundleScope } from './selection';
import type { SetupInput } from './setup';

export type SetupReconcileActionResult =
  | { ok: true; status: 'committed'; selection: BundleScope }
  | { ok: true; status: 'closed' | 'not_observed' }
  | { ok: false; message: string };

export const readWorkspaceBundles = createServerFn({ method: 'GET' })
  .validator((input: { workspaceId: string }) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, scopedEnvironment } = await import('./selection');
    const { listSetup } = await import('./setup');
    return listSetup(
      scopedEnvironment(await requestEnvironment(), { workspaceId: data.workspaceId }),
      fetch,
      true,
    );
  });

export const createWorkspaceContent = createServerFn({ method: 'POST' })
  .validator((input: SetupInput) => input)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, storeSelection } = await import('./selection');
    const { createSetup, setupFailure } = await import('./setup');
    try {
      const env = await requestEnvironment();
      const result = await createSetup(env, data);
      const selection = {
        workspaceId: data.workspaceId,
        bundleId: result.bundle.id,
        channel: result.resolution.channel,
      };
      storeSelection(env, selection);
      return { ok: true as const, selection };
    } catch (error) {
      return setupFailure(error);
    }
  });

export const reconcileSetup = createServerFn({ method: 'POST' })
  .validator((input: { workspaceId: string; key: string }) => input)
  .handler(async ({ data }): Promise<SetupReconcileActionResult> => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, storeSelection } = await import('./selection');
    const { reconcileSetupOperation, setupError } = await import('./setup');
    try {
      const env = await requestEnvironment();
      const outcome = await reconcileSetupOperation(env, { ...data, close: false });
      if (outcome.status === 'committed') {
        storeSelection(env, outcome.selection);
        return { ok: true, status: 'committed', selection: outcome.selection };
      }
      return { ok: true, status: outcome.status };
    } catch (error) {
      return { ok: false, message: setupError(error, 'setup.reconcile') };
    }
  });

export const closeSetup = createServerFn({ method: 'POST' })
  .validator((input: { workspaceId: string; key: string }) => input)
  .handler(async ({ data }): Promise<SetupReconcileActionResult> => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { requestEnvironment, storeSelection } = await import('./selection');
    const { reconcileSetupOperation, setupError } = await import('./setup');
    try {
      const env = await requestEnvironment();
      const outcome = await reconcileSetupOperation(env, { ...data, close: true });
      if (outcome.status === 'committed') {
        storeSelection(env, outcome.selection);
        return { ok: true, status: 'committed', selection: outcome.selection };
      }
      return { ok: true, status: outcome.status };
    } catch (error) {
      return { ok: false, message: setupError(error, 'setup.close') };
    }
  });

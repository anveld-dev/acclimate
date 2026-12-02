import type { BundleScope } from '../server/selection';

export function releaseOperationPath(scope: BundleScope): string {
  return `/v1/workspaces/${encodeURIComponent(scope.workspaceId)}/bundles/${encodeURIComponent(scope.bundleId)}/channels/${encodeURIComponent(scope.channel)}/releases`;
}

export function setupOperationPath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/bundle-setups`;
}

export function restoreRequest(
  input: { versionId: string; expectedRevision: string; reason: string },
  scope: BundleScope,
) {
  return {
    operationPath: releaseOperationPath(scope),
    body: JSON.stringify({
      versionId: input.versionId,
      expectedRevision: input.expectedRevision,
      unevaluatedReason: `Manual rollback (not evaluated): ${input.reason.trim()}`,
    }),
  };
}

export function setupRequest(input: {
  name: string;
  channel: string;
  origin: 'created' | 'imported';
  payload?: unknown;
  compatibilityTarget?: string;
}) {
  return {
    name: input.name,
    channel: input.channel,
    origin: input.origin,
    payload: input.payload,
    compatibilityTarget: input.compatibilityTarget || 'generic',
    reason: 'Initial content setup; no model evaluation was run.',
  };
}

export function setupOperationRequest(
  input: {
    name: string;
    channel: string;
    origin: 'created' | 'imported';
    payload?: unknown;
    compatibilityTarget?: string;
  },
  workspaceId: string,
) {
  return {
    operationPath: setupOperationPath(workspaceId),
    body: JSON.stringify(setupRequest(input)),
  };
}

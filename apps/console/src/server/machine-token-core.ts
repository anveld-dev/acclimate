import {
  accessDenied,
  AccessServiceError,
  accessTransport,
  EDITS_DISABLED,
  editsEnabled,
  reportAccessFailure,
} from './access-core';
import type { Environment } from './selection';
import { MACHINE_TOKEN_RIGHTS, type MachineTokenRight } from '../lib/machine-token-rights';
import { isUuid, isWorkspaceId } from '../lib/identifiers';

export type MachineToken = {
  id: string;
  name: string;
  principalId: string;
  rights: MachineTokenRight[];
  secretPrefix: string;
  status: 'active' | 'expired' | 'revoked';
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  rotatedFrom: string | null;
};
export type MachineTokenEvent = {
  tokenId: string;
  tokenName: string;
  action: 'issued' | 'rotated' | 'revoked';
  actorPrincipal: string;
  reason: string | null;
  createdAt: string;
};
export type MachineTokenCommand =
  | { kind: 'list'; workspaceId: string }
  | {
      kind: 'issue';
      workspaceId: string;
      name: string;
      rights: MachineTokenRight[];
      expiresInDays: number;
      reason?: string;
    }
  | { kind: 'rotate'; workspaceId: string; id: string; overlapSeconds: number }
  | { kind: 'revoke'; workspaceId: string; id: string; reason: string };
export type MachineTokenResult =
  | {
      ok: true;
      items?: MachineToken[];
      events?: MachineTokenEvent[];
      /** Returned once, only by issue and rotate. */
      secret?: string;
      token?: MachineToken;
    }
  | { ok: false; message: string; denied?: boolean };

const MACHINE_TOKEN_ERROR_CODES = new Set([
  'invalid_content',
  'not_found',
  'machine_token_limit',
  'machine_token_inactive',
]);

export async function machineTokenCommand(
  env: Environment,
  input: MachineTokenCommand,
  fetcher: typeof fetch = fetch,
): Promise<MachineTokenResult> {
  if (!input || !['list', 'issue', 'rotate', 'revoke'].includes(input.kind))
    return { ok: false, message: 'Invalid token action.' };
  if (!isWorkspaceId(input.workspaceId)) return { ok: false, message: 'Invalid workspace.' };
  // A machine token can carry write and promote rights, so issuing one is a console write.
  if (input.kind !== 'list' && !editsEnabled(env)) return { ok: false, message: EDITS_DISABLED };
  if ('id' in input && !isUuid(input.id)) return { ok: false, message: 'Invalid token.' };
  if (
    input.kind === 'issue' &&
    (!Array.isArray(input.rights) ||
      !input.rights.length ||
      input.rights.some((right) => !MACHINE_TOKEN_RIGHTS.includes(right)))
  )
    return { ok: false, message: 'Choose at least one right.' };
  if (input.kind === 'revoke' && !input.reason?.trim())
    return { ok: false, message: 'Enter a reason for revoking this token.' };
  try {
    const request = accessTransport(env, fetcher);
    const base = `/v1/workspaces/${encodeURIComponent(input.workspaceId)}`;
    if (input.kind === 'list') {
      const [tokens, events] = await Promise.all([
        request(`${base}/machine-tokens`),
        request(`${base}/machine-token-events`),
      ]);
      if (!Array.isArray(tokens?.items) || !Array.isArray(events?.items)) throw new Error();
      return {
        ok: true,
        items: tokens.items,
        events: events.items,
      };
    }
    if (input.kind === 'revoke') {
      const value = await request(`${base}/machine-tokens/${input.id}/revoke`, 'POST', {
        reason: input.reason.trim(),
      });
      return { ok: true, token: value.token };
    }
    const value =
      input.kind === 'issue'
        ? await request(`${base}/machine-tokens`, 'POST', {
            name: input.name.trim(),
            rights: input.rights,
            expiresInDays: input.expiresInDays,
            ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
          })
        : await request(`${base}/machine-tokens/${input.id}/rotate`, 'POST', {
            overlapSeconds: input.overlapSeconds,
          });
    if (typeof value?.secret !== 'string' || !value.token) throw new Error();
    return { ok: true, secret: value.secret, token: value.token };
  } catch (error) {
    if (
      error instanceof AccessServiceError &&
      MACHINE_TOKEN_ERROR_CODES.has(error.code) &&
      error.message
    )
      return { ok: false, message: error.message };
    reportAccessFailure(error, `machine-token.${input.kind}`);
    const denied = accessDenied(error);
    return {
      ok: false,
      ...(denied ? { denied: true } : {}),
      message: denied
        ? 'Only workspace administrators can manage machine tokens.'
        : 'Could not confirm the token change. Refresh the token list before trying again.',
    };
  }
}

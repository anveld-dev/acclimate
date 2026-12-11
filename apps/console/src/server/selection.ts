import { createHash } from 'node:crypto';
import { seal, unseal } from './sealed';
import { rejectObsoleteConsoleModes } from './configuration';
import { getCookie, setCookie } from '@tanstack/react-start/server';
import { isScopeIdentifier } from '../lib/identifiers';
export type Selection = { workspaceId: string; bundleId: string; channel: string };
export type BundleScope = Selection;
export type ResourceScope = { workspaceId: string; bundleId?: string; channel?: string };
export type Environment = Record<string, string | undefined>;
// Scope is supplied by the rendered URL/form, never borrowed from another tab's cookie.
export function scopedEnvironment(env: Environment, scope: ResourceScope): Environment {
  if (
    !scope ||
    !isScopeIdentifier(scope.workspaceId) ||
    [scope.bundleId, scope.channel].some(
      (value) => value !== undefined && !isScopeIdentifier(value),
    )
  )
    throw new Error('Invalid resource scope.');
  return {
    ...env,
    CONSOLE_WORKSPACE: scope.workspaceId,
    CONSOLE_BUNDLE: scope.bundleId,
    CONSOLE_CHANNEL: scope.channel,
  };
}
export function bundleEnvironment(env: Environment, scope: BundleScope): Environment {
  if (!validSelection(scope)) throw new Error('Choose an explicit bundle and channel.');
  return scopedEnvironment(env, scope);
}
const SESSION_COOKIE = 'acclimate_session';
const COOKIE = 'acclimate_selection';
const SELECTION_PURPOSE = 'acclimate-selection';
export function sealSelection(env: Environment, selection: Selection): string {
  return seal(env, SELECTION_PURPOSE, selection);
}
export function openSelection(env: Environment, cookie?: string): Selection | null {
  const value = unseal(env, SELECTION_PURPOSE, cookie);
  return validSelection(value) ? value : null;
}
export function validSelection(value: unknown): value is Selection {
  return (
    !!value &&
    typeof value === 'object' &&
    ['workspaceId', 'bundleId', 'channel'].every((k) =>
      isScopeIdentifier((value as Record<string, unknown>)[k]),
    )
  );
}
export function selectedEnvironment(
  env: Environment,
  cookie?: string,
  session?: string,
): Environment {
  const selection = openSelection(env, cookie);
  return {
    ...env,
    CONSOLE_SESSION_TOKEN: session,
    ...(selection
      ? {
          CONSOLE_WORKSPACE: selection.workspaceId,
          CONSOLE_BUNDLE: selection.bundleId,
          CONSOLE_CHANNEL: selection.channel,
        }
      : {}),
  };
}
export async function requestEnvironment(): Promise<Environment> {
  return selectedEnvironment(process.env, getCookie(COOKIE), getCookie(SESSION_COOKIE));
}
export function storeSelection(env: Environment, selection: Selection) {
  setCookie(COOKIE, sealSelection(env, selection), {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  });
}
export class SessionRequiredError extends Error {
  constructor() {
    super('Sign in to access your workspaces.');
    this.name = 'SessionRequiredError';
  }
}
export function requireSession(env: Environment) {
  rejectObsoleteConsoleModes(env);
  if (!env.CONSOLE_SESSION_TOKEN) throw new SessionRequiredError();
  if (!env.CONSOLE_SERVICE_TOKEN || !env.CONSOLE_SERVICE_URL)
    throw new Error('Console service transport is not configured.');
}

export function actorScope(env: Environment): string {
  return createHash('sha256')
    .update(`${env.CONSOLE_SERVICE_URL || ''}\0${env.CONSOLE_SESSION_TOKEN || ''}`)
    .digest('hex')
    .slice(0, 32);
}

export function creationRecoveryServiceIdentity(env: Environment): string {
  return actorScope({ ...env, CONSOLE_SESSION_TOKEN: undefined });
}

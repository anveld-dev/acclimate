// Only submitted text lives here. Unresolved metadata outlives explicit text forgetting.
const owners = ['releases', 'library'] as const;
export const MAX_OPERATION_BYTES = 2 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOperationKey(key: string): boolean {
  return typeof key === 'string' && UUID.test(key);
}

/** Canonical targets shared by browser recovery and server replay. Authorization stays server-owned. */
export function validateOperationTarget(
  workspaceId: string,
  path: string,
  scope: { workspaceId?: string; bundleId?: string; channel?: string } = {},
) {
  if (
    !/^[A-Za-z0-9_.-]{1,128}$/.test(workspaceId) ||
    workspaceId === '.' ||
    workspaceId === '..' ||
    typeof path !== 'string' ||
    /[%?#\\]/.test(path)
  )
    throw Error('Unsupported durable operation.');
  // The service accepts only the canonical route. Stored records are canonicalised when read.
  const prefix = `/v1/workspaces/${workspaceId}/`;
  if (!path.startsWith(prefix)) throw Error('Operation scope changed.');
  const parts = path.slice(prefix.length).split('/');
  let allowed = parts.length === 1 && parts[0] === 'bundle-setups';
  if (
    parts.length === 5 &&
    parts[0] === 'bundles' &&
    UUID.test(parts[1]) &&
    parts[2] === 'channels' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(parts[3]) &&
    parts[4] === 'releases'
  ) {
    allowed = true;
  }
  if (!allowed || new URL(path, 'http://operation.invalid').pathname !== path)
    throw Error('Unsupported durable operation.');
  if (scope.workspaceId && scope.workspaceId !== workspaceId)
    throw Error('Operation scope changed.');
  if (parts[0] === 'bundles' && scope.bundleId && scope.bundleId !== parts[1])
    throw Error('Operation bundle changed.');
  if (parts[2] === 'channels' && scope.channel && scope.channel !== parts[3])
    throw Error('Operation channel changed.');
}

export type PendingScope = {
  owner: (typeof owners)[number];
  actorScope: string;
  workspaceId: string;
  bundleId?: string;
  channel?: string;
  serviceIdentity: string;
};
export type PendingOperation = {
  version: 1;
  scope: PendingScope;
  action: string;
  key: string;
  createdAt: number;
  body?: string;
};
export type PendingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
const PREFIX = 'acclimate:operation:v1:';
const MAX_AGE = 24 * 60 * 60 * 1000;
function slot(scope: PendingScope) {
  return (
    PREFIX +
    JSON.stringify([
      scope.actorScope,
      scope.serviceIdentity,
      scope.workspaceId,
      scope.bundleId,
      scope.channel,
      scope.owner,
    ])
  );
}

export function loadPending(storage: PendingStorage, scope: PendingScope): PendingOperation | null {
  const raw = storage.getItem(slot(scope));
  if (!raw) return null;
  const record = JSON.parse(raw) as PendingOperation;
  if (
    record.version !== 1 ||
    !record.scope ||
    slot(record.scope) !== slot(scope) ||
    !isOperationKey(record.key) ||
    typeof record.action !== 'string' ||
    !Number.isFinite(record.createdAt)
  )
    throw Error('Invalid recovery record.');
  validateOperationTarget(scope.workspaceId, record.action, scope);
  if (record.body && Date.now() - record.createdAt > MAX_AGE) return forgetPending(storage, scope);
  return record;
}
export function freezePending(
  storage: PendingStorage,
  scope: PendingScope,
  action: string,
  body: unknown,
  key: string = crypto.randomUUID(),
): PendingOperation {
  return freezePendingExact(storage, scope, action, JSON.stringify(body), key);
}

// Accept already serialized requests so recovery replays retain their exact bytes.
export function freezePendingExact(
  storage: PendingStorage,
  scope: PendingScope,
  action: string,
  exact: string | undefined,
  key: string = crypto.randomUUID(),
): PendingOperation {
  try {
    validateOperationTarget(scope.workspaceId, action, scope);
  } catch {
    throw Error('Unsupported pending operation.');
  }
  if (!isOperationKey(key)) throw Error('Invalid operation ID.');
  if (!exact || new TextEncoder().encode(exact).length > MAX_OPERATION_BYTES)
    throw Error('Submitted request exceeds recovery storage limit.');
  JSON.parse(exact);
  const existing = loadPending(storage, scope);
  if (existing) {
    if (existing.key === key && existing.action === action && existing.body === exact)
      return existing;
    throw Error('Resolve or close the earlier operation before submitting another request.');
  }
  const record: PendingOperation = {
    version: 1,
    scope,
    action,
    key,
    createdAt: Date.now(),
    body: exact,
  };
  // Metadata first: if writing text fails, no request may be sent, and uncertainty remains explicit.
  storage.setItem(slot(scope), JSON.stringify({ ...record, body: undefined }));
  storage.setItem(slot(scope), JSON.stringify(record));
  if (storage.getItem(slot(scope)) !== JSON.stringify(record))
    throw Error('Recovery storage could not be verified.');
  return record;
}
export function forgetPending(
  storage: PendingStorage,
  scope: PendingScope,
  expectedKey?: string,
): PendingOperation | null {
  const raw = storage.getItem(slot(scope));
  if (!raw) return null;
  const parsed = JSON.parse(raw) as PendingOperation;
  if (expectedKey !== undefined && parsed.key !== expectedKey) return parsed;
  const record = { ...parsed, body: undefined } as PendingOperation;
  storage.setItem(slot(scope), JSON.stringify(record));
  return record;
}
export function tryForgetPending(
  storage: PendingStorage,
  scope: PendingScope,
  expectedKey?: string,
): { ok: true; operation: PendingOperation | null } | { ok: false } {
  try {
    return { ok: true, operation: forgetPending(storage, scope, expectedKey) };
  } catch {
    return { ok: false };
  }
}
// Only call once a commit, definitive rejection, or authenticated close is confirmed.
// When expectedKey is given, never erase a newer operation frozen into the same slot.
export function resolvePending(
  storage: PendingStorage,
  scope: PendingScope,
  expectedKey?: string,
): boolean {
  if (expectedKey !== undefined) {
    const raw = storage.getItem(slot(scope));
    if (!raw) return true;
    try {
      const stored = JSON.parse(raw) as Partial<PendingOperation>;
      if (stored.key !== expectedKey) return false;
    } catch {
      return false;
    }
  }
  storage.removeItem(slot(scope));
  return true;
}

function preservedPending(
  storage: PendingStorage,
  scope: PendingScope,
  fallback: PendingOperation | null,
): PendingOperation | null {
  try {
    return loadPending(storage, scope);
  } catch {
    return fallback;
  }
}

export type DurableSubmitResponse<T, D = undefined> =
  | { status: 'committed'; value: T }
  | { status: 'closed'; message?: string }
  | { status: 'rejected'; message: string; uncertain: boolean; details?: D };

export type DurableSubmitResult<T, D = undefined> =
  | { status: 'committed'; value: T; replayed: boolean; operation: PendingOperation | null }
  | { status: 'closed'; message?: string; operation: PendingOperation | null }
  | {
      status: 'rejected';
      message: string;
      cleared: boolean;
      operation: PendingOperation | null;
      details?: D;
    }
  | { status: 'body_unavailable'; operation: PendingOperation }
  | { status: 'threw'; error: unknown; operation: PendingOperation | null };

export async function runDurableOperation<T, D = undefined>(options: {
  storage: PendingStorage;
  scope: PendingScope;
  current: PendingOperation | null;
  prepare: () => { operationPath: string; body: string };
  send: (frozen: {
    key: string;
    operationPath: string;
    body: string;
  }) => Promise<DurableSubmitResponse<T, D>>;
  onFrozen?: (operation: PendingOperation) => void;
}): Promise<DurableSubmitResult<T, D>> {
  const { storage, scope, current, prepare, send, onFrozen } = options;
  const replayingUncertain = Boolean(current);
  try {
    let frozen = current ? loadPending(storage, scope) : null;
    if (current && !frozen?.body) {
      return {
        status: 'body_unavailable',
        operation: frozen || { ...current, body: undefined },
      };
    }
    if (!frozen) {
      const wire = prepare();
      frozen = freezePendingExact(storage, scope, wire.operationPath, wire.body);
      onFrozen?.(frozen);
    }
    if (!frozen.body) {
      return { status: 'body_unavailable', operation: frozen };
    }
    const response = await send({
      key: frozen.key,
      operationPath: frozen.action,
      body: frozen.body,
    });
    if (response.status === 'committed') {
      const cleared = resolvePending(storage, scope, frozen.key);
      return {
        status: 'committed',
        value: response.value,
        replayed: replayingUncertain,
        operation: cleared ? null : preservedPending(storage, scope, null),
      };
    }
    if (response.status === 'closed') {
      const cleared = resolvePending(storage, scope, frozen.key);
      return {
        status: 'closed',
        message: response.message,
        operation: cleared ? null : preservedPending(storage, scope, null),
      };
    }
    // Replay-clearance guard: an uncertain earlier submission must never be cleared by a
    // definitive failure on a later replay attempt.
    if (!replayingUncertain && !response.uncertain) {
      const cleared = resolvePending(storage, scope, frozen.key);
      return {
        status: 'rejected',
        message: response.message,
        cleared,
        operation: cleared ? null : preservedPending(storage, scope, null),
        details: response.details,
      };
    }
    const stored = preservedPending(storage, scope, frozen);
    return {
      status: 'rejected',
      message: response.message,
      cleared: false,
      operation: stored && stored.key !== frozen.key ? stored : frozen,
      details: response.details,
    };
  } catch (error) {
    // A failed text-storage write can still leave unresolved metadata. Reload so it stays visible.
    let reloaded: PendingOperation | null = current;
    try {
      reloaded = loadPending(storage, scope);
    } catch {
      // The storage error remains visible and no new request can bypass freezing.
    }
    return { status: 'threw', error, operation: reloaded };
  }
}

export type DurableReconcileResponse<T> =
  | { status: 'committed'; value: T }
  | { status: 'closed' }
  | { status: 'not_observed' }
  | { status: 'failed'; message: string };

export type DurableReconcileResult<T> =
  | { status: 'committed'; value: T; operation: PendingOperation | null }
  | { status: 'closed'; operation: PendingOperation | null }
  | { status: 'not_observed'; operation: PendingOperation }
  | { status: 'failed'; message: string; operation: PendingOperation }
  | { status: 'threw'; error: unknown; operation: PendingOperation };

export async function reconcileDurableOperation<T>(options: {
  storage: PendingStorage;
  scope: PendingScope;
  operation: PendingOperation;
  check: (operation: PendingOperation) => Promise<DurableReconcileResponse<T>>;
}): Promise<DurableReconcileResult<T>> {
  const { storage, scope, operation, check } = options;
  try {
    const response = await check(operation);
    if (response.status === 'committed') {
      const cleared = resolvePending(storage, scope, operation.key);
      return {
        status: 'committed',
        value: response.value,
        operation: cleared ? null : preservedPending(storage, scope, null),
      };
    }
    if (response.status === 'closed') {
      const cleared = resolvePending(storage, scope, operation.key);
      return {
        status: 'closed',
        operation: cleared ? null : preservedPending(storage, scope, null),
      };
    }
    const stored = preservedPending(storage, scope, operation);
    const active = stored && stored.key !== operation.key ? stored : operation;
    if (response.status === 'not_observed') {
      return { status: 'not_observed', operation: active };
    }
    return { status: 'failed', message: response.message, operation: active };
  } catch (error) {
    const stored = preservedPending(storage, scope, operation);
    return {
      status: 'threw',
      error,
      operation: stored && stored.key !== operation.key ? stored : operation,
    };
  }
}

export function clearPendingOperations(storage: PendingStorage = sessionStorage, broadcast = true) {
  if (broadcast && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel('acclimate:pending-purge');
    channel.postMessage('purge');
    channel.close();
  }
  // Account changes erase text while retaining scoped uncertainty for reconciliation.
  for (let i = storage.length - 1; i >= 0; i--) {
    const key = storage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    try {
      const record = JSON.parse(storage.getItem(key)!);
      delete record.body;
      storage.setItem(key, JSON.stringify(record));
    } catch {
      storage.removeItem(key);
    }
  }
}

// Mount once in the signed-in shell/account menu. A logout in any tab purges that tab's text too.
export function listenForPendingPurge(storage: PendingStorage = sessionStorage): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel('acclimate:pending-purge');
  channel.onmessage = () => clearPendingOperations(storage, false);
  return () => channel.close();
}

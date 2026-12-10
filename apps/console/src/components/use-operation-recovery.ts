import { useEffect, useMemo, useRef, useState } from 'react';
import {
  loadPending,
  reconcileDurableOperation,
  runDurableOperation,
  tryForgetPending,
  type DurableReconcileResponse,
  type DurableReconcileResult,
  type DurableSubmitResponse,
  type DurableSubmitResult,
  type PendingOperation,
  type PendingScope,
} from '../lib/pending-operation';

export function useOperationRecovery(
  scope: PendingScope,
  options?: { onStorageUnavailable?: () => void },
) {
  const { owner, actorScope, serviceIdentity, workspaceId, bundleId, channel } = scope;
  const stableScope = useMemo<PendingScope>(
    () => ({
      owner,
      actorScope,
      serviceIdentity,
      workspaceId,
      ...(bundleId !== undefined ? { bundleId } : {}),
      ...(channel !== undefined ? { channel } : {}),
    }),
    [owner, actorScope, serviceIdentity, workspaceId, bundleId, channel],
  );
  const onStorageUnavailableRef = useRef(options?.onStorageUnavailable);
  onStorageUnavailableRef.current = options?.onStorageUnavailable;

  const [operation, setOperation] = useState<PendingOperation | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const scopeVersionRef = useRef(0);

  useEffect(() => {
    scopeVersionRef.current += 1;
    setOperation(null);
    setStorageReady(false);
    try {
      setOperation(loadPending(sessionStorage, stableScope));
      setStorageReady(true);
    } catch {
      onStorageUnavailableRef.current?.();
    }
    return () => {
      scopeVersionRef.current += 1;
    };
  }, [stableScope]);

  async function submit<T, D = undefined>(args: {
    prepare: () => { operationPath: string; body: string };
    send: (frozen: {
      key: string;
      operationPath: string;
      body: string;
    }) => Promise<DurableSubmitResponse<T, D>>;
  }): Promise<DurableSubmitResult<T, D>> {
    const scopeVersion = scopeVersionRef.current;
    const result = await runDurableOperation({
      storage: sessionStorage,
      scope: stableScope,
      current: operation,
      prepare: args.prepare,
      send: args.send,
      onFrozen: (frozen) => {
        if (scopeVersionRef.current === scopeVersion) setOperation(frozen);
      },
    });
    if (scopeVersionRef.current === scopeVersion) {
      setOperation(result.operation);
    }
    return result;
  }

  async function reconcile<T>(
    check: (current: PendingOperation) => Promise<DurableReconcileResponse<T>>,
  ): Promise<DurableReconcileResult<T> | null> {
    if (!operation) return null;
    const scopeVersion = scopeVersionRef.current;
    const result = await reconcileDurableOperation({
      storage: sessionStorage,
      scope: stableScope,
      operation,
      check,
    });
    if (scopeVersionRef.current === scopeVersion) {
      setOperation(result.operation);
    }
    return result;
  }

  function forget(): boolean {
    const result = tryForgetPending(sessionStorage, stableScope, operation?.key);
    if (!result.ok) return false;
    setOperation(result.operation);
    return true;
  }

  return { operation, storageReady, submit, reconcile, forget };
}

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};

/** False on the server and during hydration; true once mounted on the client. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

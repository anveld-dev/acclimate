import { useBackgroundRefresh } from './use-background-refresh';
import { useEffect, useRef, useState } from 'react';
import { learningRequest } from '../server/central-actions';
import type { Provider } from '../lib/central-learning';

export function useModelProvider(workspaceId: string) {
  const [provider, setProvider] = useState<Provider>();
  const [error, setError] = useState('');
  const [interval, setDelay] = useState(3000);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const generationRef = useRef(0);
  useEffect(() => {
    let active = true;
    const generation = ++generationRef.current;
    setProvider(undefined);
    setError('');
    setDelay(3000);
    void learningRequest<Provider>({ workspaceId, action: 'provider' }).then(
      (next) => {
        if (active && generation === generationRef.current) setProvider(next);
      },
      () => {
        if (active && generation === generationRef.current)
          setError('Could not load the workspace model provider.');
      },
    );
    return () => {
      active = false;
      generationRef.current += 1;
    };
  }, [workspaceId]);
  useBackgroundRefresh(
    async () => {
      const targetWorkspace = workspaceId;
      const generation = generationRef.current;
      try {
        const next = await learningRequest<Provider>({
          workspaceId: targetWorkspace,
          action: 'provider',
        });
        if (generation !== generationRef.current || workspaceRef.current !== targetWorkspace) return;
        setProvider(next);
        setError('');
      } finally {
        if (generation === generationRef.current && workspaceRef.current === targetWorkspace) {
          setDelay((n) => Math.min(30000, n * 2));
        }
      }
    },
    {
      enabled: provider?.verification?.status === 'pending',
      interval,
      allowScroll: true,
      allowButtonFocus: true,
    },
  );
  function saved(next: Provider) {
    generationRef.current += 1;
    setProvider({
      ...next,
      verification: next.verification ?? { status: 'pending', models: [], checkedAt: null },
    });
    setDelay(3000);
  }
  return { provider, error, saved };
}

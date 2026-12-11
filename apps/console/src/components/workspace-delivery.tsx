import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronRight, Radio, RefreshCw } from 'lucide-react';
import { ConsoleLink } from './console-link';
import { Button } from './ui/button';
import { PageTitle } from './shared';
import { WorkspaceEmptyState } from './workspace-empty-state';
import { workspaceHref } from '../navigation';
import { readDeliveryObservations } from '../server/delivery-observations-actions';
import type { DeliveryObservationsResult } from '../server/delivery-observations-core';
import { DeliveryApp } from './delivery-app';

/**
 * Combines a refreshed first page with the list on screen. Until the user loads more, the refresh
 * replaces the list. After that it updates loaded apps in place by id, appends apps it adds (such
 * as a linked app from a later page) and keeps the loaded continuation cursor, so a refresh does
 * not discard pages the user loaded. A different workspace or a failed read replaces the list.
 */
export function mergeDeliveryRefresh(
  previous: DeliveryObservationsResult,
  next: DeliveryObservationsResult,
  loadedMore: boolean,
): DeliveryObservationsResult {
  if (!loadedMore || !previous.ok || !next.ok || previous.workspaceId !== next.workspaceId)
    return next;
  const items = new Map(previous.page.items.map((item) => [item.id, item]));
  for (const item of next.page.items) items.set(item.id, item);
  return {
    ...next,
    page: { items: [...items.values()], nextCursor: previous.page.nextCursor },
  };
}

export function WorkspaceDelivery({
  workspaceId,
  initial,
  initialAppId,
  canManage = false,
}: {
  workspaceId: string;
  initialAppId?: string;
  canManage?: boolean;
  initial: DeliveryObservationsResult;
}) {
  const [result, setResult] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const scopeVersionRef = useRef(0);
  const requestSequenceRef = useRef(0);
  const scopeWorkspaceRef = useRef(workspaceId);
  // Set once the user loads a further page; a refresh then keeps the pages already loaded.
  const loadedMoreRef = useRef(false);
  useEffect(() => {
    if (scopeWorkspaceRef.current !== workspaceId) {
      scopeWorkspaceRef.current = workspaceId;
      scopeVersionRef.current += 1;
      loadedMoreRef.current = false;
      setResult(initial);
      setError('');
      setBusy(false);
      return;
    }
    // Loader refreshes (a ?connection= link or the shell's periodic read) keep loaded pages.
    setResult((previous) => mergeDeliveryRefresh(previous, initial, loadedMoreRef.current));
    if (initial.ok) setError('');
  }, [initial, workspaceId]);
  useEffect(
    () => () => {
      scopeVersionRef.current += 1;
    },
    [],
  );
  async function load(cursor?: string) {
    if (busy) return;
    const scopeVersion = scopeVersionRef.current;
    const sequence = ++requestSequenceRef.current;
    setBusy(true);
    setError('');
    try {
      const next = await readDeliveryObservations({
        data: { workspaceId, cursor, connectionId: cursor ? undefined : initialAppId },
      });
      if (scopeVersion !== scopeVersionRef.current || sequence !== requestSequenceRef.current) return;
      if (!cursor) {
        setResult((previous) => mergeDeliveryRefresh(previous, next, loadedMoreRef.current));
        setRefresh((value) => value + 1);
      } else {
        setResult((previous) => {
          if (!previous.ok || !next.ok || previous.workspaceId !== next.workspaceId) return next;
          const items = new Map(previous.page.items.map((item) => [item.id, item]));
          for (const item of next.page.items) items.set(item.id, item);
          return { ...next, page: { ...next.page, items: [...items.values()] } };
        });
        if (next.ok) loadedMoreRef.current = true;
      }
    } catch {
      if (scopeVersion === scopeVersionRef.current && sequence === requestSequenceRef.current) {
        setError('Delivery observations could not be refreshed. Current delivery is unknown.');
      }
    } finally {
      if (scopeVersion === scopeVersionRef.current && sequence === requestSequenceRef.current) {
        setBusy(false);
      }
    }
  }
  const apps = result.ok ? result.page.items : [];
  // Without an explicit choice, open the app with the most recent report rather than
  // an arbitrary first row that may have nothing to show.
  const selected = initialAppId
    ? apps.find((app) => app.id === initialAppId)
    : apps.reduce<(typeof apps)[number] | undefined>((best, app) => {
        const time = Date.parse(app.latestObservation?.receivedAt ?? '');
        const bestTime = Date.parse(best?.latestObservation?.receivedAt ?? '');
        return !best || (Number.isFinite(time) && !(time <= bestTime)) ? app : best;
      }, undefined);
  const home = workspaceHref(workspaceId, 'delivery');
  return (
    <section className="workspace-delivery space-y-4">
      <PageTitle
        title="Delivery"
        description="Compare the version an app reported with its current channel release."
        actions={
          <Button type="button" variant="outline" onClick={() => void load()} disabled={busy}>
            <RefreshCw aria-hidden="true" />
            {busy ? 'Loading observations…' : 'Refresh observations'}
          </Button>
        }
      />
      {error && <p role="alert">{error}</p>}
      {!result.ok ? (
        <p role="alert">{result.message}</p>
      ) : !apps.length ? (
        <WorkspaceEmptyState
          icon={Radio}
          title="No delivery reports yet"
          description="A connected app can report which bundle version it fetched. Until one does, Acclimate can't confirm what your apps are running."
          steps={
            canManage
              ? [
                  'Create a connection for the app’s bundle and channel.',
                  'Give the app its connection credential.',
                  'Turn on optional reporting so the app sends a receipt after each fetch.',
                ]
              : undefined
          }
          actions={
            <Button asChild variant={canManage ? 'default' : 'outline'}>
              <ConsoleLink href={workspaceHref(workspaceId, canManage ? 'connections' : 'bundles')}>
                {canManage ? 'Set up a connection' : 'Browse bundles'}
                <ArrowRight aria-hidden="true" />
              </ConsoleLink>
            </Button>
          }
        />
      ) : (
        <>
          <div className="delivery-station">
            <nav aria-label="Connected apps" className="delivery-app-directory">
              <h2>
                Connected apps <span>{apps.length}</span>
              </h2>
              <ul>
                {apps.map((app) => {
                  const href = home + '?connection=' + encodeURIComponent(app.id) + '#delivery-app';
                  return (
                    <li key={app.id}>
                      <ConsoleLink
                        className="delivery-app-select"
                        href={href}
                        aria-current={selected?.id === app.id ? 'true' : undefined}
                      >
                        <Radio size={15} aria-hidden="true" />
                        <span>
                          <strong>{app.displayName}</strong>
                          <small>
                            {app.latestObservation
                              ? app.latestObservation.stage
                              : 'Nothing reported within retention'}{' '}
                            · {app.channel}
                          </small>
                        </span>
                        <ChevronRight size={14} aria-hidden="true" />
                      </ConsoleLink>
                    </li>
                  );
                })}
              </ul>
              {result.page.nextCursor && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => void load(result.page.nextCursor!)}
                >
                  Load more connections
                </Button>
              )}
            </nav>
            {selected ? (
              <div key={selected.id}>
                <DeliveryApp
                  key={selected.id + ':' + refresh}
                  app={selected}
                  workspaceId={workspaceId}
                  canManage={canManage}
                />
              </div>
            ) : (
              <div className="p-4">
                <p role="alert">This app is unavailable in the workspace.</p>
                <ConsoleLink href={home} className="underline">
                  View connected apps
                </ConsoleLink>
              </div>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            A delayed observation can refer to an older version.
          </p>
        </>
      )}
    </section>
  );
}

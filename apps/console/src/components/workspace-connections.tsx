import { useEffect, useRef, useState } from 'react';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { ArrowUpRight } from 'lucide-react';
import type { ConnectionCredential, DeliveryReceipt, Page } from '@anveld/acclimate-sdk';
import { isCurrentDelivery } from '../lib/delivery-release';
import { connectionHref as scopedConnectionHref } from '../lib/connection-navigation';
import { credentialShellExports } from '../lib/credential-exports';
import {
  credentialRecoveryKey,
  readCredentialRecovery,
  saveCredentialRecovery,
  type CredentialRecovery,
} from '../lib/credential-recovery';
import { bundleHref, workspaceHref } from '../navigation';
import { readConnections, runConnectionCommand } from '../server/integration-actions';
import type {
  ConnectionCommand,
  ConnectionsResult,
  ConnectionsState,
  IntegrationCommand,
} from '../server/integration-core';
import { readLearningChannel } from '../server/learning-loop';
import {
  ConnectionCredentialsTab,
  type CredentialKind,
} from './connection-credentials-tab';
import { ConnectionDialogs } from './connection-dialogs';
import {
  ConnectionDirectory,
  ConnectionFilterSummary,
  filterConnections,
} from './connection-directory';
import { ConnectionReports } from './connection-reports';
import { ConnectionSettingsTab } from './connection-settings-tab';
import { ConnectionSetupTab } from './connection-setup-tab';
import { ConsoleLink, consoleDestination } from './console-link';
import { CopyButton } from './copy-button';
import { PageHeader } from './page-header';
import { ReceiptTime } from './receipt-time';
import { PageTitle } from './shared';
import { StatusBadge } from './status-badge';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { Textarea } from './ui/textarea';
import { WorkspaceMenuButton } from './workspace-chrome';

const preventDismiss = (event: Event) => event.preventDefault();

/**
 * Props for a dialog that shows a one-time secret. Escape, a click outside and the corner close
 * button would discard a secret that cannot be shown again, so they are disabled.
 */
export const oneTimeSecretDialogGuards = {
  showCloseButton: false,
  onEscapeKeyDown: preventDismiss,
  onInteractOutside: preventDismiss,
} as const;

export function WorkspaceConnections(props: {
  workspaceId: string;
  search: Record<string, unknown>;
  initial: ConnectionsResult;
}) {
  return <ConnectionPage key={props.workspaceId} {...props} />;
}

function ConnectionPage({
  workspaceId,
  search,
  initial,
}: {
  workspaceId: string;
  search: Record<string, unknown>;
  initial: ConnectionsResult;
}) {
  const selectedId = typeof search.connection === 'string' ? search.connection : undefined;
  const pendingFocus = useRef('');
  const readSequence = useRef(0);
  const [result, setResult] = useState(initial);
  useEffect(() => {
    const sequence = ++readSequence.current;
    if (!selectedId || !initial.ok || initial.state.selected?.integration.id === selectedId) {
      setResult(initial);
      return () => {
        readSequence.current += 1;
      };
    }
    void readConnections({ data: { workspaceId, connectionId: selectedId } })
      .then((value) => {
        if (sequence === readSequence.current) setResult(value);
      })
      .catch(() => {
        if (sequence === readSequence.current)
          setResult({ ok: false, message: 'Could not read connections. Retrying automatically.' });
      });
    return () => {
      readSequence.current += 1;
    };
  }, [workspaceId, selectedId, initial]);
  useEffect(() => {
    if (
      !result.ok ||
      (result.state.selected?.integration.id ?? undefined) !== selectedId ||
      !pendingFocus.current
    )
      return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(pendingFocus.current);
      if (target) {
        target.focus();
        pendingFocus.current = '';
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [result, selectedId]);
  async function refresh() {
    const sequence = ++readSequence.current;
    try {
      const next = await readConnections({ data: { workspaceId, connectionId: selectedId } });
      if (sequence === readSequence.current) setResult(next);
    } catch {
      if (sequence === readSequence.current) {
        setResult({ ok: false, message: 'Could not read connections. Current state is unknown.' });
      }
    }
  }
  return (
    <div
      className="workspace-connections space-y-4"
      data-selected={result.ok && Boolean(result.state.selected)}
    >
      {!result.ok && (
        <PageTitle
          title="Connections"
          description="App credentials and reported delivery for your bundles."
        />
      )}
      {result.ok ? (
        <ConnectionWorkspace
          key={`${result.state.actorScope}:${workspaceId}:${result.state.selected?.integration.id ?? 'index'}:${String(search.bundleId ?? '')}:${String(search.channel ?? '')}`}
          state={result.state}
          search={search}
          refresh={refresh}
          focusAfterNavigation={(id) => {
            pendingFocus.current = id;
          }}
        />
      ) : (
        <div className="workspace-panel space-y-3 p-4">
          <p role="alert">{result.message}</p>
          {result.connectionMissing && (
            <Button asChild variant="outline" size="sm">
              <ConsoleLink href={scopedConnectionHref(workspaceId, search)}>
                Back to connections
              </ConsoleLink>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ConnectionWorkspace({
  state,
  search,
  refresh,
  focusAfterNavigation,
}: {
  focusAfterNavigation: (id: string) => void;
  state: ConnectionsState;
  search: Record<string, unknown>;
  refresh: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const selected = state.selected?.integration;
  const [learningChannel, setLearningChannel] = useState<string | null>(null);
  const selectedBundleId = selected?.bundleId;
  useEffect(() => {
    if (!selectedBundleId) return;
    let active = true;
    void readLearningChannel({
      data: { workspaceId: state.workspaceId, bundleId: selectedBundleId },
    })
      .then((channel) => {
        if (active) setLearningChannel(channel);
      })
      .catch(() => {
        if (active) setLearningChannel(null);
      });
    return () => {
      active = false;
    };
  }, [state.workspaceId, selectedBundleId]);
  const [receiptPage, setReceiptPage] = useState<Page<DeliveryReceipt>>(
    state.selected?.receipts ?? { items: [], nextCursor: null },
  );
  const latestReport = receiptPage.items[0];
  const [defaultTab] = useState(() =>
    state.selected?.receipts.items.length ? 'delivery' : 'setup',
  );
  const [setupStep, setSetupStep] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [credential, setCredential] = useState<ConnectionCredential | null>(null);
  const [credentialId, setCredentialId] = useState('');
  const [confirm, setConfirm] = useState<'integration' | 'credential' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<string>();
  const createTriggerRef = useRef<HTMLElement | null>(null);
  const revokeTriggerRef = useRef<HTMLElement | null>(null);
  const credentialTriggerRef = useRef<HTMLElement | null>(null);
  const keys = useRef(new Map<string, string>());
  const recoveryStorageKey = credentialRecoveryKey(
    state.actorScope,
    state.workspaceId,
    selected?.id ?? '',
  );
  const [recovery, setRecovery] = useState<CredentialRecovery>();
  useEffect(() => {
    try {
      setRecovery(readCredentialRecovery(sessionStorage, recoveryStorageKey));
    } catch {
      setError('Browser storage is unavailable. Credential issuance cannot start.');
    }
  }, [recoveryStorageKey]);
  function persistRecovery(value: CredentialRecovery) {
    saveCredentialRecovery(sessionStorage, recoveryStorageKey, value);
    setRecovery(value);
  }
  function forgetRecovery() {
    sessionStorage.removeItem(recoveryStorageKey);
    setRecovery(undefined);
  }
  useEffect(
    () => setReceiptPage(state.selected?.receipts ?? { items: [], nextCursor: null }),
    [state.selected],
  );
  const filterBundle = typeof search.bundleId === 'string' ? search.bundleId : undefined;
  const filterChannel = typeof search.channel === 'string' ? search.channel : undefined;
  const initialQuery = typeof search.q === 'string' ? search.q : '';
  const initialAccess =
    search.access === 'enabled' || search.access === 'revoked' ? search.access : 'all';
  const [query, setQuery] = useState(initialQuery);
  const [access, setAccess] = useState<string>(initialAccess);
  useEffect(() => {
    setQuery(initialQuery);
    setAccess(initialAccess);
  }, [initialQuery, initialAccess]);
  const bundleName = (id: string) => state.bundles.find((item) => item.id === id)?.name ?? id;
  const { scopedRows, rows, searchable } = filterConnections(state.integrations, {
    filterBundle,
    filterChannel,
    query,
    access,
    bundleName,
  });
  const directorySearch = { ...search, q: query, access };
  const connectionHref = (id: string) =>
    scopedConnectionHref(state.workspaceId, directorySearch, id);
  const binding = selected
    ? { workspaceId: state.workspaceId, bundleId: selected.bundleId, channel: selected.channel }
    : undefined;
  const guideHref = binding ? bundleHref(binding, 'connect') : undefined;
  const connectionTabs = [
    ['setup', 'Setup'],
    ['delivery', 'Delivery reports'],
    ['credentials', 'Credentials'],
    ['settings', 'Settings'],
  ];
  const hash = useRouterState({ select: (router) => router.location.hash });
  const legacyTab = {
    'delivery-reports': 'delivery',
    'app-credentials': 'credentials',
  }[hash];
  const tab = connectionTabs.some(([value]) => value === search.connectionTab)
    ? String(search.connectionTab)
    : (legacyTab ?? defaultTab);
  const tabHref = (value: string) => {
    const url = new URL(connectionHref(selected!.id), 'https://console.invalid');
    url.searchParams.set('connectionTab', value);
    return url.pathname + url.search;
  };
  const currentDelivery =
    latestReport &&
    state.selected &&
    isCurrentDelivery(latestReport, {
      versionId: state.selected.currentVersionId,
      digest: state.selected.currentDigest,
    });

  async function command(input: IntegrationCommand, target = binding): Promise<boolean> {
    if (busy || !target) return false;
    setBusy(true);
    setError('');
    if (
      input.action === 'issue' &&
      recovery &&
      !input.replacementOf &&
      input.kind !== recovery.kind
    ) {
      setError('Resolve the pending credential issuance before issuing another credential.');
      setBusy(false);
      return false;
    }
    const signature = JSON.stringify({ ...target, ...input, key: undefined });
    if (!keys.current.has(signature)) keys.current.set(signature, crypto.randomUUID());
    const request = {
      ...input,
      ...target,
      ...('key' in input ? { key: keys.current.get(signature)! } : {}),
    } as ConnectionCommand;
    let issuanceRecorded = false;
    try {
      if (request.action === 'issue') {
        // Store only scope, kind and operation key before sending. Storage failure sends nothing.
        if (recovery && !request.replacementOf) request.key = recovery.key;
        persistRecovery({ key: request.key, kind: request.kind });
        issuanceRecorded = true;
      }
      const result = await runConnectionCommand({ data: request });
      if (!result.ok) {
        if (request.action === 'issue' && result.issuedCredential) {
          persistRecovery({
            key: request.key,
            kind: result.issuedCredential.kind,
            credentialId: result.issuedCredential.credentialId,
          });
          setCredentialId(result.issuedCredential.credentialId);
          await refresh();
        }
        setError(result.message);
        return false;
      }
      keys.current.delete(signature);
      if (result.credential) {
        // Keep the one-time secret visible even if the next list read fails.
        if (tab === 'setup') setSetupStep('credential');
        setCredential(result.credential);
        try {
          forgetRecovery();
        } catch {
          setError(
            'Credential created. Browser recovery data could not be cleared. Save this secret before closing.',
          );
        }
        return false;
      }
      if (result.receipts) {
        const page = result.receipts;
        setReceiptPage((previous) => ({
          items: [
            ...previous.items,
            ...page.items.filter(
              (row) => !previous.items.some((old) => old.eventId === row.eventId),
            ),
          ],
          nextCursor: page.nextCursor,
        }));
      }
      if (result.integration) {
        setCreated(result.integration.id);
        setCreating(false);
        try {
          focusAfterNavigation('connection-selected-title');
          await navigate(
            consoleDestination(connectionHref(result.integration.id) + '&connectionTab=setup'),
          );
        } catch {
          setError(
            'Connection created, but its page could not open. Use Open connection or refresh.',
          );
        }
        return true;
      }
      setConfirm(null);
      if (input.action !== 'receipts') await refresh();
      return false;
    } catch {
      setError(
        request.action === 'receipts'
          ? 'Could not load older reports. Loaded reports are unchanged; try again.'
          : request.action === 'issue' && !issuanceRecorded
            ? 'Browser storage is unavailable. No credential issuance request was sent.'
            : 'Outcome unknown. Inspect the connection before repeating this action. Its status updates automatically; the same operation ID will be reused.',
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  const credentialHandlers = {
    onCheckCreation: (trigger: HTMLElement) => {
      if (!selected || !recovery) return;
      credentialTriggerRef.current = trigger;
      void command({ action: 'issue', id: selected.id, kind: recovery.kind, key: recovery.key });
    },
    onCreateReplacement: (originalId: string, trigger: HTMLElement) => {
      if (!selected || !recovery) return;
      credentialTriggerRef.current = trigger;
      void command({
        action: 'issue',
        id: selected.id,
        kind: recovery.kind,
        replacementOf: originalId,
        key: crypto.randomUUID(),
      });
    },
    onRevokeCredential: (id: string, trigger: HTMLElement) => {
      revokeTriggerRef.current = trigger;
      setCredentialId(id);
      setConfirm('credential');
    },
  };
  function issueCredential(kind: CredentialKind, trigger: HTMLElement) {
    if (!selected) return;
    credentialTriggerRef.current = trigger;
    void command({ action: 'issue', id: selected.id, kind, key: crypto.randomUUID() });
  }

  return (
    <>
      {!selected ? (
        <ConnectionDirectory
          state={state}
          rows={rows}
          scopedRows={scopedRows}
          searchable={searchable}
          query={query}
          access={access}
          filterBundle={filterBundle}
          filterChannel={filterChannel}
          busy={busy}
          error={error}
          created={created}
          bundleName={bundleName}
          connectionHref={connectionHref}
          onQueryChange={setQuery}
          onAccessChange={setAccess}
          onResetFilters={() => {
            setQuery('');
            setAccess('all');
            document.getElementById('connection-directory-search')?.focus();
          }}
          onStartCreate={(trigger) => {
            createTriggerRef.current = trigger;
            setCreating(true);
          }}
          onFocusAfterNavigation={focusAfterNavigation}
        />
      ) : (
        <>
          <div className="connection-page-heading">
            <PageHeader
              title={selected.displayName}
              titleId="connection-selected-title"
              titleAccessory={
                <StatusBadge tone={selected.enabled ? 'success' : 'neutral'}>
                  {selected.enabled ? 'Access enabled' : 'Access revoked'}
                </StatusBadge>
              }
              utility={
                <>
                  <WorkspaceMenuButton />
                  <ConsoleLink
                    href={scopedConnectionHref(state.workspaceId, directorySearch)}
                    className="workspace-back-link text-muted-foreground hover:text-foreground"
                    onClick={(event) => {
                      if (event.detail === 0)
                        focusAfterNavigation('connection-entry-' + selected.id);
                    }}
                  >
                    Back to connections
                  </ConsoleLink>
                </>
              }
            />
          </div>
          <div className="connection-workspace" data-selected={true}>
            <section
              className="connection-selected-navigation space-y-3"
              aria-label="Workspace connections"
            >
              {!rows.some((item) => item.id === selected.id) && (
                <p className="text-sm">
                  The selected connection is outside the current directory filters.
                </p>
              )}
              <ConnectionFilterSummary
                workspaceId={state.workspaceId}
                selectedId={selected.id}
                filterBundle={filterBundle}
                filterChannel={filterChannel}
                query={query}
                access={access}
                bundleName={bundleName}
              />
              {created && (
                <p role="status">
                  Connection created.{' '}
                  <ConsoleLink href={connectionHref(created)} className="underline">
                    Open connection
                  </ConsoleLink>
                </p>
              )}
            </section>
            <div
              className="connection-detail space-y-4"
              id="selected-connection-detail"
              tabIndex={-1}
            >
              {error && (
                <p role="alert" className="rounded border border-destructive/30 p-4">
                  {error}
                </p>
              )}
              {!state.canManage && (
                <p className="text-sm text-muted-foreground">
                  Credential changes are disabled for this console.
                </p>
              )}
              {learningChannel === selected.channel && (
                <p className="text-sm">
                  <ConsoleLink className="underline" href={bundleHref(binding!, 'learning')}>
                    Receives versions adopted by the learning loop
                  </ConsoleLink>
                </p>
              )}
              <dl className="connection-status-strip">
                <div>
                  <dt>Bundle</dt>
                  <dd>
                    <ConsoleLink
                      href={bundleHref(binding!, 'content')}
                      className="connection-strip-link"
                    >
                      {bundleName(selected.bundleId)}
                    </ConsoleLink>
                    <code className="connection-channel">{selected.channel}</code>
                  </dd>
                </div>
                <div>
                  <dt>Last report</dt>
                  {latestReport ? (
                    <dd>
                      <span className="capitalize">{latestReport.stage}</span>{' '}
                      <span className="connection-strip-muted">
                        · <ReceiptTime value={latestReport.receivedAt} relative />
                      </span>
                    </dd>
                  ) : (
                    <dd className="connection-strip-muted">No delivery report</dd>
                  )}
                </div>
                <div>
                  <dt>Release</dt>
                  <dd>
                    {latestReport && (
                      <StatusBadge tone={currentDelivery ? 'success' : 'warning'}>
                        {currentDelivery ? 'Current' : 'Behind'}
                      </StatusBadge>
                    )}
                    <span className={latestReport ? 'connection-strip-muted' : undefined}>
                      Revision {state.selected!.currentRevision}
                    </span>
                  </dd>
                </div>
              </dl>
              <Tabs
                value={tab}
                onValueChange={async (value) => {
                  await navigate({ ...consoleDestination(tabHref(value)), resetScroll: false });
                }}
              >
                <TabsList
                  variant="line"
                  aria-label="Connection sections"
                  className="console-page-tabs"
                >
                  {connectionTabs.map(([value, label]) => (
                    <TabsTrigger key={value} value={value}>
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                <TabsContent value="setup" className="min-w-0">
                  <ConnectionSetupTab
                    selected={selected}
                    binding={binding!}
                    bundleName={bundleName(selected.bundleId)}
                    publicApiUrl={state.publicApiUrl}
                    guideHref={guideHref!}
                    tabHref={tabHref}
                    latestReport={latestReport}
                    canManage={state.canManage}
                    busy={busy}
                    recovery={recovery}
                    setupStep={setupStep}
                    onSelectStep={setSetupStep}
                    onRefresh={refresh}
                    onIssueReadCredential={(trigger) => issueCredential('content-read', trigger)}
                    {...credentialHandlers}
                  />
                </TabsContent>
                <TabsContent value="credentials" className="connection-credentials">
                  <ConnectionCredentialsTab
                    selected={selected}
                    bundleName={bundleName(selected.bundleId)}
                    canManage={state.canManage}
                    busy={busy}
                    recovery={recovery}
                    credentialId={credentialId}
                    onCredentialIdChange={setCredentialId}
                    onIssue={issueCredential}
                    {...credentialHandlers}
                  />
                </TabsContent>
                <TabsContent value="delivery" className="min-w-0 space-y-3">
                  <ConnectionReports
                    key={selected.id}
                    action={
                      <Button asChild variant="outline" size="sm">
                        <ConsoleLink
                          href={
                            workspaceHref(state.workspaceId, 'delivery') +
                            '?connection=' +
                            encodeURIComponent(selected.id)
                          }
                        >
                          View delivery <ArrowUpRight size={14} aria-hidden="true" />
                        </ConsoleLink>
                      </Button>
                    }
                    receipts={receiptPage}
                    channel={selected.channel}
                    currentRevision={state.selected!.currentRevision}
                    currentVersionId={state.selected!.currentVersionId}
                    setupHref={guideHref!}
                    busy={busy}
                    onLoadOlder={() => {
                      if (receiptPage.nextCursor)
                        void command({
                          action: 'receipts',
                          id: selected.id,
                          cursor: receiptPage.nextCursor,
                        });
                    }}
                  />
                </TabsContent>
                <TabsContent value="settings" className="connection-settings">
                  <ConnectionSettingsTab
                    workspaceId={state.workspaceId}
                    workspaceName={state.workspaceName}
                    selected={selected}
                    canManage={state.canManage}
                    busy={busy}
                    onRevokeConnection={(trigger) => {
                      revokeTriggerRef.current = trigger;
                      setConfirm('integration');
                    }}
                  />
                </TabsContent>
              </Tabs>
            </div>
          </div>
        </>
      )}
      <ConnectionDialogs
        creating={creating}
        confirm={confirm}
        workspaceId={state.workspaceId}
        bundles={state.bundles}
        selected={selected}
        initialBundleId={filterBundle}
        initialChannel={filterChannel}
        credentialId={credentialId}
        recovery={recovery}
        busy={busy}
        canManage={state.canManage}
        error={error}
        createTriggerRef={createTriggerRef}
        revokeTriggerRef={revokeTriggerRef}
        bundleName={bundleName}
        onCreatingChange={setCreating}
        onConfirmChange={setConfirm}
        onCreate={({ displayName, bundleId, channel }) =>
          command(
            { action: 'create', displayName, key: crypto.randomUUID() },
            { workspaceId: state.workspaceId, bundleId, channel },
          )
        }
        onRevoke={(kind, targetCredentialId) => {
          if (!selected) return;
          void command(
            kind === 'integration'
              ? { action: 'revoke', id: selected.id, key: crypto.randomUUID() }
              : {
                  action: 'revokeCredential',
                  id: selected.id,
                  credentialId: targetCredentialId,
                  key: crypto.randomUUID(),
                },
          );
        }}
      />
      {/* The secret is never shown again, so only the explicit "I saved it" action closes. */}
      <Dialog open={credential !== null}>
        <DialogContent
          size="decision"
          returnFocusRef={credentialTriggerRef}
          {...oneTimeSecretDialogGuards}
        >
          <DialogHeader>
            <DialogTitle>Save this credential now</DialogTitle>
            <DialogDescription>
              This {credential?.kind === 'content-read' ? 'read' : 'receipt'} secret appears only
              once. Save it in your application's secret manager.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm font-medium leading-none">Credential ID</p>
          <code className="text-xs break-all">{credential?.id}</code>
          <p className="text-sm font-medium leading-none">Secret</p>
          <Textarea
            aria-label="One-time credential secret"
            className="max-h-40 w-full resize-y rounded border bg-muted p-3 font-mono text-sm break-all"
            data-sensitive="true"
            readOnly
            value={credential?.secret ?? ''}
            onFocus={(event) => event.currentTarget.select()}
          />
          {credential && (
            <div className="flex flex-wrap gap-2">
              <CopyButton value={credential.secret} label="Copy secret" />
              {selected && (
                <CopyButton
                  value={credentialShellExports({
                    url: state.publicApiUrl,
                    workspaceId: state.workspaceId,
                    bundleId: selected.bundleId,
                    connectionId: selected.id,
                    kind: credential.kind,
                    secret: credential.secret,
                  })}
                  label="Copy as shell exports"
                />
              )}
            </div>
          )}
          {error && (
            <p role="status" className="text-sm">
              {error}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            The secret stays visible until you close this dialog. You can also select and copy it
            above. <strong>Copy as shell exports</strong> copies one <code>export</code> line with
            the service URL, workspace, bundle, connection and this secret.
          </p>
          <DialogFooter>
            <Button
              onClick={() => {
                setCredential(null);
                void refresh();
              }}
            >
              I saved it · close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

import { ChevronRight, Plus, Plug } from 'lucide-react';
import { workspaceHref } from '../navigation';
import { connectionHref as scopedConnectionHref } from '../lib/connection-navigation';
import type { ConnectionsState } from '../server/integration-core';
import { ConsoleLink } from './console-link';
import { CopyButton } from './copy-button';
import { ListToolbar } from './list-toolbar';
import { ReceiptTime } from './receipt-time';
import { PageTitle } from './shared';
import { Button } from './ui/button';
import { DirectorySearch } from './ui/directory-search';
import { Label } from './ui/label';
import { NativeSelect } from './ui/native-select';
import { WorkspaceEmptyState } from './workspace-empty-state';

export type ConnectionItem = ConnectionsState['integrations'][number];

export function filterConnections(
  integrations: ConnectionItem[],
  {
    filterBundle,
    filterChannel,
    query,
    access,
    bundleName,
  }: {
    filterBundle?: string;
    filterChannel?: string;
    query: string;
    access: string;
    bundleName: (id: string) => string;
  },
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const scopedRows = integrations.filter(
    (item) =>
      (!filterBundle || item.bundleId === filterBundle) &&
      (!filterChannel || item.channel === filterChannel),
  );
  const rows = scopedRows.filter((item) => {
    const fields = [item.displayName, item.id, bundleName(item.bundleId), item.bundleId, item.channel]
      .join(' ')
      .toLowerCase();
    return (
      terms.every((term) => fields.includes(term)) &&
      (access === 'all' || item.enabled === (access === 'enabled'))
    );
  });
  return {
    scopedRows,
    rows,
    // A handful of connections reads at a glance; search appears once it helps.
    searchable: scopedRows.length > 5 || Boolean(query.trim()) || access !== 'all',
  };
}

export function ConnectionFilterSummary({
  workspaceId,
  selectedId,
  filterBundle,
  filterChannel,
  query,
  access,
  bundleName,
}: {
  workspaceId: string;
  selectedId?: string;
  filterBundle?: string;
  filterChannel?: string;
  query: string;
  access: string;
  bundleName: (id: string) => string;
}) {
  if (!(filterBundle || filterChannel || (selectedId && (query || access !== 'all')))) {
    return null;
  }
  return (
    <div className="text-sm">
      Filtered to {filterBundle ? bundleName(filterBundle) : 'all bundles'}
      {filterChannel ? ` / ${filterChannel}` : ''}
      {query ? ' · ' + query : ''}
      {access !== 'all' ? ' · ' + access : ''}.{' '}
      <ConsoleLink href={scopedConnectionHref(workspaceId, {}, selectedId)} className="underline">
        Clear filters
      </ConsoleLink>
    </div>
  );
}

export function ConnectionDirectory({
  state,
  rows,
  scopedRows,
  searchable,
  query,
  access,
  filterBundle,
  filterChannel,
  busy,
  error,
  created,
  bundleName,
  connectionHref,
  onQueryChange,
  onAccessChange,
  onResetFilters,
  onStartCreate,
  onFocusAfterNavigation,
}: {
  state: ConnectionsState;
  rows: ConnectionItem[];
  scopedRows: ConnectionItem[];
  searchable: boolean;
  query: string;
  access: string;
  filterBundle?: string;
  filterChannel?: string;
  busy: boolean;
  error: string;
  created?: string;
  bundleName: (id: string) => string;
  connectionHref: (id: string) => string;
  onQueryChange: (value: string) => void;
  onAccessChange: (value: string) => void;
  onResetFilters: () => void;
  onStartCreate: (trigger: HTMLElement) => void;
  onFocusAfterNavigation: (id: string) => void;
}) {
  return (
    <>
      <PageTitle
        title="Connections"
        description="App credentials and reported delivery for your bundles."
        actions={
          <Button
            disabled={!state.canManage || busy || !state.bundles.length}
            onClick={(event) => onStartCreate(event.currentTarget)}
          >
            <Plus aria-hidden="true" /> New connection
          </Button>
        }
      />
      <div className="connection-workspace" data-selected={false}>
        <section
          className="connection-directory overflow-hidden rounded-md border bg-card"
          aria-label="Workspace connections"
        >
          <ConnectionFilterSummary
            workspaceId={state.workspaceId}
            filterBundle={filterBundle}
            filterChannel={filterChannel}
            query={query}
            access={access}
            bundleName={bundleName}
          />
          <div className="connection-index-tools bg-card">
            {searchable && (
              <ListToolbar count={`${rows.length} of ${scopedRows.length} connections`}>
                <DirectorySearch
                  id="connection-directory-search"
                  label="Search connections"
                  placeholder="Search app, bundle, channel or ID"
                  value={query}
                  onValueChange={onQueryChange}
                />
                <div className="connection-access-filter">
                  <Label htmlFor="connection-directory-access">Access</Label>
                  <NativeSelect
                    id="connection-directory-access"
                    value={access}
                    onChange={(event) => onAccessChange(event.target.value)}
                  >
                    <option value="all">All access</option>
                    <option value="enabled">Enabled</option>
                    <option value="revoked">Revoked</option>
                  </NativeSelect>
                </div>
              </ListToolbar>
            )}
          </div>
          {!rows.length &&
          !query.trim() &&
          access === 'all' &&
          !filterBundle &&
          !filterChannel &&
          state.bundles.length > 0 &&
          state.canManage ? (
            <WorkspaceEmptyState
              icon={Plug}
              title="No connections yet"
              description="A connection gives one app its own credentials for a bundle and channel, and can collect that app’s delivery reports. SDK clients can fetch content without one."
              actions={
                <Button disabled={busy} onClick={(event) => onStartCreate(event.currentTarget)}>
                  <Plus aria-hidden="true" /> Create your first connection
                </Button>
              }
            />
          ) : !rows.length ? (
            <div className="space-y-2 rounded border border-dashed p-4">
              <p>
                {query.trim() || access !== 'all'
                  ? 'No connections match your search and access filters.'
                  : filterBundle || filterChannel
                    ? 'No connections match these filters.'
                    : !state.bundles.length
                      ? 'Add a bundle before setting up app access.'
                      : state.canManage
                        ? 'Create a connection for app credentials and optional reporting.'
                        : 'No connections yet. Ask a workspace administrator to configure app access.'}
              </p>
              {scopedRows.length > 0 && (
                <Button variant="outline" size="sm" onClick={onResetFilters}>
                  Reset search and access
                </Button>
              )}
              {!state.bundles.length && (
                <ConsoleLink href={workspaceHref(state.workspaceId, 'bundles')} className="underline">
                  Go to bundles
                </ConsoleLink>
              )}
            </div>
          ) : (
            <div className="connection-list connection-ledger divide-y">
              <div className="connection-index-head directory-heading" aria-hidden="true">
                <span>App</span>
                <span>Bundle</span>
                <span>Credentials</span>
                <span>Last report</span>
                <span>Access</span>
                <span />
              </div>
              {rows.map((item) => {
                const report = state.reports?.[item.id];
                const unrevoked = item.credentials?.filter((c) => !c.revokedAt);
                const reads = unrevoked?.filter((c) => c.kind === 'content-read').length ?? 0;
                const reporting =
                  unrevoked?.filter((c) => c.kind === 'receipt-write').length ?? 0;
                return (
                  <ConsoleLink
                    key={item.id}
                    href={connectionHref(item.id)}
                    id={'connection-entry-' + item.id}
                    onClick={(event) => {
                      if (event.detail === 0) onFocusAfterNavigation('connection-selected-title');
                    }}
                    className="connection-row directory-row"
                  >
                    <span className="connection-cell connection-ledger-app">
                      <strong>{item.displayName}</strong>
                    </span>
                    <span className="connection-cell connection-ledger-binding">
                      <span className="sr-only">Bundle: </span>
                      <span>{bundleName(item.bundleId)}</span>
                      <code className="connection-channel">{item.channel}</code>
                    </span>
                    <span
                      className="connection-cell"
                      data-muted={!unrevoked || !(reads + reporting)}
                    >
                      <span className="sr-only">Credentials: </span>
                      {!unrevoked
                        ? 'Unavailable'
                        : reads + reporting
                          ? [reads && `${reads} read`, reporting && `${reporting} receipt`]
                              .filter(Boolean)
                              .join(' · ')
                          : 'No credentials'}
                    </span>
                    <span className="connection-cell" data-muted={!report}>
                      <span className="sr-only">Last report: </span>
                      {report ? (
                        <span>
                          <span className="capitalize">{report.stage}</span> ·{' '}
                          <ReceiptTime value={report.receivedAt} relative />
                        </span>
                      ) : (
                        <span>{report === null ? 'No recent reports' : 'Unavailable'}</span>
                      )}
                    </span>
                    <span className="connection-access" data-enabled={item.enabled}>
                      {item.enabled ? 'Enabled' : 'Revoked'}
                    </span>
                    <ChevronRight size={16} className="connection-row-arrow" aria-hidden="true" />
                  </ConsoleLink>
                );
              })}
            </div>
          )}
          {!state.canManage && (
            <p className="text-sm text-muted-foreground">
              Credential changes are disabled for this console.
            </p>
          )}
          {created && (
            <p role="status">
              Connection created.{' '}
              <ConsoleLink href={connectionHref(created)} className="underline">
                Open connection
              </ConsoleLink>
            </p>
          )}
        </section>
        <div className="connection-directory-footnote">
          <span>Workspace ID</span>
          <code>{state.workspaceId}</code>
          <CopyButton value={state.workspaceId} label="Copy workspace ID" iconOnly />
          <span className="connection-directory-footnote-note">
            A connection links an app to one bundle and channel. Give the app its connection ID and
            a content-read credential to scope delivery.
          </span>
        </div>
        {error && (
          <p role="alert" className="rounded border border-destructive/30 p-4">
            {error}
          </p>
        )}
      </div>
    </>
  );
}

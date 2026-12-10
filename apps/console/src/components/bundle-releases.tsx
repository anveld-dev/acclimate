import { ReceiptTime } from './receipt-time';
import { StatusBadge } from './status-badge';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleCheck, GitCommitHorizontal } from 'lucide-react';
import { ChangeRecordDetails } from './change-record-details';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import { VersionInspector } from './version-inspector';
import { ConsoleLink, consoleDestination } from './console-link';
import { bundleHref, releaseRevision } from '../navigation';
import { useOperationRecovery } from './use-operation-recovery';
import { matchesRelease } from '../lib/release-search';
import { restoreRequest } from '../lib/content-operation';
import {
  readReleaseHistory,
  runReleaseOperation,
  reconcileReleaseOperation,
} from '../server/read-console';
import type { ConsoleState } from '../server/channel';
import { useHydrated } from './use-hydrated';
import { shortId } from '../lib/format';
import { OperationRecoveryPanel } from './operation-recovery-panel';
import { RestoreReleaseDialog, type RestoreTarget } from './restore-release-dialog';

export { RestoreReleaseDialog };

export function BundleReleases({ state }: { state: Extract<ConsoleState, { status: 'ready' }> }) {
  const router = useRouter();
  const restoreReturnRef = useRef<HTMLElement | null>(null);
  const scope = useMemo(
    () => ({
      workspaceId: state.workspaceId,
      bundleId: state.bundleId,
      channel: state.channel,
    }),
    [state.workspaceId, state.bundleId, state.channel],
  );
  const hydrated = useHydrated();
  const [page, setPage] = useState(state.history);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [linkedRelease, setLinkedRelease] = useState<(typeof page.items)[number] | null>(null);
  const activeHash = useRouterState({ select: (state) => state.location.hash });
  const fragment = activeHash ? '#' + activeHash : '';
  useEffect(() => {
    let ignore = false;
    const revision = releaseRevision(/^#revision-(.+)$/.exec(fragment)?.[1]);
    if (
      !revision ||
      linkedRelease?.revision === revision ||
      page.items.some((item) => item.revision === revision)
    )
      return;
    if (!page.nextBeforeRevision || BigInt(revision) >= BigInt(page.nextBeforeRevision)) return;
    const beforeRevision = String(BigInt(revision) + 1n);
    async function readLinkedRelease() {
      try {
        const result = await readReleaseHistory({
          data: { scope, beforeRevision },
        });
        if (ignore) return;
        if (!result.ok) setError(result.message);
        else {
          const found = result.page.items.find((item) => item.revision === revision);
          if (found) setLinkedRelease(found);
          else setError('This revision could not be found in the channel history.');
        }
      } catch {
        if (!ignore) setError('Could not load the linked revision. Reload to retry.');
      }
    }
    void readLinkedRelease();
    return () => {
      ignore = true;
    };
  }, [fragment, linkedRelease, page, scope]);
  useEffect(() => {
    if (linkedRelease && fragment === '#revision-' + linkedRelease.revision) {
      document.getElementById(fragment.slice(1))?.focus();
    }
  }, [linkedRelease, fragment]);
  const showLinked =
    linkedRelease &&
    fragment === '#revision-' + linkedRelease.revision &&
    !page.items.some((item) => item.id === linkedRelease.id);
  const loadedItems = showLinked ? [...page.items, linkedRelease] : page.items;
  // "Loaded" matters only while older releases remain unfetched or a linked one is appended.
  const partial = Boolean(page.nextBeforeRevision || showLinked);
  // Search earns its space once there are enough releases to scan.
  const searchable = Boolean(query) || partial || loadedItems.length > 5;
  const term = query.trim().toLowerCase();
  const matches = loadedItems.filter((item) => matchesRelease(item, term));
  const requestedRevision = releaseRevision(/^#revision-(.+)$/.exec(fragment)?.[1]);
  const selected =
    matches.find((item) => item.revision === requestedRevision) ??
    (term || !requestedRevision ? matches[0] : undefined);
  const learningRound =
    selected?.reviewer === 'service:learning-loop'
      ? /^Adopted in learning round (\d+), sample \d+$/.exec(selected.unevaluatedReason ?? '')?.[1]
      : undefined;
  function chooseRevision(revision: string) {
    void router.navigate({
      ...consoleDestination(bundleHref(scope, 'releases') + '#revision-' + revision),
      hashScrollIntoView: false,
      resetScroll: false,
      replace: true,
    });
  }
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [target, setTarget] = useState<RestoreTarget | null>(null);
  const [staleReview, setStaleReview] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  function closeRestoreDialog() {
    setTarget(null);
    setError('');
    setStaleReview('');
  }
  const {
    operation,
    submit: submitOperation,
    reconcile: reconcileOperation,
    forget: forgetOperation,
  } = useOperationRecovery(
    {
      owner: 'releases',
      actorScope: state.actorScope,
      serviceIdentity: state.serviceIdentity,
      workspaceId: state.workspaceId,
      bundleId: state.bundleId,
      channel: state.channel,
    },
    {
      onStorageUnavailable: () =>
        setError('Recovery storage unavailable. Enable session storage before restoring.'),
    },
  );

  async function loadMore() {
    if (!page.nextBeforeRevision || loading) return;
    setLoading(true);
    setError('');
    try {
      const result = await readReleaseHistory({
        data: { beforeRevision: page.nextBeforeRevision, scope },
      });
      if (!result.ok) setError(result.message);
      else
        setPage((previous) => ({
          items: [
            ...previous.items,
            ...result.page.items.filter(
              (item) => !previous.items.some((existing) => existing.id === item.id),
            ),
          ],
          nextBeforeRevision: result.page.nextBeforeRevision,
        }));
    } catch {
      setError('Could not read release history. Check the connection and retry.');
    } finally {
      setLoading(false);
    }
  }

  async function reconcile(close = false) {
    if (!operation) return;
    setSubmitting(true);
    setError('');
    setStatus('');
    try {
      const outcome = await reconcileOperation(async (pending) => {
        const result = await reconcileReleaseOperation({
          data: { scope, key: pending.key, close },
        });
        if (!result.ok) return { status: 'failed', message: result.message };
        if (result.operation.status === 'committed')
          return { status: 'committed', value: result.operation };
        if (result.operation.status === 'closed') return { status: 'closed' };
        return { status: 'not_observed' };
      });
      if (!outcome) return;
      if (outcome.status === 'committed' || outcome.status === 'closed') {
        setTarget(null);
        setReason('');
        setStaleReview('');
        const text =
          outcome.status === 'committed'
            ? 'Restore confirmed.'
            : 'Operation closed. Review a new restore request.';
        setStatus(text);
        toast.success(text);
        await router.invalidate().catch(() => {
          setError(
            'The operation is confirmed, but release history could not refresh. Reload this page.',
          );
        });
      } else if (outcome.status === 'not_observed') {
        setError(
          'No result observed. Execution remains uncertain. Check again or review recovery details.',
        );
      } else if (outcome.status === 'failed') {
        setError(outcome.message);
      } else {
        setError('Recovery outcome unknown. Keep this operation pending.');
      }
    } finally {
      setSubmitting(false);
    }
  }
  async function restore() {
    if (!state.canEdit || submitting || (!operation && (!target || staleReview || !reason.trim())))
      return;
    setSubmitting(true);
    setError('');
    setStatus('');
    try {
      const outcome = await submitOperation({
        prepare: () =>
          restoreRequest(
            { versionId: target!.versionId, expectedRevision: target!.reviewedRevision, reason },
            scope,
          ),
        send: async (frozen) => {
          const result = await runReleaseOperation({
            data: { scope, key: frozen.key, body: frozen.body },
          });
          if (result.ok) return { status: 'committed', value: result.promotion };
          if (result.closed) return { status: 'closed', message: result.message };
          return {
            status: 'rejected',
            message: result.message,
            uncertain: result.uncertain,
            details: 'revisionChanged' in result && result.revisionChanged ? true : undefined,
          };
        },
      });
      if (outcome.status === 'body_unavailable') {
        setError('Submitted text was forgotten or expired. Reconcile or close this operation.');
      } else if (outcome.status === 'committed') {
        toast.success(`Restored as revision ${outcome.value.revision}`);
        setStatus(`Restored as revision ${outcome.value.revision}.`);
        setTarget(null);
        setReason('');
        setStaleReview('');
        await router.invalidate().catch(() => {
          setError('Restore confirmed, but release history could not refresh. Reload this page.');
        });
      } else if (outcome.status === 'closed') {
        const text = outcome.message || 'Operation closed. Review a new restore request.';
        toast.success(text);
        setStatus(text);
        setTarget(null);
        setReason('');
        setStaleReview('');
        await router.invalidate().catch(() => {
          setError(
            'The operation is confirmed, but release history could not refresh. Reload this page.',
          );
        });
      } else if (outcome.status === 'rejected') {
        setError(outcome.message);
        if (outcome.cleared && outcome.details) setStaleReview(outcome.message);
      } else {
        setError(
          'The restore could not be confirmed. Resolve this operation before another restore.',
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function reviewCurrentRelease() {
    setSubmitting(true);
    try {
      await router.navigate({
        ...consoleDestination(bundleHref(scope, 'releases')),
        replace: true,
        resetScroll: false,
      });
      await router.invalidate();
    } catch {
      setError('Could not load the current release. Try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const recovery = operation && (
    <OperationRecoveryPanel
      operation={operation}
      busy={submitting}
      canRetry={state.canEdit}
      sectionAriaLabel="Unresolved restore"
      heading={submitting ? 'Waiting for restore confirmation…' : 'Restore needs confirmation'}
      headingRole="status"
      headingClassName="text-sm font-semibold"
      lead="Check the result before restoring again. An unconfirmed result does not mean the restore failed."
      leadClassName="text-sm text-muted-foreground"
      disclosureTitle="Recovery details"
      disclosureClassName="text-sm"
      disclosureTriggerClassName="cursor-pointer font-medium"
      operationNote={`Operation ${operation.key}`}
      operationNoteClassName="break-all"
      copyOperationIdLabel="Copy operation ID"
      retryLabel="Retry exact restore"
      retryNote="Retry sends exactly the stored request with the same operation ID. It does not include edits to the reason."
      retryBeforeCode
      codeAriaLabel="Frozen restore request"
      codeClassName="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3"
      codeTabIndex={0}
      copyCodeLabel="Copy frozen request"
      closeLabel="Close unresolved restore"
      closeNote="Closing records a closed operation after checking its result. Review a new restore request only after closure is confirmed."
      forgetNote="Forgetting text removes the stored payload and exact retry. It does not cancel the restore or clear uncertainty."
      noteClassName=""
      onCheckResult={() => void reconcile()}
      onRetry={() => void restore()}
      onClose={() => void reconcile(true)}
      onForget={() => {
        if (!forgetOperation()) {
          setError('Submitted text could not be forgotten. The restore remains unresolved.');
        }
      }}
    />
  );

  return (
    <div className="bundle-releases release-page-layout space-y-4">
      {!target && recovery}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
      <section className="release-history release-history-layout">
        {/* The Releases tab names this view; the heading remains for assistive navigation. */}
        <h2 className="sr-only">Release history</h2>
        {!state.canEdit && (
          <div className="release-history-header">
            <span className="text-sm text-muted-foreground">Read only</span>
          </div>
        )}
        {loadedItems.length ? (
          <div className="release-workbench">
            <div className="release-picker" aria-label="Release revisions">
              <div className="release-picker-search">
                {searchable && (
                  <div className="grid w-full max-w-sm gap-1.5">
                    <Label htmlFor="release-search">Find a release</Label>
                    <Input
                      id="release-search"
                      ref={searchRef}
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Revision, version ID, or digest"
                    />
                  </div>
                )}
                {term && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                  >
                    Clear search
                  </Button>
                )}
                <span role="status" className="pb-1 text-xs text-muted-foreground">
                  {term
                    ? `${matches.length} of ${loadedItems.length} ${partial ? 'loaded ' : ''}releases`
                    : `${loadedItems.length} ${partial ? 'loaded ' : ''}${loadedItems.length === 1 ? 'release' : 'releases'}`}
                </span>
              </div>

              <div className="release-picker-scroll">
                {matches.map((item) => (
                  <article
                    data-testid="release-decision"
                    key={item.id}
                    id={`revision-${item.revision}`}
                    tabIndex={-1}
                    aria-label={`Revision ${item.revision}${item.revision === state.resolution.revision ? ' · Current' : ''}`}
                  >
                    <button
                      type="button"
                      className="release-picker-option"
                      disabled={!hydrated}
                      aria-pressed={selected?.id === item.id}
                      onClick={() => chooseRevision(item.revision)}
                    >
                      {item.revision === state.resolution.revision ? (
                        <CircleCheck aria-hidden="true" />
                      ) : (
                        <GitCommitHorizontal aria-hidden="true" />
                      )}
                      <strong>Revision {item.revision}</strong>
                      {item.revision === state.resolution.revision && (
                        <StatusBadge tone="success">Current</StatusBadge>
                      )}
                      {showLinked && linkedRelease?.id === item.id && (
                        <StatusBadge tone="info">Linked revision</StatusBadge>
                      )}
                      <ReceiptTime value={item.createdAt} />
                      <code>{shortId(item.version.id)}</code>
                    </button>
                  </article>
                ))}
              </div>
            </div>
            {selected ? (
              <section className="min-w-0 space-y-3 p-4" aria-label="Selected release">
                <h3 className="font-semibold">Revision {selected.revision}</h3>
                <p className="text-sm">
                  {selected.unevaluatedReason || 'No release reason recorded.'}{' '}
                  {learningRound && (
                    <ConsoleLink
                      className="underline"
                      href={bundleHref(scope, 'learning', { round: learningRound }) + '#round-detail'}
                    >
                      View learning round {learningRound}
                    </ConsoleLink>
                  )}
                </p>
                <div className="release-actions">
                  <div className="release-inspection-actions">
                    <VersionInspector
                      scope={scope}
                      versionId={selected.version.id}
                      label="Inspect content"
                      contextLabel={`revision ${selected.revision}`}
                    />
                    <ChangeRecordDetails
                      title="Release details"
                      triggerLabel={`Release details for revision ${selected.revision}`}
                      description="Version identity and channel release metadata."
                      copyLabel="Copy release details"
                      value={JSON.stringify(selected, null, 2)}
                      fields={[
                        ['Revision', selected.revision],
                        ['Published', <ReceiptTime value={selected.createdAt} />],
                        ['Released by', selected.reviewer],
                        ['Release ID', selected.id],
                        ['Version', selected.version.id],
                        ['Digest', selected.version.digest],
                        ['Previous version', selected.previousVersionId || 'None'],
                      ]}
                    />
                  </div>
                  {state.canEdit && selected.version.id !== state.resolution.version.id && (
                    <Button
                      variant="outline"
                      aria-label={`Restore revision ${selected.revision}`}
                      disabled={!hydrated || Boolean(operation)}
                      onClick={(event) => {
                        restoreReturnRef.current = event.currentTarget;
                        setError('');
                        setStaleReview('');
                        setStatus('');
                        setReason('');
                        setTarget({
                          sourceRevision: selected.revision,
                          versionId: selected.version.id,
                          reviewedRevision: state.resolution.revision,
                        });
                      }}
                    >
                      Restore
                    </Button>
                  )}
                </div>
              </section>
            ) : !matches.length ? (
              <p className="p-4 text-sm text-muted-foreground">
                No loaded releases match your search.
              </p>
            ) : (
              <div className="space-y-3 p-4">
                <p role="status">
                  {page.nextBeforeRevision &&
                  requestedRevision &&
                  BigInt(requestedRevision) < BigInt(page.nextBeforeRevision) &&
                  !error
                    ? 'Loading linked revision…'
                    : 'This revision is unavailable in the channel history.'}
                </p>
                <Button variant="outline" onClick={() => chooseRevision(state.resolution.revision)}>
                  Show current revision
                </Button>
              </div>
            )}
          </div>
        ) : (
          <p className="px-4 py-5 text-sm text-muted-foreground">
            {term ? 'No loaded releases match your search.' : 'No release decisions yet.'}
          </p>
        )}
        {page.nextBeforeRevision && (
          <div className="border-t px-4 py-3">
            <Button
              variant="outline"
              disabled={!hydrated || loading}
              onClick={() => void loadMore()}
            >
              {loading ? 'Loading…' : 'Load older releases'}
            </Button>
          </div>
        )}
      </section>
      {!target && error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <RestoreReleaseDialog
        target={target}
        submitting={submitting}
        operation={operation}
        staleReview={staleReview}
        reason={reason}
        error={error}
        canEdit={state.canEdit}
        channel={state.channel}
        bundleName={state.bundleName}
        bundleId={state.bundleId}
        compatibilityTarget={state.compatibilityTarget}
        returnFocusRef={restoreReturnRef}
        recovery={recovery}
        onClose={closeRestoreDialog}
        onReasonChange={setReason}
        onRestore={() => void restore()}
        onReviewCurrentRelease={() => void reviewCurrentRelease()}
      />
    </div>
  );
}

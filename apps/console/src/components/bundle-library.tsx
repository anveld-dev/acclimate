import { ListToolbar } from './list-toolbar';
import { ReceiptTime } from './receipt-time';
import { DirectorySearch } from './ui/directory-search';
import { CopyButton } from './copy-button';
import { Disclosure, DisclosureTrigger, DisclosureContent } from './ui/disclosure';
import { ArrowRight, BookOpen, Layers3, MoreHorizontal, Plus } from 'lucide-react';
import { NativeSelect } from './ui/native-select';
import {
  compatibilityIssues,
  validatePayload,
  type CompatibilityTarget,
  type CompatibilityIssue,
} from '@anveld/acclimate-sdk/validation';
import { useOperationRecovery } from './use-operation-recovery';
import { setupOperationRequest } from '../lib/content-operation';
import { useRouter } from '@tanstack/react-router';
import { ConsoleLink, consoleDestination } from './console-link';
import { bundleHref, workspaceHref } from '../navigation';
import { signInHref } from '../lib/return-destination';
import { useEffect, useMemo, useRef, useState } from 'react';
import { usePendingChanges } from './pending-changes';
import type { BundleScope } from '../server/selection';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { PageTitle } from './shared';
import type { BundlePayload } from '@anveld/acclimate-sdk';
import { OperationRecoveryPanel } from './operation-recovery-panel';
import { BundleCreateForm, EMPTY_IMPORT, type BundleSource } from './bundle-create-form';

export { BundleCreateForm };
const targetLabels: Record<CompatibilityTarget, string> = {
  generic: 'Generic',
  codex: 'Codex',
  claude: 'Claude',
  pi: 'Pi',
  cursor: 'Cursor',
};
const sourceLabels = {
  created: 'Created',
  imported: 'Imported',
  example: 'Example',
  unknown: 'Stored content',
};
import {
  createWorkspaceContent,
  readWorkspaceBundles,
  reconcileSetup,
  closeSetup,
} from '../server/setup-actions';

function buildCreationPayload(
  source: BundleSource,
  json: string,
  importedFiles: BundlePayload,
  initialText: string,
): unknown {
  if (source === 'imported') return JSON.parse(json);
  if (source === 'files') return importedFiles;
  return {
    schemaVersion: 1,
    files: [{ path: 'AGENTS.md', kind: 'instruction', text: initialText }],
  };
}

type LibraryState = Awaited<ReturnType<typeof readWorkspaceBundles>>;
export function BundleLibrary({ state, workspaceId }: { state: LibraryState; workspaceId: string }) {
  const router = useRouter();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { setPendingChanges, confirmDiscard, discardVersion } = usePendingChanges();
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [bundleQuery, setBundleQuery] = useState('');
  const entries = state.ok ? state.entries.filter((entry) => entry.workspaceId === workspaceId) : [];
  const [targetFilter, setTargetFilter] = useState('');
  const targets = Array.from(
    new Set(entries.map(({ bundle }) => bundle.compatibilityTarget)),
  ).sort();
  const query = bundleQuery.trim().toLowerCase();
  const visibleEntries = entries.filter(
    ({ bundle, channels }) =>
      (!targetFilter || bundle.compatibilityTarget === targetFilter) &&
      [
        bundle.name,
        bundle.id,
        ...channels.flatMap((channel) => [channel.name, channel.versionId]),
      ].some((value) => value.toLowerCase().includes(query)),
  );
  const [channel, setChannel] = useState('stable');
  const [compatibilityTarget, setCompatibilityTarget] = useState<CompatibilityTarget>('generic');
  const [source, setSource] = useState<BundleSource>('created');
  const [json, setJson] = useState('');
  const [importedFiles, setImportedFiles] = useState<BundlePayload>(EMPTY_IMPORT);
  const [readingFiles, setReadingFiles] = useState(false);
  const [initialText, setInitialText] = useState('');
  const dirty = Boolean(
    name ||
      json ||
      initialText ||
      importedFiles.files.length ||
      readingFiles ||
      channel !== 'stable' ||
      compatibilityTarget !== 'generic',
  );
  const lastDiscardVersion = useRef(discardVersion);
  function clearBrowserText() {
    setName('');
    setJson('');
    setImportedFiles(EMPTY_IMPORT);
    setReadingFiles(false);
    setInitialText('');
    setChannel('stable');
    setConfirmed(false);
    setCompatibilityTarget('generic');
    setSource('created');
  }
  function openCreated(selection: BundleScope) {
    if (!mounted.current) return;
    clearBrowserText();
    setPendingChanges(false);
    void router.navigate({
      ...consoleDestination(bundleHref(selection, 'content')),
      ignoreBlocker: true,
    });
  }
  useEffect(() => {
    setPendingChanges(dirty);
    return () => setPendingChanges(false);
  }, [dirty, setPendingChanges]);
  useEffect(() => {
    if (lastDiscardVersion.current === discardVersion) return;
    lastDiscardVersion.current = discardVersion;
    clearBrowserText();
    setShowCreate(false);
  }, [discardVersion]);
  const {
    operation,
    storageReady,
    submit: submitOperation,
    reconcile: reconcileOperation,
    forget: forgetOperation,
  } = useOperationRecovery(
    {
      owner: 'library',
      actorScope: state.ok ? state.actorScope : 'unauthenticated',
      serviceIdentity: state.ok ? state.serviceIdentity : '',
      workspaceId,
    },
    {
      onStorageUnavailable: () =>
        setMessage(
          'Creation recovery data could not be read. Enable browser storage before creating content.',
        ),
    },
  );
  const [confirmed, setConfirmed] = useState(false);
  const { preview, validationError, importIssues } = useMemo(() => {
    try {
      const candidate = buildCreationPayload(source, json, importedFiles, initialText);
      validatePayload(candidate);
      return {
        preview: candidate.files,
        validationError: '',
        importIssues: compatibilityIssues(candidate, compatibilityTarget),
      };
    } catch (error) {
      return {
        preview: undefined,
        validationError:
          source === 'imported' && json.trim()
            ? error instanceof SyntaxError
              ? 'Enter valid bundle JSON.'
              : error instanceof Error
                ? error.message
                : 'Invalid bundle JSON.'
            : '',
        importIssues: [] as CompatibilityIssue[],
      };
    }
  }, [source, json, importedFiles, initialText, compatibilityTarget]);
  const submittedSummary = useMemo(() => {
    if (!operation?.body) return undefined;
    try {
      const submitted = JSON.parse(operation.body);
      if (
        typeof submitted.name === 'string' &&
        typeof submitted.channel === 'string' &&
        Array.isArray(submitted.payload?.files)
      )
        return `${submitted.name} · Publishes ${submitted.payload.files.length} ${submitted.payload.files.length === 1 ? 'entry' : 'entries'} to ${submitted.channel}. Target: ${submitted.compatibilityTarget || 'generic'}, fixed for this bundle. No evaluation.`;
    } catch {}
    return undefined;
  }, [operation?.body]);
  async function reconcile(close = false) {
    if (!operation) return;
    setPending(true);
    try {
      const outcome = await reconcileOperation<BundleScope>(async (current) => {
        const result = close
          ? await closeSetup({ data: { workspaceId, key: current.key } })
          : await reconcileSetup({ data: { workspaceId, key: current.key } });
        if (!result.ok) return { status: 'failed', message: result.message };
        if (result.status === 'committed')
          return { status: 'committed', value: result.selection };
        if (result.status === 'closed') return { status: 'closed' };
        return { status: 'not_observed' };
      });
      if (!outcome) return;
      if (outcome.status === 'committed') {
        setMessage('Creation confirmed. No model evaluation was run.');
        openCreated(outcome.value);
        await router.invalidate();
      } else if (outcome.status === 'closed') {
        setMessage(
          close
            ? 'Creation operation closed.'
            : 'Creation operation closed. Review a new request.',
        );
        await router.invalidate();
      } else if (outcome.status === 'not_observed') {
        setMessage(
          'No committed result observed yet. You can retry the identical content with the same operation key; do not create a new operation.',
        );
      } else if (outcome.status === 'failed') {
        setMessage(outcome.message);
      } else {
        setMessage(
          close
            ? 'Close outcome unknown. Check the result before another creation.'
            : 'Result unavailable. Keep this creation pending and check again.',
        );
      }
    } finally {
      setPending(false);
    }
  }
  async function create() {
    const origin = source === 'files' ? 'imported' : source;
    if (!storageReady) return;
    setPending(true);
    setMessage('');
    try {
      const outcome = await submitOperation({
        prepare: () =>
          setupOperationRequest(
            {
              name,
              channel,
              origin,
              payload: buildCreationPayload(source, json, importedFiles, initialText),
              compatibilityTarget,
            },
            workspaceId,
          ),
        send: async (frozen) => {
          const result = await createWorkspaceContent({
            data: { workspaceId, key: frozen.key, body: frozen.body },
          });
          if (result.ok) return { status: 'committed', value: result.selection };
          if (result.closed) return { status: 'closed', message: result.message };
          return {
            status: 'rejected',
            message: result.message,
            uncertain: result.uncertain,
          };
        },
      });
      if (outcome.status === 'body_unavailable') {
        setMessage('Submitted text was forgotten or expired. Reconcile or close this operation.');
      } else if (outcome.status === 'committed') {
        setMessage(
          outcome.replayed
            ? 'Earlier creation confirmed.'
            : 'Content created. No model evaluation was run.',
        );
        openCreated(outcome.value);
        await router.invalidate();
      } else if (outcome.status === 'closed') {
        setMessage(outcome.message || 'Earlier operation closed. Review a new creation.');
        await router.invalidate();
      } else if (outcome.status === 'rejected') {
        setMessage(outcome.message);
      } else {
        setMessage(
          'Check the bundle JSON. If creation was submitted, check its result before trying again.',
        );
      }
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="bundle-library mx-auto w-full max-w-5xl space-y-4">
      <PageTitle
        title={showCreate ? 'Create a bundle' : 'Bundles'}
        description={
          showCreate
            ? 'Write instructions or import the files your agents use.'
            : 'The instructions, skills and memory your agents work with.'
        }
        actions={
          state.ok &&
          state.canEdit &&
          (operation || (entries.length > 0 && !showCreate)) && (
            <Button
              disabled={Boolean(operation)}
              onClick={() => setShowCreate(true)}
            >
              {!operation && <Plus aria-hidden="true" />}
              {operation ? 'Pending creation' : 'New bundle'}
            </Button>
          )
        }
      />
      {operation && (
        <OperationRecoveryPanel
          operation={operation}
          busy={pending}
          canRetry
          sectionRole="status"
          heading="Creation result unresolved"
          lead="We couldn't confirm this submission. Check its result before submitting again."
          summary={
            submittedSummary && (
              <p className="break-words text-sm" aria-label="Submitted publication summary">
                {submittedSummary}
              </p>
            )
          }
          disclosureTitle="Creation recovery details"
          operationNote={`Operation: ${operation.key}. New creation stays blocked until this operation is resolved or closed.`}
          retryLabel="Retry exact submitted creation"
          retryNote="Retry sends this frozen request with the same operation key."
          codeAriaLabel="Exact submitted creation"
          codeClassName="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-sm"
          closeLabel="Close unresolved creation"
          closeNote="Forgetting text does not cancel submission. Closing preserves any committed result."
          forgetNote=""
          forgetBeforeClose
          onCheckResult={() => void reconcile()}
          onRetry={() => void create()}
          onClose={() => void reconcile(true)}
          onForget={() => {
            if (forgetOperation()) {
              setMessage(
                'Submitted text forgotten; reconciliation or close is still required.',
              );
            } else {
              setMessage(
                'Submitted text could not be forgotten. The creation remains unresolved.',
              );
            }
          }}
        />
      )}
      {!state.ok ? (
        state.requiresSignIn ? (
          <section className="workspace-panel space-y-4 p-6" aria-label="Sign in required">
            <h2 className="text-lg font-semibold">Sign in to open this workspace</h2>
            <p className="text-muted-foreground">Sign in to view your bundles and saved changes.</p>
            <Button asChild>
              <a href={signInHref(workspaceHref(workspaceId, 'bundles'))}>Sign in</a>
            </Button>
          </section>
        ) : (
          <p role="alert">{state.message}</p>
        )
      ) : (
        <>
          <section hidden={showCreate} aria-labelledby="bundle-list-heading">
            <h2 id="bundle-list-heading" className="sr-only">
              Your bundles
            </h2>
            {!entries.length ? (
              !showCreate &&
              !operation && (
                <div className="bundle-library-empty mx-auto flex max-w-2xl flex-col items-center rounded-xl border border-dashed bg-card px-6 py-14 text-center sm:py-20">
                  <span className="mb-5 flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <Layers3 className="size-6" aria-hidden="true" />
                  </span>
                  <h2 className="text-2xl font-semibold tracking-tight">
                    Give your agents a place to start
                  </h2>
                  <p className="mt-3 max-w-lg text-sm leading-relaxed text-muted-foreground">
                    A bundle keeps your agent’s instructions, reusable skills and approved memory
                    together. Start with a few instructions. You can add more files as you go.
                  </p>
                  {state.canEdit ? (
                    <Button
                      className="mt-6"
                      disabled={!storageReady}
                      onClick={() => setShowCreate(true)}
                    >
                      <Plus aria-hidden="true" /> Create your first bundle
                    </Button>
                  ) : (
                    <p className="mt-6 text-sm text-muted-foreground">
                      Ask a workspace editor to create your first bundle.
                    </p>
                  )}
                </div>
              )
            ) : (
              <div className="bundle-directory overflow-hidden rounded-lg border bg-card">
                <ListToolbar count={query || targetFilter
                  ? `${visibleEntries.length} of ${entries.length} bundles`
                  : `${entries.length} ${entries.length === 1 ? 'bundle' : 'bundles'}`}>
                  <DirectorySearch
                    id="bundle-search"
                    label="Find a bundle"
                    placeholder="Search by name, ID, or channel"
                    value={bundleQuery}
                    onValueChange={setBundleQuery}
                  />
                  {targets.length > 1 && (
                    <div className="bundle-target-filter">
                      <Label htmlFor="bundle-target-filter">Target</Label>
                      <NativeSelect
                        id="bundle-target-filter"
                        value={targetFilter}
                        onChange={(event) => setTargetFilter(event.target.value)}
                      >
                        <option value="">All targets</option>
                        {targets.map((target) => (
                          <option key={target} value={target}>
                            {targetLabels[target]}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                </ListToolbar>
                <div className="bundle-directory-heading directory-heading" aria-hidden="true">
                  <span>Bundle</span>
                  <span>Published channels</span>
                  <span>Created</span>
                  <span />
                </div>
                <ul className="divide-y">
                  {visibleEntries.map(({ bundle, channels }) => {
                    const primary =
                      channels.find((channel) => channel.name === 'stable') ?? channels[0];
                    const matchingChannels = channels.filter(
                      (channel) =>
                        channel !== primary &&
                        query &&
                        [channel.name, channel.versionId].some((value) =>
                          value.toLowerCase().includes(query),
                        ),
                    );
                    const otherChannels = channels.filter(
                      (channel) => channel !== primary && !matchingChannels.includes(channel),
                    );
                    const channelLink = ({ name, revision }: (typeof channels)[number]) => {
                      const scope = { workspaceId, bundleId: bundle.id, channel: name };
                      return (
                        <span key={name} className="bundle-published-channel">
                          <ConsoleLink
                            aria-description={`Open content on ${name}`}
                            href={bundleHref(scope, 'content')}
                          >
                            {name}
                          </ConsoleLink>
                          <ConsoleLink
                            aria-label={`Revision ${revision} on ${name} for ${bundle.name}`}
                            href={bundleHref(scope, 'releases') + '#revision-' + revision}
                          >
                            Revision {revision}
                          </ConsoleLink>
                        </span>
                      );
                    };
                    return (
                      <Disclosure key={bundle.id} asChild>
                        <li className="bundle-library-row directory-row">
                          <div className="bundle-directory-name flex min-w-0 flex-1 items-center gap-3">
                            <BookOpen
                              className="size-4 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <h3 className="break-words font-medium">
                                {primary ? (
                                  <ConsoleLink
                                    className="bundle-directory-link"
                                    aria-description={`Opens the ${primary.name} channel`}
                                    href={bundleHref(
                                      { workspaceId, bundleId: bundle.id, channel: primary.name },
                                      'content',
                                    )}
                                  >
                                    {bundle.name}
                                  </ConsoleLink>
                                ) : (
                                  bundle.name
                                )}
                              </h3>
                              {(bundle.origin !== 'created' || bundle.compatibilityTarget !== 'generic') && (
                                <span className="bundle-directory-meta">
                                  {[bundle.origin !== 'created' && sourceLabels[bundle.origin],
                                    bundle.compatibilityTarget !== 'generic' && targetLabels[bundle.compatibilityTarget]]
                                    .filter(Boolean).join(' · ')}
                                </span>
                              )}
                            </div>
                          </div>
                          <div
                            className="bundle-directory-channels"
                            aria-label={`Published channels for ${bundle.name}`}
                          >
                            <span className="bundle-directory-channel-label">
                              Published channels
                            </span>
                            {primary && channelLink(primary)}
                            {matchingChannels.map(channelLink)}
                            {otherChannels.length > 0 && (
                              <Disclosure className="bundle-channel-disclosure">
                                <DisclosureTrigger>
                                  Other channels ({otherChannels.length})
                                </DisclosureTrigger>
                                <DisclosureContent>
                                  {otherChannels.map(channelLink)}
                                </DisclosureContent>
                              </Disclosure>
                            )}
                            {!channels.length && (
                              <span className="text-sm text-muted-foreground">
                                No published channels
                              </span>
                            )}
                          </div>
                          <span className="bundle-directory-created">
                            <ReceiptTime value={bundle.createdAt} relative />
                          </span>
                          <DisclosureTrigger
                            className="bundle-reference-trigger"
                            title="SDK reference"
                            aria-label={`SDK reference for ${bundle.name}`}
                          >
                            <MoreHorizontal aria-hidden="true" className="size-4" />
                          </DisclosureTrigger>
                          <DisclosureContent className="bundle-reference-details">
                            <dl className="grid gap-4 sm:grid-cols-2">
                              {[
                                ['Workspace ID', workspaceId, 'Copy workspace ID'],
                                ['Bundle ID', bundle.id, 'Copy bundle ID'],
                              ].map(([label, value, copyLabel]) => (
                                <div key={label} className="min-w-0">
                                  <dt className="text-sm text-muted-foreground">{label}</dt>
                                  <dd className="flex items-center gap-2">
                                    <code className="min-w-0 break-all text-sm select-all">
                                      {value}
                                    </code>
                                    <CopyButton value={value} label={copyLabel} iconOnly />
                                  </dd>
                                </div>
                              ))}
                            </dl>
                            {channels.length > 0 && (
                              <div className="bundle-version-references">
                                {channels.map((channel) => (
                                  <div className="bundle-version-reference" key={channel.name}>
                                    <div>
                                      <span className="font-medium">{channel.name}</span>
                                      <span className="text-muted-foreground">
                                        {' '}
                                        · Revision {channel.revision}
                                      </span>
                                    </div>
                                    <div className="bundle-version-id">
                                      <span className="text-muted-foreground">Version ID</span>
                                      <code className="break-all select-all">
                                        {channel.versionId}
                                      </code>
                                      <CopyButton
                                        iconOnly
                                        value={channel.versionId}
                                        label={`Copy version ID for ${channel.name}`}
                                      />
                                    </div>
                                    <Button size="sm" variant="outline" asChild>
                                      <ConsoleLink
                                        aria-label={`App setup for ${channel.name}`}
                                        href={bundleHref(
                                          { workspaceId, bundleId: bundle.id, channel: channel.name },
                                          'connect',
                                        )}
                                      >
                                        App setup <ArrowRight aria-hidden="true" />
                                      </ConsoleLink>
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </DisclosureContent>
                        </li>
                      </Disclosure>
                    );
                  })}
                </ul>
                {!visibleEntries.length && (
                  <div className="grid justify-items-start gap-3 p-5">
                    <p className="break-all text-sm text-muted-foreground">
                      {query
                        ? `No bundles match “${bundleQuery}”.`
                        : 'No bundles match this target.'}
                    </p>
                    {targetFilter && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setTargetFilter('');
                          setBundleQuery('');
                          document.getElementById('bundle-search')?.focus();
                        }}
                      >
                        Reset filters
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
          {state.canEdit && storageReady && showCreate && !operation && (
            <BundleCreateForm
              workspaceId={workspaceId}
              pending={pending}
              source={source}
              name={name}
              initialText={initialText}
              importedFiles={importedFiles}
              readingFiles={readingFiles}
              json={json}
              channel={channel}
              compatibilityTarget={compatibilityTarget}
              confirmed={confirmed}
              preview={preview}
              validationError={validationError}
              importIssues={importIssues}
              onSourceChange={(value) => {
                setSource(value);
                setConfirmed(false);
              }}
              onNameChange={setName}
              onInitialTextChange={setInitialText}
              onImportedFilesChange={setImportedFiles}
              onReadingChange={setReadingFiles}
              onJsonChange={(value) => {
                setJson(value);
                setConfirmed(false);
              }}
              onChannelChange={setChannel}
              onCompatibilityTargetChange={setCompatibilityTarget}
              onConfirmedChange={setConfirmed}
              onCreate={() => void create()}
              onCancel={() => confirmDiscard(() => setShowCreate(false))}
            />
          )}
        </>
      )}
      {pending && <p role="status">Waiting for the service…</p>}
      {message && <p role="status">{message}</p>}
    </div>
  );
}

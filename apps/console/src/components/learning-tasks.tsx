import { LearningConfirm } from './confirm-dialog';
import { useBackgroundRefresh } from './use-background-refresh';
import { Checkbox } from './ui/checkbox';
import { Textarea } from './ui/textarea';
import { NativeSelect } from './ui/native-select';
import {
  useState,
  useEffect,
  useCallback,
  useRef,
  type DragEvent,
  type RefObject,
} from 'react';
import { useRouter } from '@tanstack/react-router';
import { FileUp } from 'lucide-react';
import type { LearningScope } from '../lib/learning';
import {
  mediaTypes,
  describeLearning,
  pendingTaskReads,
  type CentralCommand,
  type TaskCard,
  type Trial,
  type CardTrial,
  type Usage,
  type ImportStatus,
} from '../lib/central-learning';
import { learningRequest } from '../server/central-actions';
import { taskReviewRequest } from '../server/task-review-actions';
import {
  checkFailed,
  confirmAllDescription,
  confirmationSummary,
  emptyListText,
  filterCards,
  linkedTask,
  needsConfirmation as awaitsConfirmation,
  pageSize,
  recheckQueued,
  recheckSummary,
  shortTaskId,
  taskElementId,
  type Confirmation,
  type SplitFilter,
  type TaskReviewCommand,
} from '../lib/task-review';
import { downloadTextFile } from '../lib/download';
import { LearningImports } from './task-review';
import { LearningEvidence } from './learning-evidence';
import { Panel } from './panel';
import { ListToolbar } from './list-toolbar';
import { Field } from './ui/field';
import { Button } from './ui/button';
import { TaskEditor, lines, pretty } from './task-editor';

export { TaskEditor };

const maxImportBytes = 64 * 1024 * 1024;

/** A file chooser in a drop zone that shows the chosen file name. */
function FilePicker({
  id,
  name,
  accept,
  describedBy,
  fileName,
  onFileName,
}: {
  id: string;
  name: string;
  accept: string;
  describedBy: string;
  fileName: string;
  onFileName: (name: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const drop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (!file || !input.current) return;
    const files = new DataTransfer();
    files.items.add(file);
    input.current.files = files.files;
    onFileName(file.name);
  };
  return (
    <div
      className={
        'flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-4 py-4 transition-colors has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring/30 ' +
        (dragging ? 'border-ring bg-muted/60' : 'bg-muted/20')
      }
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={drop}
    >
      <input
        ref={input}
        id={id}
        name={name}
        type="file"
        accept={accept}
        className="sr-only"
        aria-describedby={describedBy}
        onChange={(e) => onFileName(e.currentTarget.files?.[0]?.name ?? '')}
      />
      <FileUp aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
      <Button
        type="button"
        variant="outline"
        tabIndex={-1}
        aria-hidden="true"
        onClick={() => input.current?.click()}
      >
        Choose file
      </Button>
      <span className="min-w-0 truncate text-sm" aria-hidden="true">
        {fileName || (
          <span className="text-muted-foreground">No file chosen, or drop one here</span>
        )}
      </span>
    </div>
  );
}

function ImportMaterial({
  scope,
  job,
  writing,
  writeRef,
  onWrite,
  setBusy,
  report,
  onImported,
}: {
  scope: LearningScope;
  job?: ImportStatus;
  writing: boolean;
  writeRef: RefObject<HTMLButtonElement | null>;
  onWrite: () => void;
  setBusy: (busy: boolean) => void;
  report: (message: string) => void;
  onImported: (job: ImportStatus) => Promise<void>;
}) {
  const [fileName, setFileName] = useState('');
  const setAside = job
    ? (job.setAsideCount ??
      (Array.isArray(job.setAside) ? job.setAside.length : (job.setAside ?? 0)))
    : 0;
  return (
    <Panel
      title="Import material"
      description="Turn past requests and answers into tasks. Each row or conversation becomes one task."
      actions={
        <Button
          ref={writeRef}
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={writing}
          aria-controls="learning-write-task"
          onClick={onWrite}
        >
          Write a task
        </Button>
      }
      footer={
        <>
          <span className="panel-footer-note" role="status">
            {job &&
              `${job.rows} rows · ${job.converted} converted · ${job.pending} pending · ${setAside} set aside`}
          </span>
          <Button type="submit" form="learning-import-form">
            Import tasks
          </Button>
        </>
      }
    >
      <form
        id="learning-import-form"
        className="form-grid"
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const data = new FormData(form);
          const file = data.get('file') as File;
          if (!file?.size) {
            report('Choose a file to import.');
            return;
          }
          if (file.size > maxImportBytes) {
            report('Imports must fit in 64 MiB.');
            return;
          }
          const format = mediaTypes[file.name.split('.').at(-1)!.toLowerCase()];
          if (!format) {
            report('Choose an XLSX, CSV, JSONL or text file.');
            return;
          }
          try {
            setBusy(true);
            report('');
            const params = new URLSearchParams({
              ...scope,
              filename: file.name,
            });
            const response = await fetch('/learning-import?' + params, {
              method: 'POST',
              headers: { 'content-type': format },
              body: file,
            });
            if (!response.ok)
              throw Error(
                (await response.json().catch(() => null))?.error?.message || 'Import failed.',
              );
            const next: ImportStatus = await response.json();
            form.reset();
            setFileName('');
            await onImported(next);
          } catch (e) {
            report(e instanceof Error ? e.message : 'Could not import material.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field
          label="Spreadsheet, CSV or JSONL"
          htmlFor="learning-file"
          hint="XLSX, CSV, JSONL or text, up to 64 MiB."
        >
          <FilePicker
            id="learning-file"
            name="file"
            accept=".xlsx,.csv,.jsonl,.txt"
            describedBy="learning-file-hint"
            fileName={fileName}
            onFileName={setFileName}
          />
        </Field>
      </form>
      {job?.status === 'failed' && (
        <p role="alert" data-tone="danger" className="rounded-md border px-3 py-2 text-sm">
          {job.message || 'Import failed.'}
        </p>
      )}
      {Array.isArray(job?.setAside) && job.setAside.length > 0 && (
        <ul aria-label="Set-aside rows" className="space-y-1 text-sm">
          {job.setAside.map(({ row, source, reason }) => (
            <li key={source + ':' + row}>
              {source} · Row {row}: {describeLearning(reason)}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function WriteTask({
  run,
  onClose,
}: {
  run: (data: CentralCommand) => Promise<boolean>;
  onClose: () => void;
}) {
  const [graderType, setGraderType] = useState('criteria');
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <Panel
      id="learning-write-task"
      title="Write a task"
      description="Add one task by hand. Use an expected answer for a value that must match, or criteria for free text."
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="learning-write-task-form">
            Create task
          </Button>
        </>
      }
    >
      <form
        id="learning-write-task-form"
        className="form-grid"
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const data = new FormData(form);
          const ok = await run({
            action: 'create',
            body: {
              input: String(data.get('input')),
              grader:
                graderType === 'exact'
                  ? { type: 'exact', expected: String(data.get('answer')) }
                  : {
                      type: 'criteria',
                      criteria: lines(String(data.get('answer'))),
                      ...(data.get('reference')
                        ? { reference: String(data.get('reference')) }
                        : {}),
                    },
            },
          });
          if (ok) form.reset();
        }}
      >
        <Field label="Task input" htmlFor="write-task-input">
          <Textarea ref={first} id="write-task-input" name="input" required />
        </Field>
        <Field label="Grading method" htmlFor="write-task-method">
          <NativeSelect
            id="write-task-method"
            className="w-full sm:w-72"
            value={graderType}
            onChange={(e) => setGraderType(e.target.value)}
          >
            <option value="criteria">Check criteria</option>
            <option value="exact">Match an expected answer</option>
          </NativeSelect>
        </Field>
        <Field
          label={graderType === 'exact' ? 'Expected answer' : 'Criteria (one per line)'}
          htmlFor="write-task-answer"
        >
          <Textarea id="write-task-answer" name="answer" required />
        </Field>
        {graderType === 'criteria' && (
          <Field label="Reference answer (optional)" htmlFor="write-task-reference">
            <Textarea id="write-task-reference" name="reference" />
          </Field>
        )}
      </form>
    </Panel>
  );
}

const tokens = new Intl.NumberFormat('en-US');

export function LearningTasks({
  scope,
  rounds,
  edit,
  refresh,
}: {
  scope: LearningScope;
  rounds: string[];
  edit: boolean;
  refresh: () => Promise<void>;
}) {
  const router = useRouter({ warn: false });
  const { workspaceId, bundleId } = scope;
  const [cards, setCards] = useState<TaskCard[]>();
  const [usage, setUsage] = useState<Usage[]>();
  const [job, setJob] = useState<ImportStatus>();
  const [trial, setTrial] = useState<CardTrial>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const [flagged, setFlagged] = useState(false);
  const [admission, setAdmission] = useState('');
  const [interval, setIntervalMs] = useState(3000);
  const [source, setSource] = useState('');
  const [split, setSplit] = useState<SplitFilter>('');
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{ id: string; seq: number }>();
  const focus = focusTarget?.id;
  const [writing, setWriting] = useState(false);
  const writeButton = useRef<HTMLButtonElement>(null);
  const scopeVersionRef = useRef(0);
  const filters = { split, admission, source, flagged, needsConfirmation: confirming };
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const visible = cards ? filterCards(cards, filters) : [];
  const lastPage = Math.max(0, Math.ceil(visible.length / pageSize) - 1);
  const currentPage = Math.min(lastPage, page);
  const shown = visible.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const toConfirm = shown.filter(awaitsConfirmation).map((c) => c.taskId);
  const failedChecks = cards?.filter(checkFailed).length ?? 0;
  const [revision, reload] = useState(0);
  const load = useCallback(
    <T,>(data: Parameters<typeof taskReviewRequest>[0]) => taskReviewRequest<T>(data),
    [],
  );
  useEffect(() => {
    scopeVersionRef.current += 1;
    return () => {
      scopeVersionRef.current += 1;
    };
  }, [workspaceId, bundleId]);
  useEffect(() => {
    let active = true;
    const target = { workspaceId, bundleId };
    void Promise.all([
      learningRequest<TaskCard[]>({ ...target, action: 'tasks' }),
      learningRequest<{ items: Usage[] }>({ ...target, action: 'usage' }),
    ]).then(
      ([tasks, days]) => {
        if (active) {
          setCards(tasks);
          setUsage(days.items);
        }
      },
      () => {
        if (active) report('Could not load tasks or usage.');
      },
    );
    return () => {
      active = false;
    };
  }, [workspaceId, bundleId, revision]);
  // Follow `#task-<id>` and `?task=<id>` links once the cards are loaded.
  const loaded = cards !== undefined;
  const scrolled = useRef<number>(undefined);
  useEffect(() => {
    if (!loaded) return;
    const follow = (location: { hash: string; search: string }) => {
      const id = linkedTask(location);
      scrolled.current = undefined;
      setFocusTarget((previous) => (id ? { id, seq: (previous?.seq ?? 0) + 1 } : undefined));
    };
    follow(
      router
        ? { hash: router.state.location.hash, search: router.state.location.searchStr }
        : window.location,
    );
    const onHashChange = () => follow(window.location);
    window.addEventListener('hashchange', onHashChange);
    const unsubscribe = router?.subscribe('onResolved', (event) => {
      follow({ hash: event.toLocation.hash, search: event.toLocation.searchStr });
    });
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      unsubscribe?.();
    };
  }, [loaded, router]);
  useEffect(() => {
    if (!loaded || !focusTarget) return;
    const currentCards = cardsRef.current;
    if (!currentCards) return;
    let index = filterCards(currentCards, filtersRef.current).findIndex(
      (c) => c.taskId === focusTarget.id,
    );
    if (index < 0 && currentCards.some((c) => c.taskId === focusTarget.id)) {
      // The linked task is hidden by a filter: clear the filters so it can be shown.
      setSplit('');
      setAdmission('');
      setSource('');
      setFlagged(false);
      setConfirming(false);
      index = currentCards.findIndex((c) => c.taskId === focusTarget.id);
    }
    if (index < 0) {
      setNotice(
        `Task ${shortTaskId(focusTarget.id)} was not found. It may have been deleted. Check the task ID in the link.`,
      );
      setFocusTarget(undefined);
      return;
    }
    setPage(Math.floor(index / pageSize));
  }, [focusTarget, loaded]);
  const focusShown = Boolean(focus) && shown.some((c) => c.taskId === focus);
  useEffect(() => {
    if (!focusTarget || !focusShown || scrolled.current === focusTarget.seq) return;
    scrolled.current = focusTarget.seq;
    const element = document.getElementById(taskElementId(focusTarget.id));
    element?.scrollIntoView({ block: 'start' });
    element?.focus({ preventScroll: true });
  }, [focusTarget, focusShown]);
  const { trialId, importId, enabled } = pendingTaskReads(trial, job, cards);
  const wasPollingEnabled = useRef(false);
  useEffect(() => {
    if (enabled && !wasPollingEnabled.current) {
      setIntervalMs(3000);
    }
    wasPollingEnabled.current = enabled;
  }, [enabled]);
  useBackgroundRefresh(
    async () => {
      const scopeVersion = scopeVersionRef.current;
      try {
        if (trialId) {
          const next = await learningRequest<Trial>({ ...scope, action: 'trial', id: trialId });
          if (scopeVersion !== scopeVersionRef.current) return;
          setTrial((current) =>
            current && current.trialId === trialId ? { ...next, taskId: current.taskId } : current,
          );
        }
        let reloadCards = cardsRef.current?.some((card) => card.admission === 'pending');
        if (importId) {
          const next = await learningRequest<ImportStatus>({
            ...scope,
            action: 'progress',
            id: importId,
          });
          if (scopeVersion !== scopeVersionRef.current) return;
          setJob((current) => (current?.importId === importId ? next : current));
          if (job?.pending !== next.pending || job?.status !== next.status) {
            reloadCards = true;
          }
        }
        if (reloadCards) {
          const nextCards = await learningRequest<TaskCard[]>({ ...scope, action: 'tasks' });
          if (scopeVersion !== scopeVersionRef.current) return;
          setCards(nextCards);
        }
      } finally {
        if (scopeVersion === scopeVersionRef.current) {
          setIntervalMs((n) => Math.min(30000, n * 2));
        }
      }
    },
    { enabled, interval, allowScroll: true, allowButtonFocus: true },
  );
  async function run(data: CentralCommand) {
    const scopeVersion = scopeVersionRef.current;
    setBusy(true);
    report('');
    try {
      const request = { ...scope, ...data };
      if (data.action === 'try') {
        const result = await learningRequest<{ trialId: string }>(request);
        if (scopeVersion !== scopeVersionRef.current) return false;
        setIntervalMs(3000);
        setTrial({ taskId: data.id, trialId: result.trialId, status: 'pending' });
      } else if (data.action === 'export') {
        const result = await learningRequest<unknown>(request);
        if (scopeVersion !== scopeVersionRef.current) return false;
        downloadTextFile('held-out-tasks.json', pretty(result), 'application/json');
      } else {
        await learningRequest(request);
      }
      if (scopeVersion !== scopeVersionRef.current) return false;
      if (!['try', 'export'].includes(data.action)) {
        reload((n) => n + 1);
        await refresh();
      }
      return true;
    } catch (e) {
      if (scopeVersion === scopeVersionRef.current) {
        report(e instanceof Error ? e.message : 'Request failed.');
      }
      return false;
    } finally {
      if (scopeVersion === scopeVersionRef.current) {
        setBusy(false);
      }
    }
  }
  async function review(data: TaskReviewCommand) {
    const scopeVersion = scopeVersionRef.current;
    setBusy(true);
    report('');
    setNotice('');
    try {
      const request = { workspaceId, bundleId, ...data };
      if (data.action === 'confirm') {
        const result = await taskReviewRequest<Confirmation>(request);
        if (scopeVersion !== scopeVersionRef.current) return;
        setNotice(confirmationSummary(result));
      } else if (data.action === 'recheck') {
        await taskReviewRequest(request);
        if (scopeVersion !== scopeVersionRef.current) return;
        setNotice(recheckQueued);
      } else if (data.action === 'recheckAll') {
        const result = await taskReviewRequest<{ taskIds: string[] }>(request);
        if (scopeVersion !== scopeVersionRef.current) return;
        setNotice(recheckSummary(result.taskIds.length));
      }
      setIntervalMs(3000);
      reload((n) => n + 1);
      await refresh();
    } catch (e) {
      if (scopeVersion === scopeVersionRef.current) {
        report(e instanceof Error ? e.message : 'Request failed.');
      }
    } finally {
      if (scopeVersion === scopeVersionRef.current) {
        setBusy(false);
      }
    }
  }
  const admitted = cards?.filter((t) => t.admission === 'admitted').length ?? 0;
  const setAside = cards?.filter((t) => t.admission === 'set-aside').length ?? 0;
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      {error && (
        <p role="alert" data-tone="danger" className="rounded-lg border px-4 py-3 text-sm">
          {error}
        </p>
      )}
      {edit && (
        <div className="space-y-4">
          <ImportMaterial
            scope={scope}
            job={job}
            writing={writing}
            writeRef={writeButton}
            onWrite={() => setWriting((open) => !open)}
            setBusy={setBusy}
            report={report}
            onImported={async (next) => {
              setJob(next);
              setIntervalMs(3000);
              reload((n) => n + 1);
              await refresh();
            }}
          />
          {writing && (
            <WriteTask
              run={run}
              onClose={() => {
                setWriting(false);
                writeButton.current?.focus();
              }}
            />
          )}
        </div>
      )}
      <LearningImports
        scope={{ workspaceId, bundleId }}
        revision={`${revision}:${job?.importId}:${job?.status}:${job?.pending}`}
        load={load}
      />
      <Panel
        title="Tasks"
        description={cards ? `${admitted} admitted · ${setAside} set aside` : undefined}
        flush
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void run({ action: 'export' })}>
              Export held-out tasks
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                report('');
                reload((n) => n + 1);
                void refresh().catch(() => report('Could not refresh learning status.'));
              }}
            >
              Refresh tasks
            </Button>
          </>
        }
      >
        <ListToolbar role="group" aria-label="Filter tasks">
          <div className="flex min-h-9 items-center gap-2">
            <label htmlFor="task-filter-split" className="text-sm text-muted-foreground">
              Split
            </label>
            <NativeSelect
              id="task-filter-split"
              value={split}
              onChange={(e) => {
                setSplit(e.target.value as SplitFilter);
                setPage(0);
              }}
            >
              <option value="">All splits</option>
              <option value="evolve">Evolve</option>
              <option value="held-out">Held-out</option>
            </NativeSelect>
          </div>
          <div className="flex min-h-9 items-center gap-2">
            <Checkbox
              id="task-filter-confirmation"
              checked={confirming}
              onCheckedChange={(checked) => {
                setConfirming(checked === true);
                setPage(0);
              }}
            />
            <label htmlFor="task-filter-confirmation" className="text-sm">
              Needs confirmation
            </label>
          </div>
          <div className="flex min-h-9 items-center gap-2">
            <Checkbox
              id="task-filter-flagged"
              checked={flagged}
              onCheckedChange={(checked) => {
                setFlagged(checked === true);
                setPage(0);
              }}
            />
            <label htmlFor="task-filter-flagged" className="text-sm">
              Flagged only
            </label>
          </div>
          <div className="flex min-h-9 items-center gap-2">
            <label htmlFor="task-filter-admission" className="text-sm text-muted-foreground">
              Admission
            </label>
            <NativeSelect
              id="task-filter-admission"
              value={admission}
              onChange={(e) => {
                setAdmission(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All tasks</option>
              <option value="admitted">Admitted</option>
              <option value="pending">Pending</option>
              <option value="set-aside">Set aside</option>
            </NativeSelect>
          </div>
          <div className="flex min-h-9 items-center gap-2">
            <label htmlFor="task-filter-source" className="text-sm text-muted-foreground">
              Task source
            </label>
            <NativeSelect
              id="task-filter-source"
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All sources</option>
              <option value="import">Imported</option>
              <option value="console">Console</option>
            </NativeSelect>
          </div>
        </ListToolbar>
        <div className="grid gap-3 p-4">
          {notice && (
            <p role="status" data-tone="info" className="rounded-md border px-3 py-2 text-sm">
              {notice}
            </p>
          )}
          {edit && (toConfirm.length > 0 || failedChecks > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {toConfirm.length > 0 && (
                <LearningConfirm
                  label="Confirm all shown"
                  description={confirmAllDescription(toConfirm.length)}
                  onConfirm={() => void review({ action: 'confirm', taskIds: toConfirm })}
                />
              )}
              {failedChecks > 0 && (
                <Button variant="outline" onClick={() => void review({ action: 'recheckAll' })}>
                  Run all failed checks again
                </Button>
              )}
            </div>
          )}
          {!cards ? (
            <p className="text-sm text-muted-foreground">Loading tasks…</p>
          ) : visible.length === 0 ? (
            <p className="text-sm text-muted-foreground">{emptyListText(filters)}</p>
          ) : (
            shown.map((card) => (
              <TaskEditor
                key={card.taskId + ':' + card.addedRevision}
                trial={trial}
                card={card}
                edit={edit}
                focused={focus === card.taskId}
                run={(data) => void run(data)}
                recheck={(id) => void review({ action: 'recheck', id })}
              >
                {card.flagReason && (
                  <LearningEvidence scope={scope} roundIds={rounds} taskId={card.taskId} />
                )}
              </TaskEditor>
            ))
          )}
          {lastPage > 0 && (
            <nav
              aria-label="Task pages"
              className="flex flex-wrap items-center justify-between gap-3 pt-1"
            >
              <Button
                variant="outline"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous tasks
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {currentPage + 1} of {lastPage + 1}
              </span>
              <Button
                variant="outline"
                disabled={currentPage === lastPage}
                onClick={() => setPage(currentPage + 1)}
              >
                Next tasks
              </Button>
            </nav>
          )}
        </div>
      </Panel>
      <Panel
        title="Daily usage"
        description="Rounds, rollouts and model tokens for each UTC day."
        flush
      >
        {!usage ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">Loading usage…</p>
        ) : usage.length ? (
          <ul className="divide-y text-sm">
            {usage.map((d) => (
              <li
                key={d.day}
                className="data-value flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2"
              >
                <span className="font-medium">{d.day} UTC</span>
                <span className="text-muted-foreground">
                  {d.rounds} rounds · {d.rollouts} rollouts ·{' '}
                  {tokens.format(d.optimizerTokens + d.taskTokens + d.judgeTokens)} tokens
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">No usage recorded.</p>
        )}
      </Panel>
    </fieldset>
  );
}

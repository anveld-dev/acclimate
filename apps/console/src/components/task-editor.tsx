import { useRef, useState, type ReactNode } from 'react';
import { ChevronRight, MoreHorizontal } from 'lucide-react';
import {
  describeLearning,
  type CardTrial,
  type CentralCommand,
  type TaskCard,
} from '../lib/central-learning';
import {
  checkFailed,
  describeAdmissionReason,
  describeTrialError,
  needsConfirmation as awaitsConfirmation,
  scoreText,
  shortTaskId,
  taskElementId,
} from '../lib/task-review';
import { ConfirmDialog } from './confirm-dialog';
import { StatusBadge, type StatusTone } from './status-badge';
import { TaskId } from './task-review';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Field } from './ui/field';
import { Textarea } from './ui/textarea';

export const pretty = (value: unknown) => JSON.stringify(value, null, 2);
export const lines = (value: string) =>
  value
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

const codeBlock =
  'rounded-md border bg-muted/40 px-3 py-2 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words';
const sectionLabel = 'text-xs font-medium text-muted-foreground';
const fieldText = (value: unknown) => (typeof value === 'string' ? value : pretty(value));

function readField(data: FormData, name: string, original: unknown) {
  const value = String(data.get(name) ?? '');
  return original === undefined || typeof original === 'string' ? value : JSON.parse(value);
}

function admissionBadge(card: TaskCard): { label: string; tone: StatusTone } {
  if (awaitsConfirmation(card)) return { label: 'Needs your confirmation', tone: 'warning' };
  if (card.admission === 'admitted') return { label: 'Admitted', tone: 'success' };
  if (card.admission === 'set-aside') return { label: 'Set aside', tone: 'danger' };
  if (card.admission === 'pending') return { label: 'Pending', tone: 'info' };
  return { label: describeLearning(card.admission), tone: 'neutral' };
}

function taskSource(card: TaskCard) {
  const place = card.sourceFile
    ? card.sourceFile + (card.sourceRow ? ', row ' + card.sourceRow : '')
    : card.sourceRow
      ? 'Row ' + card.sourceRow
      : '';
  if (card.source === 'import') return place || 'Imported';
  return place ? 'Console · ' + place : 'Written in the console';
}

export function TaskEditor({
  card,
  edit,
  run,
  recheck,
  trial,
  focused,
  children,
}: {
  trial?: CardTrial;
  card: TaskCard;
  edit: boolean;
  run: (data: CentralCommand) => void;
  recheck?: (id: string) => void;
  focused?: boolean;
  /** Extra content at the foot of the card, such as the last rollout of a flagged task. */
  children?: ReactNode;
}) {
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const elementId = taskElementId(card.taskId);
  const short = shortTaskId(card.taskId);
  const unconfirmed = card.split === 'held-out' && !card.confirmedBy;
  const admission = admissionBadge(card);
  const exact = card.grader.type === 'exact';
  return (
    <article
      id={elementId}
      tabIndex={-1}
      className={
        'space-y-3 rounded-lg border bg-card p-4 outline-none' +
        (focused ? ' ring-2 ring-primary' : '')
      }
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <TaskId id={card.taskId} />
        <span className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={card.split === 'held-out' ? 'info' : 'neutral'}>
            {card.split}
          </StatusBadge>
          <StatusBadge
            tone={admission.tone}
            title={awaitsConfirmation(card) ? undefined : describeLearning(card.admission)}
          >
            {admission.label}
          </StatusBadge>
        </span>
        <span className="min-w-0 text-sm break-words text-muted-foreground sm:ml-auto">
          {taskSource(card)}
        </span>
      </header>
      {card.flagReason && (
        <p data-tone="warning" className="rounded-md border px-3 py-2 text-sm">
          {describeLearning(card.flagReason)}
        </p>
      )}
      {card.admissionReason && (
        <p
          data-tone={card.admission === 'set-aside' ? 'danger' : 'neutral'}
          className="rounded-md border px-3 py-2 text-sm"
        >
          {describeAdmissionReason(card.admissionReason)}
        </p>
      )}
      <div className="space-y-1.5">
        <h4 className={sectionLabel}>Input</h4>
        <pre className={codeBlock}>{fieldText(card.input)}</pre>
      </div>
      <div className="space-y-1.5">
        <h4 className={sectionLabel}>{exact ? 'Expected answer' : 'Criteria'}</h4>
        {card.grader.type === 'exact' ? (
          <pre className={codeBlock}>{fieldText(card.grader.expected)}</pre>
        ) : (
          <ul className="list-disc space-y-0.5 pl-5 text-sm">
            {card.grader.criteria.map((criterion, i) => (
              <li key={i}>{criterion}</li>
            ))}
          </ul>
        )}
      </div>
      {card.grader.type === 'criteria' && card.grader.reference != null && (
        <details className="group/reference text-sm">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 transition-transform group-open/reference:rotate-90"
            />
            Reference answer
          </summary>
          <p className="mt-1.5 pl-5 whitespace-pre-wrap">{fieldText(card.grader.reference)}</p>
        </details>
      )}
      {unconfirmed && (
        <div
          data-tone="warning"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-sm"
        >
          <p className="min-w-0 flex-1 basis-80">
            Held-out tasks catch regressions and are never shown to the optimizer, so a person
            confirms the {exact ? 'expected answer' : 'criteria'} before the task counts. Review
            this task and confirm it.
          </p>
          {edit && (
            <Button
              size="sm"
              onClick={() => run({ action: 'edit', id: card.taskId, body: { confirm: true } })}
            >
              {exact ? 'Confirm expected answer' : 'Confirm criteria'}
            </Button>
          )}
        </div>
      )}
      {edit && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => run({ action: 'try', id: card.taskId })}>
              Try task
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={editing}
              aria-controls={elementId + '-edit'}
              onClick={() => setEditing((open) => !open)}
            >
              Edit task
            </Button>
            {recheck && checkFailed(card) && (
              <Button variant="outline" size="sm" onClick={() => recheck(card.taskId)}>
                Run check again
              </Button>
            )}
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  ref={more}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto"
                  aria-label={`More actions for task ${short}`}
                >
                  <MoreHorizontal aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-40">
                <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                  Delete task
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <ConfirmDialog
              open={deleting}
              onOpenChange={setDeleting}
              label="Delete task"
              description="Retire this task from future rounds. Past rounds keep their original task revision."
              destructive
              returnFocusRef={more}
              onConfirm={() => run({ action: 'retire', id: card.taskId })}
            />
          </div>
          {editing && (
            <form
              id={elementId + '-edit'}
              aria-label={`Edit task ${short}`}
              className="space-y-4 rounded-md border bg-muted/20 p-4"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                try {
                  const input = readField(data, 'input', card.input);
                  const value = String(data.get('value'));
                  const grader: TaskCard['grader'] =
                    card.grader.type === 'exact'
                      ? { type: 'exact', expected: readField(data, 'value', card.grader.expected) }
                      : {
                          type: 'criteria',
                          criteria: lines(value),
                          ...(String(data.get('reference') ?? '').trim()
                            ? { reference: readField(data, 'reference', card.grader.reference) }
                            : {}),
                        };
                  setError('');
                  run({
                    action: 'edit',
                    id: card.taskId,
                    body: { input, grader },
                  });
                } catch {
                  setError('Keep structured inputs and answers in valid JSON.');
                }
              }}
            >
              <Field label="Task input" htmlFor={elementId + '-input'}>
                <Textarea
                  id={elementId + '-input'}
                  name="input"
                  defaultValue={fieldText(card.input)}
                  required
                />
              </Field>
              <Field
                label={exact ? 'Expected answer' : 'Criteria (one per line)'}
                htmlFor={elementId + '-value'}
              >
                <Textarea
                  id={elementId + '-value'}
                  name="value"
                  defaultValue={
                    card.grader.type === 'exact'
                      ? fieldText(card.grader.expected)
                      : card.grader.criteria.join('\n')
                  }
                  required
                />
              </Field>
              {card.grader.type === 'criteria' && (
                <Field label="Reference answer (optional)" htmlFor={elementId + '-reference'}>
                  <Textarea
                    id={elementId + '-reference'}
                    name="reference"
                    defaultValue={fieldText(card.grader.reference)}
                  />
                </Field>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button>Save task</Button>
              </div>
            </form>
          )}
        </>
      )}
      {trial?.taskId === card.taskId && (
        <section
          aria-label="Trial result"
          className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm"
          role="status"
        >
          <h3 className="font-medium">
            Trial ·{' '}
            {trial.status === 'failed'
              ? 'Executor error'
              : trial.status === 'pending'
                ? 'Waiting for executor'
                : 'Completed'}
          </h3>
          {trial.status === 'failed' && (
            <p>
              {describeTrialError(trial.error?.code)}
              {trial.error?.code && <> Error code: {trial.error.code}.</>}
            </p>
          )}
          {trial.verdict && (
            <>
              <p>
                {trial.verdict.passed ? 'Passed' : 'Failed'}
                {typeof trial.verdict.score === 'number' &&
                  ' · ' + scoreText(trial.verdict.score)}{' '}
                · Judge reasoning
              </p>
              <pre className={codeBlock}>{pretty(trial.verdict.reasons)}</pre>
              <p className={sectionLabel}>Output</p>
              <pre className={codeBlock}>{fieldText(trial.output)}</pre>
              <details>
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                  Gateway log
                </summary>
                <pre className={codeBlock + ' mt-1.5'}>{pretty(trial.gatewayLog)}</pre>
              </details>
            </>
          )}
        </section>
      )}
      {children}
    </article>
  );
}

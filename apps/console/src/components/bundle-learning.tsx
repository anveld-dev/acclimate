import { LearningConfirm } from './confirm-dialog';
import { NativeSelect } from './ui/native-select';
import { describeLearning, selectedModels } from '../lib/central-learning';
import { useModelProvider } from './use-model-provider';
import { useBackgroundRefresh } from './use-background-refresh';
import type { LearningRound, LearningLoop, LearningRoundSummary } from '@anveld/acclimate-sdk';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, RotateCw } from 'lucide-react';
import { bundleHref } from '../navigation';
import {
  FailureCause,
  ImprovementMemory,
  LearningRoundDetail,
  VersionId,
} from './learning-details';
import { ScoreCurves } from './learning-score-curves';
import { RoundList, rollbackDescription } from './learning-round-list';
import { ReceiptTime } from './receipt-time';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { learningRequest } from '../server/central-actions';
import { splitDeficit, type CentralCommand } from '../lib/central-learning';
import { LearningTasks } from './learning-tasks';
import { workspaceHref } from '../navigation';
import type { LearningState } from '../server/learning-core';
import { activeRoundStates } from '../lib/learning';
import type { LearningScope } from '../lib/learning';
import { Panel } from './panel';
import { SubTabs } from './sub-tabs';
import { Field, FieldGrid } from './ui/field';
import { StatusBadge, type StatusTone } from './status-badge';
import { ConsoleLink } from './console-link';
import { percent } from '../lib/format';

export const learningTabs = ['overview', 'tasks', 'settings', 'memory'] as const;
export type LearningTab = (typeof learningTabs)[number];
const tabLabels: Record<LearningTab, string> = {
  overview: 'Overview',
  tasks: 'Tasks',
  settings: 'Settings',
  memory: 'Memory',
};

/**
 * The Learning sub-tab a URL opens. No `tab` means Overview, except that a `memory` link from
 * before the sub-tabs existed opens Memory.
 */
export function learningTab(search: Record<string, unknown>): LearningTab {
  const tab = search.tab;
  if (typeof tab === 'string' && (learningTabs as readonly string[]).includes(tab))
    return tab as LearningTab;
  return search.memory !== undefined ? 'memory' : 'overview';
}

type ReadyState = Extract<LearningState, { ok: true }>;

const PROGRESS_POLL_MIN = 3000;
const PROGRESS_POLL_MAX = 30000;

/**
 * The next progress poll delay. Polls back off while nothing changes, so an idle or stalled round
 * costs few reads, and return to the shortest delay when more rollouts are scored, so an active
 * round stays responsive.
 */
export function nextProgressPollDelay(
  delay: number,
  previousScored: number | undefined,
  scored: number | undefined,
): number {
  if (scored !== undefined && previousScored !== undefined && scored !== previousScored)
    return PROGRESS_POLL_MIN;
  return Math.min(PROGRESS_POLL_MAX, delay * 2);
}

/** The status message after a learning command succeeds, or none for commands without one. */
export function learningCommandNotice(
  command: CentralCommand,
  message?: string,
): string | undefined {
  if (command.action === 'rollback') return message ?? 'Rollback request completed.';
  if (command.action === 'configure') return 'Learning settings saved.';
  if (command.action === 'unblock') return 'Version unblocked. Future rounds may adopt it again.';
  return undefined;
}

/** The loop's state as a badge: running, waiting, paused, stopped or not set up. */
function loopBadge(loop: LearningLoop | null): { label: string; tone: StatusTone } {
  if (!loop) return { label: 'Not set up', tone: 'neutral' };
  if (loop.status === 'paused') return { label: 'Paused', tone: 'warning' };
  if (loop.status === 'stopped') return { label: 'Stopped', tone: 'neutral' };
  if (loop.waiting) return { label: 'Waiting', tone: 'info' };
  return { label: 'Running', tone: 'success' };
}

/** What the loop is doing now, why it waits or paused, and what to do about it. */
function LoopMessages({
  loop,
  latest,
  href,
  settingsHref,
}: {
  loop: LearningLoop;
  latest?: LearningRoundSummary;
  href: (id: string) => string;
  settingsHref: string;
}) {
  const needed = loop.evolveTasksNeeded;
  return (
    <div className="learning-messages">
      <p>
        {describeLearning(loop.status)} {loop.pauseReason && describeLearning(loop.pauseReason)}{' '}
        {loop.waiting && describeLearning(loop.waiting)}
        {loop.waiting === 'models-not-allowed' && (
          <>
            {' '}
            <ConsoleLink className="learning-inline-link" href={settingsHref}>
              Open learning settings
            </ConsoleLink>
          </>
        )}
      </p>
      {(loop.waiting === 'daily-cap' || loop.waiting === 'provider-unavailable') &&
        loop.nextRoundAt && (
          <p>
            The next round can start at <ReceiptTime value={loop.nextRoundAt} />.
          </p>
        )}
      {loop.waiting === 'no-new-evidence' && needed != null && needed > 0 && (
        <p>
          Add or change {needed} more evolve {needed === 1 ? 'task' : 'tasks'} to start another
          round.
        </p>
      )}
      {loop.pauseReason === 'failed-rounds' && latest?.state === 'failed' && (
        <p>
          {latest.failureCause ? (
            <>
              Round {latest.number} failed: <FailureCause cause={latest.failureCause} />
            </>
          ) : (
            <>
              Round {latest.number} failed. {latest.reason && describeLearning(latest.reason)}
            </>
          )}{' '}
          <ConsoleLink className="learning-inline-link" href={href(latest.id)}>
            Inspect round {latest.number}
          </ConsoleLink>
        </p>
      )}
    </div>
  );
}

/**
 * The active round as a tracker: its link and scoring progress, then its six steps as a rail
 * with the finished steps in ink and the current one in the signal colour.
 */
function ActiveRound({
  state,
  loop,
  progress,
  href,
}: {
  state: ReadyState;
  loop: LearningLoop;
  progress: { scored: number; total: number } | null;
  href: (id: string) => string;
}) {
  const active = loop.activeRound;
  if (!active) return null;
  const current = activeRoundStates.indexOf(active.state as (typeof activeRoundStates)[number]);
  const evaluation = !progress ? state.activeEvaluation : null;
  const ratio = progress
    ? progress.total > 0
      ? progress.scored / progress.total
      : 0
    : evaluation && evaluation.cases > 0
      ? evaluation.reportedCases / evaluation.cases
      : null;
  const live = loop.status === 'running' && !loop.waiting;
  return (
    <section aria-label="Active round" className="learning-round">
      <div className="learning-round-head">
        <span className="learning-round-dot" data-live={live || undefined} aria-hidden="true" />
        <ConsoleLink className="learning-round-link" href={href(active.id)}>
          Round {active.number}
          <ArrowRight aria-hidden="true" />
        </ConsoleLink>
        {progress && (
          <p className="learning-round-count">
            {progress.scored} of {progress.total} rollouts scored
            {ratio !== null && <span aria-hidden="true"> · {Math.round(ratio * 100)}%</span>}
          </p>
        )}
        {evaluation && (
          <p className="learning-round-count">
            <span className="capitalize">{evaluation.role}</span>
            {evaluation.sample !== null && ` sample ${evaluation.sample}`}
            {' · '}
            {evaluation.split === 'heldOut' ? 'Held-out monitoring' : 'Evolve'}
            {' · '}
            {describeLearning('evaluation.' + evaluation.status)}
            {' · '}
            {evaluation.reportedCases} of {evaluation.cases} cases reported
          </p>
        )}
      </div>
      {ratio !== null && (
        <div className="learning-progress" aria-hidden="true">
          <span style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }} />
        </div>
      )}
      <ol className="learning-steps">
        {activeRoundStates.map((roundState, index) => (
          <li
            key={roundState}
            aria-current={active.state === roundState ? 'step' : undefined}
            data-state={
              active.state === roundState ? 'current' : index < current ? 'done' : 'upcoming'
            }
          >
            {describeLearning('round.' + roundState)}
            {active.state === roundState && ' (current)'}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A label and value in the status panel's telemetry strip. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="learning-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function BundleLearning({
  scope,
  state,
  refresh,
  tab = 'overview',
}: {
  scope: LearningScope;
  state: LearningState;
  refresh: () => Promise<void>;
  tab?: LearningTab;
}) {
  const statusHeading = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const focusNotice = useRef(false);
  useEffect(() => {
    if (!notice || !focusNotice.current) return;
    focusNotice.current = false;
    noticeRef.current?.focus();
  }, [notice]);
  const { provider, error: providerError } = useModelProvider(scope.workspaceId);
  const [selectedTask, setTask] = useState('');
  const [selectedJudge, setJudge] = useState('');
  const loop = state.ok ? state.loop : null;
  const [liveProgress, setLiveProgress] = useState<{
    round: string;
    scored: number;
    total: number;
  }>();
  const [delay, setDelay] = useState(PROGRESS_POLL_MIN);
  const roundId = loop?.activeRound?.id;
  useEffect(() => {
    setDelay(PROGRESS_POLL_MIN);
    setLiveProgress(undefined);
  }, [roundId, loop?.status]);
  useBackgroundRefresh(
    async () => {
      const previousScored = (
        liveProgress && liveProgress.round === roundId
          ? liveProgress
          : state.ok
            ? state.progress
            : null
      )?.scored;
      let scored: number | undefined;
      try {
        if (roundId) {
          const round = await learningRequest<LearningRound>({
            ...scope,
            action: 'evidence',
            id: roundId,
          });
          scored = round.progress?.scored;
          if (round.progress) setLiveProgress({ round: roundId, ...round.progress });
          if (round.state !== loop?.activeRound?.state) await refresh();
        } else {
          const latest = await learningRequest<LearningLoop>({ ...scope, action: 'loop' });
          if (
            latest.activeRound ||
            latest.status !== loop?.status ||
            latest.waiting !== loop?.waiting ||
            latest.nextRound !== loop?.nextRound ||
            latest.evolveTasksNeeded !== loop?.evolveTasksNeeded
          )
            await refresh();
        }
      } finally {
        setDelay((n) => nextProgressPollDelay(n, previousScored, scored));
      }
    },
    {
      enabled: Boolean(roundId || loop?.status === 'running'),
      // An idle loop wakes when tasks change, perhaps in another tab, so it keeps a slow refresh.
      interval: !roundId && loop?.waiting === 'no-new-evidence' ? 60000 : delay,
      allowScroll: true,
      allowButtonFocus: true,
    },
  );
  const progress =
    liveProgress && liveProgress.round === roundId
      ? liveProgress
      : state.ok
        ? state.progress
        : null;
  const ws = scope.workspaceId;
  const { task, judge } = selectedModels(
    provider?.allowedModels ?? [],
    selectedTask || loop?.taskModel,
    selectedJudge || loop?.judgeModel,
  );
  // An absent field comes from a service that predates the flag; treat it as configured.
  const noOptimizer = loop?.optimizerConfigured === false;
  const evolve = loop?.admittedEvolve ?? 0,
    held = loop?.admittedHeldOut ?? 0;
  async function submit(command: CentralCommand) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await learningRequest<{ message?: string }>({ ...scope, ...command });
      await refresh();
      const message = learningCommandNotice(command, result.message);
      if (message) setNotice(message);
      // The unblocked row disappears with its trigger, so focus moves to the outcome instead of
      // falling back to the page.
      if (command.action === 'unblock') focusNotice.current = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save learning settings.');
    } finally {
      setBusy(false);
    }
  }
  const page = { ...scope, channel: loop?.channel ?? 'stable' };
  const tabHref = (id: LearningTab) =>
    bundleHref(page, 'learning', { tab: id === 'overview' ? undefined : id });
  function roundHref(round: string) {
    return bundleHref(page, 'learning', { round }) + '#round-detail';
  }
  const providerHref = workspaceHref(ws, 'model-provider');

  function overview(state: ReadyState) {
    const badge = loopBadge(loop);
    const canStart =
      !busy &&
      !noOptimizer &&
      !providerError &&
      provider?.verification?.status === 'verified' &&
      !splitDeficit(evolve) &&
      !splitDeficit(held);
    const controls = loop && state.canManage && (
      <>
        {loop.status === 'running' ? (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void submit({ action: 'pause' })}
          >
            Pause
          </Button>
        ) : (
          <Button disabled={!canStart} onClick={() => void submit({ action: 'start' })}>
            Start
          </Button>
        )}
        {loop.status !== 'stopped' && (
          <LearningConfirm
            label="Stop learning"
            disabled={busy}
            description="Cancel work in progress and stop scheduling rounds for this bundle."
            onConfirm={() => void submit({ action: 'stop' })}
          />
        )}
      </>
    );
    const alert = loop?.alert;
    const alertRound = alert && state.rounds.find((r) => r.id === alert.roundId);
    const description = !loop
      ? 'Learning tests changes to this bundle on your tasks and releases the ones that score better.'
      : state.canManage && loop.status !== 'running'
        ? `Starting learning lets the service release adopted changes to the ${loop.channel} channel automatically, without approval. You can roll back the current release.`
        : `Adopted changes are released to the ${loop.channel} channel automatically.`;
    const notes = loop && (
      <>
        {loop.status !== 'running' && noOptimizer && (
          <p role="alert">
            The service has no optimizer model. An operator must set ACCLIMATE_MODEL_ENDPOINT,
            ACCLIMATE_MODEL_TOKEN and ACCLIMATE_MODEL on the service. On the local stack, export
            them and run npm run local:up again.
          </p>
        )}
        {loop.status !== 'running' && provider?.verification?.status !== 'verified' && (
          <p>
            {providerError ||
              (provider?.verification?.status === 'failed'
                ? 'Provider verification failed.'
                : provider?.hasKey
                  ? 'Provider verification is pending.'
                  : 'Start requires a verified model provider.')}{' '}
            <ConsoleLink className="learning-inline-link" href={providerHref}>
              Check provider settings
            </ConsoleLink>
          </p>
        )}
        {(splitDeficit(evolve) > 0 || splitDeficit(held) > 0) && (
          <p>
            Start needs {splitDeficit(evolve)} more evolve and {splitDeficit(held)} more held-out
            tasks, so that each score rests on at least 100 runs.{' '}
            <ConsoleLink className="learning-inline-link" href={tabHref('tasks')}>
              Add tasks
            </ConsoleLink>
          </p>
        )}
      </>
    );
    const hasNotes =
      loop &&
      ((loop.status !== 'running' &&
        (noOptimizer || provider?.verification?.status !== 'verified')) ||
        splitDeficit(evolve) > 0 ||
        splitDeficit(held) > 0);
    return (
      <>
        <section aria-labelledby={statusHeading} className="workspace-panel">
          <header className="learning-status-head">
            <div className="learning-status-title">
              <h2 id={statusHeading}>Learning status</h2>
              <div className="learning-status-line">
                <div role="status" className="learning-state">
                  <StatusBadge tone={badge.tone} className="learning-badge">
                    {badge.label}
                  </StatusBadge>
                  <div className="learning-state-message">
                    {loop ? (
                      <LoopMessages
                        loop={loop}
                        latest={state.rounds[0]}
                        href={roundHref}
                        settingsHref={tabHref('settings')}
                      />
                    ) : (
                      <p>
                        Learning is not set up for this bundle.{' '}
                        {state.canManage ? (
                          <ConsoleLink className="learning-inline-link" href={tabHref('settings')}>
                            Set up learning
                          </ConsoleLink>
                        ) : (
                          'A workspace administrator can set up learning for this bundle.'
                        )}
                      </p>
                    )}
                  </div>
                </div>
                <p className="learning-status-note">{description}</p>
              </div>
            </div>
            {controls && <div className="panel-actions">{controls}</div>}
          </header>
          {alert && (
            <div role="alert" data-tone="danger" className="learning-alert">
              <div className="learning-alert-copy">
                <p className="learning-eyebrow">
                  {alert.kind === 'regression-check-incomplete'
                    ? 'Regression check incomplete'
                    : alert.reverted
                      ? 'Held-out regression · restored'
                      : 'Held-out regression'}
                  {alertRound && ` · Round ${alertRound.number}`}
                </p>
                {alert.kind === 'regression-check-incomplete' ? (
                  <p className="learning-alert-lead">
                    The regression check could not be completed for version{' '}
                    <VersionId id={alert.versionId} />.
                  </p>
                ) : (
                  <>
                    <p className="learning-alert-lead">
                      {alert.score < alert.previousScore
                        ? `Held-out score dropped from ${percent(alert.previousScore)} to ${percent(alert.score)}.`
                        : 'Fewer held-out runs pass than before the release.'}
                    </p>
                    <p className="learning-alert-body">
                      {alert.passRate !== undefined && alert.previousPassRate !== undefined
                        ? `Runs that meet every criterion went from ${percent(alert.previousPassRate)} to ${percent(alert.passRate)}, and `
                        : ''}
                      {alert.flippedTasks} tasks changed from pass to fail.{' '}
                      {alert.reverted
                        ? 'The service restored the previous version.'
                        : 'The drop was below the limit for an automatic restore. Inspect the round and roll back if needed.'}
                    </p>
                  </>
                )}
              </div>
              <div className="learning-alert-actions">
                <Button asChild variant="outline">
                  <ConsoleLink href={roundHref(alert.roundId)}>
                    Inspect round
                    <ArrowRight aria-hidden="true" />
                  </ConsoleLink>
                </Button>
                {state.canManage &&
                  !(alert.kind === undefined && alert.reverted) &&
                  state.rounds.some(
                    (r) =>
                      r.id === alert.roundId &&
                      r.adoptedVersionId !== null &&
                      r.adoptedVersionId === state.channelHead,
                  ) && (
                    <LearningConfirm
                      label="Roll back this release"
                      description={rollbackDescription}
                      disabled={busy}
                      onConfirm={() =>
                        void submit({
                          action: 'rollback',
                          body: { roundId: alert.roundId },
                        })
                      }
                    />
                  )}
              </div>
            </div>
          )}
          {loop && (
            <dl className="learning-facts">
              <Fact label="Channel">
                <code className="learning-channel">{loop.channel}</code>
              </Fact>
              <Fact label="Admitted tasks">
                <ConsoleLink className="learning-fact-link" href={tabHref('tasks')}>
                  <span>
                    {evolve} evolve · {held} held-out
                  </span>
                  <ArrowRight aria-hidden="true" />
                </ConsoleLink>
              </Fact>
              <Fact label="Models">
                <span className="learning-models">
                  <code>{loop.taskModel ?? '—'}</code>
                  <span className="learning-models-join"> · judged by </span>
                  <code>{loop.judgeModel ?? '—'}</code>
                </span>
              </Fact>
            </dl>
          )}
          {hasNotes && <div className="learning-notes">{notes}</div>}
          {loop && <ActiveRound state={state} loop={loop} progress={progress} href={roundHref} />}
        </section>
        {loop && (
          <>
            <Panel title="Scores by round" className="learning-scores" flush>
              <ScoreCurves rounds={state.rounds} />
            </Panel>
            <Panel title="Rounds" flush>
              <RoundList
                history={state.history}
                head={state.channelHead}
                rounds={state.rounds}
                href={roundHref}
                manage={state.canManage}
                rollback={
                  state.canManage && !busy
                    ? (roundId) => void submit({ action: 'rollback', body: { roundId } })
                    : undefined
                }
              />
              {state.history === null && (
                <p className="border-t p-4 text-sm">Rollback history could not be loaded.</p>
              )}
            </Panel>
            {state.detail &&
              (state.detail.ok ? (
                <LearningRoundDetail scope={page} detail={state.detail} />
              ) : (
                <Panel id="round-detail" title="Round detail">
                  <p role="alert">{state.detail.message}</p>
                </Panel>
              ))}
            {state.blocked === null ? (
              <Panel title="Blocked versions">
                <p className="text-sm">Blocked versions could not be loaded.</p>
              </Panel>
            ) : (
              state.blocked.length > 0 && (
                <Panel
                  title="Blocked versions"
                  description="Rounds do not adopt these versions again until you unblock them."
                  flush
                >
                  <ul className="divide-y text-sm">
                    {state.blocked.map((v) => (
                      <li
                        key={v.digest}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0 space-y-1 break-words">
                          <VersionId id={v.digest} label="Copy version digest" />
                          <p className="text-muted-foreground">
                            Removed by {v.removedBy} on <ReceiptTime value={v.createdAt} />
                            {v.roundId && (
                              <>
                                {' '}
                                from{' '}
                                <ConsoleLink className="underline" href={roundHref(v.roundId)}>
                                  round {v.roundNumber}
                                </ConsoleLink>
                              </>
                            )}
                            {v.note && ` · ${v.note}`}
                          </p>
                        </div>
                        {state.canManage && (
                          <LearningConfirm
                            label="Unblock version"
                            description="Future rounds may adopt this version again."
                            disabled={busy}
                            onConfirm={() => void submit({ action: 'unblock', id: v.digest })}
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                </Panel>
              )
            )}
          </>
        )}
      </>
    );
  }

  function settings(state: ReadyState) {
    const notes = [
      !state.channels.length && <span key="channel">Release a version on a channel first.</span>,
      !provider ? (
        <span key="provider">
          {providerError ? 'Model provider unavailable.' : 'Loading provider…'}
        </span>
      ) : provider.allowedModels.length < 2 ? (
        <ConsoleLink key="provider" className="underline" href={providerHref}>
          Configure two allowed models in workspace settings
        </ConsoleLink>
      ) : (
        task === judge && <span key="provider">Choose different task and judge models.</span>
      ),
    ].filter(Boolean);
    if (!state.canManage)
      return (
        <Panel title="Learning setup" description="How this bundle learns from its tasks.">
          {loop ? (
            <dl className="learning-fact-grid">
              <Fact label="Learning channel">{loop.channel}</Fact>
              <Fact label="Task model">{loop.taskModel ?? '—'}</Fact>
              <Fact label="Judge model">{loop.judgeModel ?? '—'}</Fact>
              <Fact label="Maximum rounds per day">{loop.maxRoundsPerDay}</Fact>
              <Fact label="Task domain">{loop.setting.domain}</Fact>
              <Fact label="Benchmark name">{loop.setting.benchmark}</Fact>
            </dl>
          ) : (
            <p className="text-sm">
              A workspace administrator can set up learning for this bundle.
            </p>
          )}
        </Panel>
      );
    return (
      <Panel
        title="Learning setup"
        description="Choose where adopted versions are released and which models run and grade each round."
        footer={
          <>
            {notes.length > 0 && <span className="panel-footer-note">{notes}</span>}
            <Button
              type="submit"
              form="learning-setup"
              disabled={
                busy ||
                !state.channels.length ||
                !provider?.allowedModels.includes(task) ||
                !provider.allowedModels.includes(judge) ||
                task === judge
              }
            >
              Save learning settings
            </Button>
          </>
        }
      >
        <form
          id="learning-setup"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            void submit({
              action: 'configure',
              body: {
                channel: String(data.get('channel')),
                setting: {
                  domain: String(data.get('domain')),
                  benchmark: String(data.get('benchmark')),
                },
                taskModel: task,
                judgeModel: judge,
                maxRoundsPerDay: Number(data.get('cap')),
              },
            });
          }}
        >
          <FieldGrid columns={2}>
            <Field
              label="Learning channel"
              htmlFor="learning-channel"
              hint="Adopted versions are released here automatically, without approval."
            >
              <NativeSelect
                id="learning-channel"
                className="w-full"
                name="channel"
                defaultValue={loop?.channel}
                aria-describedby="learning-channel-hint"
              >
                {state.channels.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </NativeSelect>
            </Field>
            {(
              [
                [
                  'Task model',
                  'task',
                  task,
                  setTask,
                  'The model the bundle runs on in every rollout.',
                ],
                [
                  'Judge model',
                  'judge',
                  judge,
                  setJudge,
                  'Grades each answer. Pick a model other than the task model; a model grading its own work is lenient.',
                ],
              ] as const
            ).map(([label, key, value, change, hint]) => (
              <Field key={key} label={label} htmlFor={`learning-${key}`} hint={hint}>
                <NativeSelect
                  id={`learning-${key}`}
                  className="w-full"
                  value={value}
                  required
                  aria-describedby={`learning-${key}-hint`}
                  onChange={(e) => change(e.target.value)}
                >
                  {provider?.allowedModels.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </NativeSelect>
              </Field>
            ))}
            <Field
              label="Task domain"
              htmlFor="learning-domain"
              hint="What the bundle’s work is about, such as customer support. It forms each round’s setting."
            >
              <Input
                id="learning-domain"
                required
                name="domain"
                aria-describedby="learning-domain-hint"
                defaultValue={loop?.setting.domain ?? state.bundleName}
              />
            </Field>
            <Field
              label="Benchmark name"
              htmlFor="learning-benchmark"
              hint="Names this task set. The optimizer trusts improvement memory from it most, so rename it when the tasks change in kind."
            >
              <Input
                id="learning-benchmark"
                required
                name="benchmark"
                aria-describedby="learning-benchmark-hint"
                defaultValue={loop?.setting.benchmark ?? 'Learning tasks'}
              />
            </Field>
            <Field
              label="Maximum rounds per day"
              htmlFor="learning-cap"
              hint="Limits rounds, and provider spend, in any 24 hours. A round runs every evolve task five times for up to six versions."
            >
              <Input
                id="learning-cap"
                type="number"
                min="1"
                required
                name="cap"
                aria-describedby="learning-cap-hint"
                defaultValue={loop?.maxRoundsPerDay ?? 4}
              />
            </Field>
          </FieldGrid>
          {!loop && (
            <p className="text-sm text-muted-foreground">
              After you save these settings, add or import evolve and held-out tasks on the Tasks
              tab.
            </p>
          )}
        </form>
      </Panel>
    );
  }

  function tasks(state: ReadyState) {
    if (!loop)
      return (
        <NotSetUp state={state} settingsHref={tabHref('settings')}>
          Save the learning settings before you add tasks.
        </NotSetUp>
      );
    return (
      <LearningTasks
        rounds={state.rounds.map((r) => r.id)}
        scope={scope}
        edit={state.canEditCases}
        refresh={refresh}
      />
    );
  }

  function memory(state: ReadyState) {
    if (!loop)
      return (
        <NotSetUp state={state} settingsHref={tabHref('settings')}>
          Improvement memory fills as learning rounds run.
        </NotSetUp>
      );
    const current = state.memory?.ok ? state.memory.memory : undefined;
    return (
      <Panel
        id="improvement-memory"
        title="Improvement memory"
        description="What the optimizer sees, never delivered to jobs."
        actions={
          current &&
          current.memoryRevision !== current.currentRevision && (
            <Button asChild variant="outline">
              <ConsoleLink href={tabHref('memory')}>Latest memory revision</ConsoleLink>
            </Button>
          )
        }
      >
        <form action="#improvement-memory" method="get" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="tab" value="memory" />
          <Field label="Memory revision" htmlFor="learning-memory-revision">
            <Input
              id="learning-memory-revision"
              name="memory"
              type="number"
              className="w-32"
              min={0}
              max={current?.currentRevision}
              required
            />
          </Field>
          <Button type="submit" variant="outline">
            View revision
          </Button>
        </form>
        {!state.memory ? (
          <ConsoleLink className="text-sm underline" href={tabHref('memory')}>
            View improvement memory
          </ConsoleLink>
        ) : state.memory.ok ? (
          <ImprovementMemory memory={state.memory.memory} />
        ) : (
          <p role="alert">{state.memory.message}</p>
        )}
      </Panel>
    );
  }

  const content = { overview, tasks, settings, memory }[tab];
  return (
    <div className="learning-page">
      <div className="learning-toolbar">
        {state.ok && (
          <SubTabs
            label="Learning sections"
            current={tab}
            href={tabHref}
            tabs={learningTabs.map((id) => ({
              id,
              label: tabLabels[id],
              count: id === 'tasks' && loop ? evolve + held : undefined,
            }))}
          />
        )}
        <Button
          variant="ghost"
          className="learning-refresh"
          disabled={busy}
          onClick={() =>
            void refresh().catch(() => setError('Could not refresh the learning loop.'))
          }
        >
          <RotateCw aria-hidden="true" />
          Refresh learning
        </Button>
      </div>
      {error && (
        <p role="alert" data-tone="danger" className="learning-error">
          {error}
        </p>
      )}
      {notice && (
        <p ref={noticeRef} role="status" tabIndex={-1} className="text-sm">
          {notice}
        </p>
      )}
      {!state.ok ? (
        <p role="alert" className="workspace-panel p-4">
          {state.message}
        </p>
      ) : (
        content(state)
      )}
    </div>
  );
}

function NotSetUp({
  state,
  settingsHref,
  children,
}: {
  state: ReadyState;
  settingsHref: string;
  children: ReactNode;
}) {
  return (
    <Panel title="Learning is not set up">
      <p className="text-sm">
        {children}{' '}
        {state.canManage ? (
          <ConsoleLink className="underline" href={settingsHref}>
            Open learning settings
          </ConsoleLink>
        ) : (
          'A workspace administrator can set up learning for this bundle.'
        )}
      </p>
    </Panel>
  );
}

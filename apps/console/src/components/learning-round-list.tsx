import { useState } from 'react';
import type { LearningRoundSummary } from '@anveld/acclimate-sdk';
import { describeLearning } from '../lib/central-learning';
import type { LearningState } from '../server/learning-core';
import { LearningConfirm } from './confirm-dialog';
import { ConsoleLink } from './console-link';
import { FailureCause, RoundOutcome, VersionId, scoreText } from './learning-details';
import { ReceiptTime } from './receipt-time';
import { Button } from './ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { percent } from '../lib/format';

type ReadyState = Extract<LearningState, { ok: true }>;

export const rollbackDescription =
  'Release this round’s previous version and block the removed version from future adoption.';

export function RoundList({
  rounds,
  href,
  rollback,
  manage,
  history,
  head,
}: {
  rounds: LearningRoundSummary[];
  href: (id: string) => string;
  history: ReadyState['history'];
  head: string | null;
  manage: boolean;
  rollback?: (id: string) => void;
}) {
  const [before, setBefore] = useState<number>();
  const page = rounds.filter(({ number }) => before === undefined || number < before).slice(0, 20);
  const last = page.at(-1)?.number;
  if (!rounds.length) return <p className="learning-empty">No rounds yet.</p>;
  const older = last !== undefined && rounds.some(({ number }) => number < last);
  return (
    <>
      <Table className="learning-ledger">
        <TableHeader>
          <TableRow>
            {['Round', 'Trigger', 'Outcome', 'Evolve score', 'Held-out', 'Version', 'Ended'].map(
              (label) => (
                <TableHead key={label}>{label}</TableHead>
              ),
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {page.map((round) => {
            const restores = history?.filter((entry) => entry.roundId === round.id) ?? [];
            return (
              <TableRow key={round.id} data-round-state={round.state}>
                <TableHead scope="row">
                  <ConsoleLink className="learning-round-number" href={href(round.id)}>
                    {round.number}
                  </ConsoleLink>
                </TableHead>
                <TableCell className="learning-col-trigger">
                  {round.trigger ? describeLearning(round.trigger) : '—'}
                </TableCell>
                <TableCell className="learning-col-outcome">
                  <RoundOutcome round={round} />
                  {round.reason && (
                    <p className="learning-cell-note">{describeLearning(round.reason)}</p>
                  )}
                  {round.state === 'failed' && round.failureCause && (
                    <p className="learning-cell-note">
                      <FailureCause cause={round.failureCause} />
                    </p>
                  )}
                </TableCell>
                <TableCell className="data-value learning-col-score">
                  {round.decision === 'adopted' && round.evolveScore !== null ? (
                    <>
                      <span className="learning-score-from">{scoreText(round.incumbentScore)}</span>{' '}
                      <span aria-hidden="true" className="learning-score-arrow">
                        →
                      </span>
                      <span className="sr-only">to</span>{' '}
                      <span className="learning-score-to">{percent(round.evolveScore)}</span>
                    </>
                  ) : (
                    scoreText(round.incumbentScore)
                  )}
                </TableCell>
                <TableCell className="data-value learning-col-heldout">
                  {round.heldOutError
                    ? round.adoptedVersionId
                      ? 'This version was released, but the regression check could not run.'
                      : describeLearning(round.heldOutError)
                    : scoreText(round.heldOutScore)}
                </TableCell>
                <TableCell className="learning-col-version">
                  {round.adoptedVersionId ? (
                    <div className="learning-version">
                      <div className="learning-version-row">
                        {round.adoptedSample !== null && (
                          <span className="learning-sample">Sample {round.adoptedSample}</span>
                        )}
                        <VersionId id={round.adoptedVersionId} />
                        {round.adoptedVersionId === head && rollback && (
                          <span className="learning-rollback">
                            <LearningConfirm
                              label="Roll back"
                              description={rollbackDescription}
                              onConfirm={() => rollback(round.id)}
                            />
                          </span>
                        )}
                      </div>
                      {restores.map((entry) => (
                        <p key={entry.time} className="learning-cell-note">
                          Previous version restored by {entry.actor} on{' '}
                          <ReceiptTime value={entry.time} />.
                        </p>
                      ))}
                      {round.adoptedVersionId !== head && manage && !restores.length && (
                        <p className="learning-cell-note">
                          Only the latest release can be rolled back.
                        </p>
                      )}
                    </div>
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell className="learning-col-ended">
                  {round.endedAt ? <ReceiptTime value={round.endedAt} relative /> : '—'}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {(before !== undefined || older) && (
        <div className="flex justify-end gap-2 border-t px-4 py-3">
          {before !== undefined && (
            <Button variant="outline" onClick={() => setBefore(undefined)}>
              Latest rounds
            </Button>
          )}
          {older && (
            <Button variant="outline" onClick={() => setBefore(last)}>
              Older rounds
            </Button>
          )}
        </div>
      )}
    </>
  );
}

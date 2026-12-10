import type { LearningRoundSummary } from '@anveld/acclimate-sdk';
import { scoreText } from './learning-details';
import { percent } from '../lib/format';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';

const chart = { width: 840, height: 196, left: 72, right: 812, top: 14, bottom: 160 } as const;

/** Whole points between two scores, signed, for the readout under each figure. */
function pointsText(from: number, to: number) {
  const points = Math.round((to - from) * 100);
  return points === 0 ? 'level' : `${points > 0 ? '+' : '−'}${Math.abs(points)} pts`;
}

/** Round numbers to label on the x axis: every round when there are few, otherwise about six. */
function roundTicks(first: number, last: number) {
  if (last - first <= 12) return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const step = Math.ceil((last - first) / 6);
  const ticks: number[] = [];
  for (let n = first; n < last; n += step) ticks.push(n);
  if (last - ticks[ticks.length - 1] < step / 2) ticks.pop();
  return [...ticks, last];
}

export function ScoreCurves({ rounds }: { rounds: LearningRoundSummary[] }) {
  const completed = rounds
    .filter(({ state }) => state === 'completed')
    .sort((a, b) => a.number - b.number);
  if (!completed.some((round) => round.evolveScore !== null || round.heldOutScore !== null))
    return <p className="score-empty">Scores appear as rounds complete.</p>;
  const first = completed[0].number;
  const last = completed[completed.length - 1].number;
  const span = chart.right - chart.left;
  const x = (number: number) =>
    first === last
      ? chart.left + span / 2
      : chart.left + ((number - first) / (last - first)) * span;
  const y = (value: number) => chart.bottom - value * (chart.bottom - chart.top);
  const series = [
    { field: 'evolveScore', key: 'evolve', name: 'Evolve score', color: 'var(--chart-1)' },
    {
      field: 'heldOutScore',
      key: 'held-out',
      name: 'Held-out score (monitoring only)',
      color: 'var(--chart-2)',
    },
  ] as const;
  const changes = completed.filter(
    (round, index) => index > 0 && completed[index - 1].taskRevision !== round.taskRevision,
  );
  return (
    <div className="score-instrument">
      <ul aria-label="Score series" className="score-readout">
        {series.map(({ field, key, name }) => {
          const measured = completed.filter((round) => round[field] !== null);
          const latest = measured.at(-1);
          const start = measured[0];
          const value = latest?.[field] ?? null;
          return (
            <li key={key} className="score-figure" data-series={key}>
              <span className="score-name">
                <span aria-hidden="true" className="score-swatch" />
                {name}
              </span>
              <span className="score-num">
                {value === null ? (
                  '—'
                ) : (
                  <>
                    {Math.round(value * 100)}
                    <small>%</small>
                  </>
                )}
              </span>
              <span className="score-caption">
                {latest ? (
                  <>
                    Round {latest.number}
                    {start && start !== latest && start[field] !== null && value !== null && (
                      <>
                        {' · '}
                        <b>{pointsText(start[field], value)}</b> vs round {start.number}
                      </>
                    )}
                  </>
                ) : (
                  'Not measured yet'
                )}
              </span>
            </li>
          );
        })}
        {changes.length > 0 && (
          <li className="score-marker">
            <span aria-hidden="true" className="score-swatch" />
            Task set changed
          </li>
        )}
      </ul>
      {/* Below ~38rem the chart scrolls instead of shrinking its labels past legibility. */}
      <div className="score-plot" role="region" aria-label="Score chart" tabIndex={0}>
        <svg
          viewBox={`0 0 ${chart.width} ${chart.height}`}
          role="img"
          aria-label="Measured scores by completed round"
          className="score-chart"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((value) => (
            <g key={value} className="score-grid" data-base={value === 0 || undefined}>
              <line x1={chart.left - 24} x2={chart.right + 16} y1={y(value)} y2={y(value)} />
              <text x={chart.left - 32} y={y(value) + 4} textAnchor="end">
                {percent(value)}
              </text>
            </g>
          ))}
          <g className="score-axis">
            <text x={chart.left - 32} y={chart.height - 10} textAnchor="end">
              Round
            </text>
            {roundTicks(first, last).map((number) => (
              <g key={number}>
                <line x1={x(number)} x2={x(number)} y1={chart.bottom} y2={chart.bottom + 5} />
                <text x={x(number)} y={chart.height - 10} textAnchor="middle">
                  {number}
                </text>
              </g>
            ))}
          </g>
          {changes.map((round) => (
            <g key={round.id} className="score-change">
              <line x1={x(round.number)} x2={x(round.number)} y1={chart.top - 8} y2={chart.bottom}>
                <title>Task set changed</title>
              </line>
              {changes.length <= 2 && (
                <text x={x(round.number) + 6} y={chart.top - 2}>
                  Task set changed
                </text>
              )}
            </g>
          ))}
          {series.map(({ field, key, name, color }) => {
            const measured = completed.filter((round) => round[field] !== null);
            const latest = measured.at(-1);
            return (
              <g key={field} className="score-series" data-series={key} fill={color} stroke={color}>
                {completed.map((round, index) => {
                  const value = round[field];
                  if (value === null) return null;
                  const previous = completed[index - 1];
                  const previousValue = previous?.[field];
                  const changed = previous && previous.taskRevision !== round.taskRevision;
                  return (
                    !changed &&
                    previousValue != null &&
                    previous.number + 1 === round.number && (
                      <line
                        key={round.id}
                        x1={x(previous.number)}
                        x2={x(round.number)}
                        y1={y(previousValue)}
                        y2={y(value)}
                      />
                    )
                  );
                })}
                {completed.map((round) => {
                  const value = round[field];
                  if (value === null) return null;
                  const end = round === latest;
                  return (
                    <g key={round.id}>
                      {end && (
                        <circle className="score-halo" cx={x(round.number)} cy={y(value)} r="11" />
                      )}
                      <circle
                        className="score-node"
                        data-end={end || undefined}
                        cx={x(round.number)}
                        cy={y(value)}
                        r={end ? 5.5 : 4.5}
                      >
                        <title>{`Round ${round.number} · ${name} · ${percent(value)}`}</title>
                      </circle>
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="score-foot">
        <p>
          Small held-out sets make scores noisy: with 20 tasks, one task that changes from pass to
          fail moves the score by five points, so compare rounds that use the same task set.
        </p>
        <details className="score-data">
          <summary>Score data</summary>
          <div className="score-data-table">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Round</TableHead>
                  {series.map(({ name }) => (
                    <TableHead key={name}>{name}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {completed.map((round) => (
                  <TableRow key={round.id}>
                    <TableHead scope="row">{round.number}</TableHead>
                    <TableCell className="data-value">{scoreText(round.evolveScore)}</TableCell>
                    <TableCell className="data-value">{scoreText(round.heldOutScore)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </details>
      </div>
    </div>
  );
}

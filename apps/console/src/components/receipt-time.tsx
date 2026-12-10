import { useSyncExternalStore } from 'react';

const relativeTime = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

let currentNow: number | undefined;
let minuteTimer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  currentNow ??= Date.now();
  if (!minuteTimer) {
    minuteTimer = setInterval(() => {
      currentNow = Date.now();
      for (const notify of listeners) notify();
    }, 60_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && minuteTimer) {
      clearInterval(minuteTimer);
      minuteTimer = undefined;
      currentNow = undefined;
    }
  };
}

function getSnapshot() {
  return (currentNow ??= Date.now());
}

function getServerSnapshot() {
  return undefined;
}

function RelativeReceiptTime({ timestamp }: { timestamp: number }) {
  const now = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  if (now === undefined) return receiptTime.format(timestamp) + ' UTC';
  const minutes = Math.round((timestamp - now) / 60000);
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, 'minute');
  if (Math.abs(minutes) < 1440) return relativeTime.format(Math.round(minutes / 60), 'hour');
  return relativeTime.format(Math.round(minutes / 1440), 'day');
}

const receiptTime = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
});

export function ReceiptTime({ value, relative = false }: { value: string; relative?: boolean }) {
  const timestamp = Date.parse(value);
  const valid = Number.isFinite(timestamp);
  const fractionalSeconds = value.match(/:\d{2}(\.\d+)/)?.[1];
  const utc =
    valid && !value.endsWith('Z')
      ? new Date(timestamp).toISOString().replace(/\.\d+Z$/, (fractionalSeconds ?? '.000') + 'Z')
      : value;
  return (
    <time dateTime={utc} title={utc}>
      {valid ? (
        relative ? (
          <RelativeReceiptTime timestamp={timestamp} />
        ) : (
          receiptTime.format(timestamp) + ' UTC'
        )
      ) : (
        value
      )}
    </time>
  );
}

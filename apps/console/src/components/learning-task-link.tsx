import { useRouter } from '@tanstack/react-router';
import type { MouseEvent } from 'react';
import { shortTaskId, taskElementId } from '../lib/task-review';

/**
 * A short task ID that opens the task's card on the Learning page's Tasks tab. The link is
 * relative, so it works from any tab of the page.
 */
export function TaskLink({ id }: { id: string }) {
  const router = useRouter({ warn: false });
  const short = shortTaskId(id);
  const hash = taskElementId(id);
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (
      !router ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    void router.navigate({ to: '.', search: { tab: 'tasks' }, hash });
  }
  return (
    <a className="underline" href={'?tab=tasks#' + hash} title={id} onClick={handleClick}>
      <code aria-hidden={short !== id || undefined}>{short}</code>
      {short !== id && <span className="sr-only">{id}</span>}
    </a>
  );
}

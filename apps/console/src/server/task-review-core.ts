import { consoleClient } from './console-client';
import type { Environment } from './selection';
import type { ImportSummary, TaskReviewRequest } from '../lib/task-review';
import { actionFailure, actionLabel, UserMessage } from './action-failure';

export async function taskReviewRequest(
  env: Environment,
  data: TaskReviewRequest,
  fetcher = fetch,
) {
  const api = consoleClient(env, fetcher);
  const { workspaceId: ws, bundleId: bundle } = data;
  if (data.action !== 'imports' && env.CONSOLE_ALLOW_EDITS !== 'true')
    throw new UserMessage('Console edits are disabled.');
  switch (data.action) {
    case 'confirm':
      return api.confirmLearningTasks(ws, bundle, data.taskIds);
    case 'recheck':
      return api.recheckLearningTask(ws, bundle, data.id);
    case 'recheckAll':
      return api.recheckLearningTasks(ws, bundle, data.taskIds);
    case 'imports': {
      const page: { items: ImportSummary[] } | ImportSummary[] = await api.listLearningImports(
        ws,
        bundle,
      );
      return Array.isArray(page) ? page : page.items;
    }
    default:
      throw Error('Unknown task review action.');
  }
}

/** The action result the browser receives. Never return raw errors: they name the service address. */
export async function taskReviewResult(env: Environment, data: TaskReviewRequest, fetcher = fetch) {
  try {
    return { ok: true as const, value: await taskReviewRequest(env, data, fetcher) };
  } catch (error) {
    return actionFailure(
      error,
      `task-review.${actionLabel(data?.action)}`,
      'Could not complete the task request. Refresh to check the current state before trying again.',
    );
  }
}

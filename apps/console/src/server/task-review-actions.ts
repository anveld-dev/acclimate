import { createServerFn } from '@tanstack/react-start';
import { setResponseHeader } from '@tanstack/react-start/server';
import type { TaskReviewRequest } from '../lib/task-review';
export const taskReviewAction = createServerFn({ method: 'POST' })
  .validator((data: TaskReviewRequest) => data)
  .handler(async ({ data }) => {
    setResponseHeader('Cache-Control', 'private, no-store');
    const { taskReviewResult } = await import('./task-review-core');
    const { requestEnvironment } = await import('./selection');
    return taskReviewResult(await requestEnvironment(), data);
  });
export async function taskReviewRequest<T>(data: TaskReviewRequest): Promise<T> {
  const result = await taskReviewAction({ data });
  if (!result.ok) throw Error(result.message);
  return result.value as T;
}

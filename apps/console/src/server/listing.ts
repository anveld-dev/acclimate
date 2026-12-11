/** Collect an internal listing without allowing cursor cycles or unbounded reads. */
export async function allPages<T>(
  read: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null | undefined }>,
  maxPages = 1000,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let pageNumber = 0; ; pageNumber++) {
    if (pageNumber >= maxPages) throw new Error('Listing exceeds safe page limit');
    const page = await read(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    if (!cursor) return items;
    if (seen.has(cursor)) throw new Error('Repeated listing cursor');
    seen.add(cursor);
  }
}

/** How many channel listings one page read keeps in flight against the service. */
export const CHANNEL_READ_CONCURRENCY = 8;

/**
 * Maps `items` with at most `limit` calls in flight, keeping results in input order. After the
 * first rejection no further call starts and the returned promise rejects with that error.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency limit');
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await map(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

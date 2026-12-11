/// <reference lib="esnext.disposable" preserve="true" />
import { AcclimateClient, type ClientOptions } from './client.js';
import {
  isOutage,
  recallBundleName,
  rememberBundleName,
  type OfflinePolicy,
} from './cache.js';
import { BIND_RECEIPTS, NOTIFY_PREPARED, notifyDeliveryPrepared } from './delivery-source.js';
import {
  defaultCacheDir,
  prepareFiles,
  type Delivery,
  type PrepareOptions,
} from './prepare.js';
import { AcclimateUsageError, DeliveryError } from './errors.js';
import {
  releasePayload,
  rollbackChannel,
  type ReleaseOptions,
  type ReleaseResult,
  type RollbackOptions,
} from './release.js';
import type { DeliveryReporter } from './reporting.js';
import type { Bundle, BundlePayload, VerifiedVersion } from './types.js';

/** Scan paginated workspace bundles for exact name matches. */
export async function findBundlesByName(
  client: Pick<AcclimateClient, 'listBundles'>,
  workspaceId: string,
  name: string,
  options: { maxMatches?: number } = {},
): Promise<Bundle[]> {
  const matches: Bundle[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listBundles(workspaceId, { cursor, limit: 100 });
    for (const bundle of page.items) {
      if (bundle.name !== name) continue;
      matches.push(bundle);
      if (options.maxMatches !== undefined && matches.length >= options.maxMatches) {
        return matches;
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return matches;
}

export async function findBundle(
  client: Pick<AcclimateClient, 'listBundles'>,
  workspaceId: string,
  name: string,
) {
  const matches = await findBundlesByName(client, workspaceId, name, { maxMatches: 2 });
  if (matches.length > 1)
    throw new AcclimateUsageError(
      'Multiple bundles share that name. Use a unique bundle name',
      'bundle',
    );
  if (!matches.length)
    throw new AcclimateUsageError('No bundle with that name exists in the workspace', 'bundle');
  return matches[0]!;
}

export interface AcclimateOptions extends Partial<ClientOptions> {
  workspaceId?: string;
  cacheDir?: string;
}

export type JobOptions = (
  | { channel: string; versionId?: never }
  | { channel?: never; versionId: string }
) & {
  /** Optional delivery receipt reporter bound explicitly to this job handle. */
  reporter?: DeliveryReporter;
  /**
   * Pass with the same `versionId`. When the service is unreachable, the job then runs the cached
   * version, and finds the bundle by the ID an earlier job recorded in the same cache directory.
   */
  offline?: OfflinePolicy;
  maxCacheBytes?: number;
};

export interface AcclimateJob extends Delivery {
  version: VerifiedVersion;
  prepare<T>(nativePrepare: (version: VerifiedVersion) => T): T;
  prepare(destination: string, options?: PrepareOptions): ReturnType<typeof prepareFiles>;
}

export function createAcclimate(options: AcclimateOptions = {}) {
  const {
    baseUrl = process.env.ACCLIMATE_URL,
    token = process.env.ACCLIMATE_TOKEN,
    workspaceId = process.env.ACCLIMATE_WORKSPACE,
    scope = options.connectionId ? options.connectionId.toLowerCase() : workspaceId,
    cacheDir,
    ...clientOptions
  } = options;
  if (!baseUrl || !token || !workspaceId || !scope)
    throw new AcclimateUsageError(
      'Set ACCLIMATE_URL, ACCLIMATE_WORKSPACE and ACCLIMATE_TOKEN',
      'configuration',
    );
  const client = new AcclimateClient({ ...clientOptions, baseUrl, token, scope });
  return {
    /**
     * Upload `payload` as a new version of the named bundle and release it on the channel.
     * A payload identical to the channel's current version changes nothing and returns it.
     * A channel that moved during the call is refused with `ApiError` code `revision_conflict`.
     */
    async release(
      bundle: string,
      payload: BundlePayload,
      options: ReleaseOptions,
    ): Promise<ReleaseResult> {
      const { id } = await findBundle(client, workspaceId, bundle);
      return releasePayload(client, workspaceId, id, payload, options);
    },
    /** Release the version the channel served before its latest release. */
    async rollback(bundle: string, options: RollbackOptions): Promise<ReleaseResult> {
      const { id } = await findBundle(client, workspaceId, bundle);
      return rollbackChannel(client, workspaceId, id, options);
    },
    async job(bundle: string, options: JobOptions): Promise<AcclimateJob> {
      const { channel, versionId, reporter, offline, maxCacheBytes } = options;
      const jobCacheDir = cacheDir ?? (await defaultCacheDir());
      let bundleId: string;
      try {
        ({ id: bundleId } = await findBundle(client, workspaceId, bundle));
      } catch (error) {
        // The same rule as the version's own fallback: an outage, and the pinned version only.
        const pinned =
          !!offline && versionId !== undefined && offline.pinnedVersionId === versionId;
        if (!pinned || !isOutage(error)) throw error;
        const cached = await recallBundleName(client, jobCacheDir, workspaceId, bundle);
        if (!cached)
          throw new DeliveryError('cache_miss', 'Bundle name is not cached', { cause: error });
        bundleId = cached;
      }
      const delivery = await client.prepare({
        workspaceId,
        bundleId,
        ...(channel !== undefined ? { channel } : { versionId: versionId! }),
        cacheDir: jobCacheDir,
        reporter,
        offline,
        maxCacheBytes,
        materialize: false,
      });
      // Recorded only once the version is in the cache. An offline job writes back the ID it just
      // read, which restores the record if this job's own eviction removed it.
      await rememberBundleName(client, jobCacheDir, workspaceId, bundle, bundleId);
      const verified = structuredClone(delivery.version);
      function prepare<T>(nativePrepare: (version: VerifiedVersion) => T): T;
      function prepare(destination: string, options?: PrepareOptions): ReturnType<typeof prepareFiles>;
      function prepare<T>(
        destination: string | ((version: VerifiedVersion) => T),
        prepareOptions?: PrepareOptions,
      ) {
        const snapshot = structuredClone(verified);
        Object.defineProperty(snapshot, BIND_RECEIPTS, {
          value: () => delivery.reportStarted(),
          enumerable: false,
          configurable: false,
        });
        if (typeof destination === 'function') {
          const result = destination(snapshot);
          if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result && typeof (result as PromiseLike<unknown>).then === 'function') {
            return Promise.resolve(result).then((resolved) => {
              notifyDeliveryPrepared(delivery);
              return resolved;
            }) as T;
          }
          notifyDeliveryPrepared(delivery);
          return result;
        }
        return prepareFiles(snapshot, destination, prepareOptions).then((prepared) => {
          notifyDeliveryPrepared(delivery);
          return prepared;
        });
      }
      const job: AcclimateJob = {
        version: delivery.version,
        instructions: delivery.instructions,
        systemPrompt: delivery.systemPrompt,
        reportStarted: delivery.reportStarted,
        cleanup: delivery.cleanup,
        [Symbol.asyncDispose]: delivery[Symbol.asyncDispose],
        prepare,
      };
      Object.defineProperty(job, NOTIFY_PREPARED, {
        value: () => notifyDeliveryPrepared(delivery),
        enumerable: false,
        configurable: false,
      });
      return job;
    },
  };
}

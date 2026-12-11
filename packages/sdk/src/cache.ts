import { AcclimateUsageError, ApiError, TransportError } from './errors.js';
import type { DeliveryObservation, DeliveryObserver } from './reporting.js';
import { createHash } from 'node:crypto';
import {
  lstat,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { AcclimateClient } from './client.js';
import { ensurePrivateDirectory } from './private-fs.js';
import type {
  BundlePayload,
  ChannelResolution,
  VerifiedVersion,
  VersionMetadata,
} from './types.js';
import { DeliveryError } from './validation.js';
import { verifyPayloadBytes } from './verification.js';
export type Selection =
  | { workspaceId: string; bundleId: string; channel: string }
  | { workspaceId: string; bundleId: string; versionId: string };
export type OfflinePolicy = false | { pinnedVersionId: string };
export interface CachePolicy {
  cacheDir: string;
  offline?: OfflinePolicy;
  maxCacheBytes?: number;
  /**
   * Optional app reporting. A reporter whose scope does not match the delivery is
   * refused with `AcclimateUsageError`; other observer errors never affect delivery.
   */
  reporter?: DeliveryObserver;
}
const MAX_PAYLOAD = 1024 * 1024;

function validateVersion(v: VersionMetadata, bundleId: string): void {
  if (
    !v ||
    typeof v.id !== 'string' ||
    !v.id ||
    v.bundleId !== bundleId ||
    typeof v.digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(v.digest) ||
    typeof v.createdAt !== 'string' ||
    !(v.parentVersionId === null || typeof v.parentVersionId === 'string')
  )
    throw new DeliveryError(
      'invalid_response',
      'Version metadata is malformed or belongs to another bundle',
    );
}

function keyFor(client: AcclimateClient, parts: string[]): string {
  if (client.connectionId) {
    return createHash('sha256')
      .update(JSON.stringify([client.baseUrl, client.scope, client.connectionId, ...parts]))
      .digest('hex');
  }
  return createHash('sha256')
    .update([client.baseUrl, client.scope, ...parts].join('\0'))
    .digest('hex');
}
async function loadEntry(dir: string): Promise<any | null> {
  try {
    const s = await lstat(dir);
    if (s.isSymbolicLink() || !s.isDirectory())
      throw new DeliveryError('unsafe_cache', 'Cache entry contains a symlink or non-directory');
    const file = join(dir, 'entry.json'),
      fs = await lstat(file);
    if (fs.isSymbolicLink() || !fs.isFile())
      throw new DeliveryError('unsafe_cache', 'Cache entry file contains a symlink or non-file');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) {
        await rm(dir, { recursive: true, force: true });
        return null;
      }
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      await rm(dir, { recursive: true, force: true });
      return null;
    }
    return parsed;
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

// The client wraps network failures in TransportError. Custom fetchers can still surface
// the native errors: the fetch deadline rejects with TimeoutError, while an explicit caller abort
// rejects with AbortError. Only transport failures and 502, 503 or 504 permit offline use: a reverse
// proxy in front of a stopped service answers 502 or 504.
function isTransportFailure(error: unknown): boolean {
  return error instanceof ApiError
    ? error.status === 502 || error.status === 503 || error.status === 504
    : error instanceof TransportError ||
        error instanceof TypeError ||
        (error instanceof DOMException &&
          (error.name === 'AbortError' || error.name === 'TimeoutError'));
}

/**
 * An outage as a bundle-name lookup sees it: no answer arrived, or a proxy answered for a stopped
 * service. A `TypeError` here is a malformed listing, which is an answer, so it does not count.
 */
export function isOutage(error: unknown): boolean {
  return !(error instanceof TypeError) && isTransportFailure(error);
}

export async function resolveAndCache(
  client: AcclimateClient,
  selection: Selection,
  policy: CachePolicy,
): Promise<VerifiedVersion> {
  const now = Date.now();
  const offline = policy.offline ?? false;
  let resolution: ChannelResolution | undefined;
  if (
    offline !== false &&
    ('channel' in selection ||
      typeof offline.pinnedVersionId !== 'string' ||
      !offline.pinnedVersionId)
  )
    throw new AcclimateUsageError(
      'Offline reads require an exact version. New jobs resolve the channel online.',
      'offline',
    );
  if (
    policy.maxCacheBytes !== undefined &&
    (!Number.isFinite(policy.maxCacheBytes) ||
      policy.maxCacheBytes < 1 ||
      policy.maxCacheBytes > 1024 * 1024 * 1024)
  )
    throw new AcclimateUsageError(
      'maxCacheBytes must be between 1 and 1073741824',
      'maxCacheBytes',
    );
  if (typeof policy.cacheDir !== 'string' || !policy.cacheDir)
    throw new AcclimateUsageError('cacheDir is required', 'cacheDir');
  // A reporter for another scope would drop every receipt silently: a caller bug, so it throws.
  policy.reporter?.checkDeliveryScope?.({
    workspaceId: selection.workspaceId,
    bundleId: selection.bundleId,
    ...(client.connectionId ? { connectionId: client.connectionId } : {}),
  });
  // The canonical path: every entry below is read and written without crossing a symlink.
  const cacheRoot = await ensurePrivateDirectory(policy.cacheDir, 'unsafe_cache');
  let mapDir: string | undefined;
  if ('channel' in selection) {
    mapDir = join(
      cacheRoot,
      keyFor(client, [
        selection.workspaceId,
        selection.bundleId,
        'channel',
        selection.channel,
      ]),
    );
    const old = await loadEntry(mapDir);
    const response = await client.resolveChannel(
      selection.workspaceId,
      selection.bundleId,
      selection.channel,
      { etag: old?.etag },
    );
    if (response.notModified) {
      if (!old?.resolution)
        throw new DeliveryError(
          'cache_miss',
          'Service returned 304 without a cached channel mapping',
        );
      if (old.resolution.channel !== selection.channel)
        throw new DeliveryError(
          'invalid_response',
          'Cached channel resolution does not match request',
        );
      validateVersion(old.resolution.version, selection.bundleId);
      resolution = old.resolution;
      await saveEntry(mapDir, { resolution, resolvedAt: now, etag: response.etag ?? old.etag });
    } else {
      resolution = response.resolution ?? undefined;
      if (
        !resolution ||
        resolution.channel !== selection.channel ||
        typeof resolution.revision !== 'string' ||
        !/^\d+$/.test(resolution.revision)
      )
        throw new DeliveryError('invalid_response', 'Channel resolution response was malformed');
      validateVersion(resolution.version, selection.bundleId);
      await saveEntry(mapDir, { resolution, resolvedAt: now, etag: response.etag });
    }
  }
  let version: VersionMetadata,
    pinnedOffline = false,
    pinnedAt = now;
  if (resolution) version = resolution.version;
  else {
    if (!('versionId' in selection))
      throw new DeliveryError(
        'invalid_response',
        'Channel resolution did not provide version metadata',
      );
    try {
      version = await client.getVersion(
        selection.workspaceId,
        selection.bundleId,
        selection.versionId,
      );
    } catch (error) {
      const permitted =
        typeof offline === 'object' &&
        'pinnedVersionId' in offline &&
        offline.pinnedVersionId === selection.versionId;
      if (!permitted || !isTransportFailure(error)) throw error;
      const index = await loadEntry(
        join(
          cacheRoot,
          keyFor(client, [
            selection.workspaceId,
            selection.bundleId,
            'version',
            selection.versionId,
          ]),
        ),
      );
      if (!index?.version || !Number.isFinite(index.cachedAt))
        throw new DeliveryError('cache_miss', 'Pinned version is not cached');
      version = index.version;
      pinnedAt = index.cachedAt;
      pinnedOffline = true;
    }
  }
  validateVersion(version, selection.bundleId);
  if ('versionId' in selection && version.id !== selection.versionId)
    throw new DeliveryError(
      'invalid_response',
      'Version metadata ID does not match requested version',
    );
  const entryDir = join(
    cacheRoot,
    keyFor(client, [selection.workspaceId, selection.bundleId, version.id, version.digest]),
  );
  let downloaded = false;
  let payload: BundlePayload | undefined;
  const cached = await loadEntry(entryDir);
  if (cached?.digest === version.digest && typeof cached.payloadBytes === 'string') {
    const bytes = Buffer.from(cached.payloadBytes, 'base64');
    try {
      payload = verifyPayloadBytes(bytes, version.digest);
    } catch {
      await rm(entryDir, { recursive: true, force: true });
    }
  }
  if (!payload) {
    const bytes = await client.getPayload(selection.workspaceId, selection.bundleId, version.id);
    if (bytes.byteLength > MAX_PAYLOAD)
      throw new DeliveryError('invalid_payload', 'Downloaded payload exceeds size limit');
    try {
      payload = verifyPayloadBytes(bytes, version.digest);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError)
        throw new DeliveryError('invalid_payload', 'Downloaded payload is not valid UTF-8 JSON');
      throw error;
    }
    downloaded = true;
    await saveEntry(entryDir, {
      digest: version.digest,
      payloadBytes: Buffer.from(bytes).toString('base64'),
      cachedAt: now,
    });
  }
  const indexDir = join(
    cacheRoot,
    keyFor(client, [selection.workspaceId, selection.bundleId, 'version', version.id]),
  );
  if (!pinnedOffline) await saveEntry(indexDir, { version, cachedAt: now });
  // A later pinned offline read needs the payload and its version index, and the next channel
  // read revalidates against the mapping, so eviction leaves this read's own entries in place.
  const keep = new Set([entryDir, indexDir]);
  if (mapDir) keep.add(mapDir);
  await evict(cacheRoot, policy.maxCacheBytes ?? 20 * 1024 * 1024, keep);
  deepFreeze(version);
  deepFreeze(payload);
  if (resolution) deepFreeze(resolution);
  const verified = Object.freeze({
    version,
    payload,
    resolution,
    resolvedAt: pinnedOffline ? pinnedAt : now,
    stale: pinnedOffline,
    ...(client.connectionId
      ? {
          connection: Object.freeze({
            workspaceId: selection.workspaceId,
            connectionId: client.connectionId,
          }),
        }
      : {}),
  });
  if (policy.reporter) {
    const observation: DeliveryObservation = {
      selection: { ...selection },
      version: verified,
      source: downloaded ? 'network' : verified.stale ? 'offline' : 'cache',
      downloaded,
    };
    try {
      // Do not await network/reporting work on the delivery path.
      Promise.resolve(policy.reporter.observeDelivery(observation)).catch(() => {});
    } catch {}
  }
  return verified;
}

const bundleNameKey = (client: AcclimateClient, workspaceId: string, name: string) =>
  keyFor(client, [workspaceId, 'bundle-name', name]);

/**
 * Record which bundle a name resolved to, beside the versions cached for it, so a pinned offline
 * job can find its bundle without the service. Call it only with an ID the service returned for
 * this name: just now, or as this same record read back during an outage.
 */
export async function rememberBundleName(
  client: AcclimateClient,
  cacheDir: string,
  workspaceId: string,
  name: string,
  bundleId: string,
): Promise<void> {
  const root = await ensurePrivateDirectory(cacheDir, 'unsafe_cache');
  await saveEntry(join(root, bundleNameKey(client, workspaceId, name)), {
    name,
    bundleId,
    cachedAt: Date.now(),
  });
}

/** The bundle ID last recorded for this name by `rememberBundleName`, if the cache still has it. */
export async function recallBundleName(
  client: AcclimateClient,
  cacheDir: string,
  workspaceId: string,
  name: string,
): Promise<string | undefined> {
  const root = await ensurePrivateDirectory(cacheDir, 'unsafe_cache');
  const entry = await loadEntry(join(root, bundleNameKey(client, workspaceId, name)));
  return entry?.name === name && typeof entry.bundleId === 'string' && entry.bundleId
    ? entry.bundleId
    : undefined;
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as any)) deepFreeze(child);
  }
  return value;
}
async function saveEntry(dir: string, value: unknown): Promise<void> {
  await ensurePrivateDirectory(dir, 'unsafe_cache');
  const current = await lstat(dir);
  if (current.isSymbolicLink() || !current.isDirectory())
    throw new DeliveryError('unsafe_cache', 'Cache entry is not a private directory');
  const target = join(dir, 'entry.json'),
    tmp = join(dir, `.entry-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
async function evict(root: string, max: number, keep: ReadonlySet<string>): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  const items: Array<{ path: string; size: number; time: number }> = [];
  let total = 0;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const p = join(root, ent.name);
    try {
      const s = await lstat(join(p, 'entry.json'));
      items.push({ path: p, size: s.size, time: s.mtimeMs });
      total += s.size;
    } catch {}
  }
  items.sort((a, b) => a.time - b.time);
  for (const i of items) {
    if (total <= max) break;
    if (keep.has(i.path)) continue;
    await rm(i.path, { recursive: true, force: true });
    total -= i.size;
  }
}

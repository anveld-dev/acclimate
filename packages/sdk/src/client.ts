import { AcclimateError, AcclimateUsageError, ApiError, TransportError } from './errors.js';
import {
  prepareDelivery,
  resolveDelivery,
  type Delivery,
  type PrepareDeliveryOptions,
  type PreparedDelivery,
  type ResolveDeliveryOptions,
} from './prepare.js';
import type {
  ApiErrorBody, Bundle, BundleSetup, BundleSetupRequest, Channel, ChannelResolution,
  Connection, ConnectionCredential, ConnectionCredentialKind, ConnectionObservation,
  CreateConnectionRequest, CreateReleaseRequest, CreateVersionRequest, DeliveryReceipt,
  DeliveryReceiptRequest, ListOptions, Operation, Page, Release, ReleasePage,
  VersionMetadata, Workspace,
  LearningLoopRequest, LearningLoop, LearningRoundSummary, LearningRound, LearningMemory,
  LearningTaskRequest, LearningTaskEdit, LearningTaskPage, LearningTaskReceipt, LearningTaskRevision, LearningTrialReceipt, LearningTrial, LearningImport, LearningImportSummary, LearningTaskConfirmation, LearningTaskRecheck, BlockedLearningVersion, LearningUsage, LearningRollback, ModelProvider, ModelProviderRequest,
} from './types.js';

export { ApiError } from './errors.js';
export type { ApiErrorCode } from './errors.js';

export interface ClientOptions {
  baseUrl: string;
  token: string;
  /** Trusted console-server session only; never populate from browser state automatically. */
  sessionToken?: string;
  /** Stable application name that separates cache entries. Defaults to `connectionId`. */
  scope?: string;
  /** ID of the connection (application installation) that consumes content. A UUID. */
  connectionId?: string;
  fetch?: typeof fetch;
  retries?: number;
  timeoutMs?: number;
  maxPayloadBytes?: number;
  /** Bounded decoded JSON responses, including retained-operation envelopes. Default 4 MiB. */
  maxJsonResponseBytes?: number;
}
export interface ChannelOptions {
  etag?: string;
}
export interface ChannelResult {
  resolution: ChannelResolution | null;
  etag: string | null;
  notModified: boolean;
}

interface RequestOptions {
  method: string;
  path: string;
  body?: string | ArrayBuffer;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  raw?: boolean;
  channelResolution?: boolean;
  optionalKey?: boolean;
}

const MAX_RETRY_DELAY_MS = 2_000;

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const target = Date.parse(trimmed);
  return Number.isFinite(target) ? Math.max(0, target - Date.now()) : 0;
}

function retryDelayMs(attempt: number, retryAfterHeader: string | null, timeoutMs: number): number {
  const base = 50 * 2 ** attempt;
  const jitter = Math.floor(Math.random() * base);
  const retryAfter = parseRetryAfterMs(retryAfterHeader);
  return Math.min(Math.max(base + jitter, retryAfter), MAX_RETRY_DELAY_MS, timeoutMs);
}

function toBodyBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (!(data instanceof Uint8Array)) return data;
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data.buffer;
  }
  if (data.buffer instanceof ArrayBuffer) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  }
  return Uint8Array.from(data).buffer;
}

export class AcclimateClient {
  readonly baseUrl: string;
  readonly scope: string;
  readonly connectionId?: string;
  private readonly token: string;
  private readonly sessionToken?: string;
  private readonly fetcher: typeof fetch;
  private readonly retries: number;
  private readonly timeoutMs: number;
  private readonly maxPayloadBytes: number;
  private readonly maxJsonResponseBytes: number;
  /** Resolve a published channel or pinned version without staging files on disk. */
  prepare(
    options: ResolveDeliveryOptions & { materialize: false; destination?: never },
  ): Promise<Delivery>;
  /** Resolve a published channel or pinned version and stage its verified content for one job. */
  prepare(options: PrepareDeliveryOptions & { materialize?: true }): Promise<PreparedDelivery>;
  prepare(options: PrepareDeliveryOptions): Promise<Delivery | PreparedDelivery>;
  async prepare(options: PrepareDeliveryOptions): Promise<Delivery | PreparedDelivery> {
    if (options.materialize === false) {
      if (options.destination !== undefined)
        throw new AcclimateUsageError(
          'destination cannot be used when materialize is false',
          'destination',
        );
      return resolveDelivery(this, options);
    }
    return prepareDelivery(this, options);
  }
  constructor(options: ClientOptions) {
    for (const field of ['baseUrl', 'token'] as const)
      if (!options?.[field])
        throw new AcclimateUsageError(`${field} is required. Pass baseUrl and token.`, field);
    if (!options.scope && !options.connectionId)
      throw new AcclimateUsageError('scope is required when there is no connectionId.', 'scope');
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new AcclimateUsageError('baseUrl must be an absolute HTTP(S) URL.', 'baseUrl');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new AcclimateUsageError(
        'baseUrl must be an HTTP(S) service URL without credentials, query, or fragment',
        'baseUrl',
      );
    this.baseUrl = url.toString().replace(/\/$/, '');
    if (
      options.connectionId !== undefined &&
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(options.connectionId)
    )
      throw new AcclimateUsageError('connectionId must be a UUID', 'connectionId');
    this.connectionId = options.connectionId?.toLowerCase();
    this.scope = options.scope || this.connectionId!;
    this.token = options.token;
    this.sessionToken = options.sessionToken;
    this.fetcher = options.fetch ?? fetch;
    this.retries = options.retries ?? 2;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 1024 * 1024;
    this.maxJsonResponseBytes = options.maxJsonResponseBytes ?? 4 * 1024 * 1024;
    if (!Number.isInteger(this.retries) || this.retries < 0 || this.retries > 3)
      throw new AcclimateUsageError('retries must be an integer between 0 and 3', 'retries');
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000)
      throw new AcclimateUsageError('timeoutMs must be between 1 and 120000', 'timeoutMs');
    if (
      !Number.isFinite(this.maxPayloadBytes) ||
      this.maxPayloadBytes < 1 ||
      this.maxPayloadBytes > 2 * 1024 * 1024
    )
      throw new AcclimateUsageError('maxPayloadBytes must be between 1 and 2097152', 'maxPayloadBytes');
    if (
      !Number.isSafeInteger(this.maxJsonResponseBytes) ||
      this.maxJsonResponseBytes < 1 ||
      this.maxJsonResponseBytes > 8 * 1024 * 1024
    )
      throw new AcclimateUsageError('maxJsonResponseBytes must be an integer between 1 and 8388608', 'maxJsonResponseBytes');
  }
  private part(value: string): string {
    if (!value || value === '.' || value === '..')
      throw new AcclimateUsageError(
        'path identifiers (workspace, bundle and version IDs) must be nonempty and not dot segments',
        'pathIdentifier',
      );
    return encodeURIComponent(value);
  }
  private path(workspaceId: string, suffix: string): string {
    return `/v1/workspaces/${this.part(workspaceId)}${suffix}`;
  }
  private deliveryHeaders(): Record<string, string> {
    return this.connectionId ? { 'X-Acclimate-Connection-Id': this.connectionId } : {};
  }
  private async readBytes(response: Response, limit: number, payload = false): Promise<Uint8Array> {
    const fail = () =>
      new ApiError(
        413,
        payload ? 'payload_too_large' : 'response_too_large',
        payload
          ? 'Downloaded payload exceeds configured limit'
          : 'JSON response exceeds configured limit',
        '',
      );
    const transport = (error: unknown): never => {
      throw error instanceof AcclimateError ? error : new TransportError(this.baseUrl, error);
    };
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer().catch(transport));
      if (bytes.byteLength > limit) throw fail();
      return bytes;
    }
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const item = await reader.read().catch(transport);
        if (item.done) break;
        size += item.value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => {});
          throw fail();
        }
        chunks.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  /** Only network and timeout failures become TransportError; argument and parsing bugs stay distinct. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(url, init);
    } catch (error) {
      if (error instanceof AcclimateError) throw error;
      throw new TransportError(this.baseUrl, error);
    }
  }
  private async readJson<T>(response: Response): Promise<T> {
    const bytes = await this.readBytes(response, this.maxJsonResponseBytes);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T;
  }
  private async toApiError(response: Response): Promise<ApiError> {
    const err = await this.readJson<ApiErrorBody>(response).catch((error) => {
      if (error instanceof ApiError) throw error;
      return null;
    });
    return new ApiError(
      response.status,
      err?.error?.code ?? 'http_error',
      err?.error?.message ?? `HTTP ${response.status}`,
      err?.error?.requestId ?? response.headers.get('x-request-id') ?? '',
      err?.error?.details,
    );
  }
  private query(options: object = {}): string {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(options)) {
      if (value !== undefined) params.set(name, String(value));
    }
    return params.size ? `?${params}` : '';
  }
  async health(): Promise<string> {
    const response = await this.send(this.baseUrl + '/health', {
      method: 'GET',
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'manual',
    });
    if (!response.ok) throw await this.toApiError(response);
    return new TextDecoder('utf-8', { fatal: true }).decode(
      await this.readBytes(response, this.maxJsonResponseBytes),
    );
  }
  private async request<T>(options: RequestOptions): Promise<T> {
    const {
      method,
      path,
      body,
      idempotencyKey,
      headers = {},
      raw = false,
      channelResolution = false,
      optionalKey = false,
    } = options;
    const mutation = method !== 'GET' && method !== 'HEAD';
    if (
      mutation &&
      !(optionalKey && idempotencyKey === undefined) &&
      (!idempotencyKey || !/^[\x20-\x7e]{1,128}$/.test(idempotencyKey))
    )
      throw new AcclimateUsageError(
        'mutations require a printable ASCII idempotency key (1..128 characters)',
        'idempotencyKey',
      );
    const retries = mutation && idempotencyKey ? this.retries : 0;
    let last: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await this.send(this.baseUrl + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            ...(this.sessionToken ? { 'X-Acclimate-Session': this.sessionToken } : {}),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            ...headers,
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'manual',
        });
        if (response.status === 304)
          return { notModified: true, etag: response.headers.get('etag') } as T;
        if (!response.ok) {
          if ((response.status === 429 || response.status >= 500) && attempt < retries) {
            const retryAfter = response.headers.get('retry-after');
            await response.body?.cancel().catch(() => {});
            await new Promise((resolve) =>
              setTimeout(resolve, retryDelayMs(attempt, retryAfter, this.timeoutMs)),
            );
            continue;
          }
          throw await this.toApiError(response);
        }
        if (raw) {
          return (await this.readBytes(response, this.maxPayloadBytes, true)) as T;
        }
        if (response.status === 204) return undefined as T;
        const value = await this.readJson<T>(response);
        if (channelResolution)
          return { resolution: value, etag: response.headers.get('etag'), notModified: false } as T;
        return value;
      } catch (error) {
        if (error instanceof ApiError || error instanceof AcclimateUsageError) throw error;
        last = error;
        if (attempt >= retries) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, retryDelayMs(attempt, null, this.timeoutMs)),
        );
      }
    }
    throw last;
  }
  createBundle(
    workspaceId: string,
    request: { name: string; compatibilityTarget?: import('./types.js').CompatibilityTarget },
    key: string,
  ): Promise<Bundle> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, '/bundles'),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  createVersion(
    workspaceId: string,
    bundleId: string,
    request: CreateVersionRequest,
    key: string,
  ): Promise<VersionMetadata> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, `/bundles/${this.part(bundleId)}/versions`),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  getVersion(workspaceId: string, bundleId: string, versionId: string): Promise<VersionMetadata> {
    return this.request({
      method: 'GET',
      path: this.path(workspaceId, `/bundles/${this.part(bundleId)}/versions/${this.part(versionId)}`),
      headers: this.deliveryHeaders(),
    });
  }
  getPayload(workspaceId: string, bundleId: string, versionId: string): Promise<Uint8Array> {
    return this.request({
      method: 'GET',
      path: this.path(
        workspaceId,
        `/bundles/${this.part(bundleId)}/versions/${this.part(versionId)}/payload`,
      ),
      headers: this.deliveryHeaders(),
      raw: true,
    });
  }
  async resolveChannel(
    workspaceId: string,
    bundleId: string,
    channel: string,
    options: ChannelOptions = {},
  ): Promise<ChannelResult> {
    const result = await this.request<ChannelResult>({
      method: 'GET',
      path: this.path(workspaceId, `/bundles/${this.part(bundleId)}/channels/${this.part(channel)}`),
      headers: { ...this.deliveryHeaders(), ...(options.etag ? { 'If-None-Match': options.etag } : {}) },
      channelResolution: true,
    });
    return result.notModified ? { resolution: null, etag: result.etag, notModified: true } : result;
  }
  /** Inspect the channel’s latest release for evaluation or management. */
  async inspectSource(workspaceId: string, bundleId: string, channel: string): Promise<ChannelResolution | null> {
    const [release] = (await this.listReleases(workspaceId, bundleId, channel, { limit: 1 })).items;
    return release ? { channel: release.channel, revision: release.revision, version: release.version } : null;
  }
  listReleases(
    workspaceId: string,
    bundleId: string,
    channel: string,
    options: { limit?: number; beforeRevision?: string } = {},
  ): Promise<ReleasePage> {
    return this.request({
      method: 'GET',
      path: this.path(
        workspaceId,
        `/bundles/${this.part(bundleId)}/channels/${this.part(channel)}/releases${this.query(options)}`,
      ),
    });
  }
  createRelease(
    workspaceId: string,
    bundleId: string,
    channel: string,
    request: CreateReleaseRequest,
    key: string,
  ): Promise<Release> {
    return this.request({
      method: 'POST',
      path: this.path(
        workspaceId,
        `/bundles/${this.part(bundleId)}/channels/${this.part(channel)}/releases`,
      ),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  private loopPath(workspaceId: string, bundleId: string): string {
    return this.path(workspaceId, `/bundles/${this.part(bundleId)}/learning`);
  }
  enrollLearningLoop(workspaceId: string, bundleId: string, body: LearningLoopRequest, key?: string): Promise<LearningLoop> {
    return this.request({
      method: 'PUT',
      path: this.loopPath(workspaceId, bundleId),
      body: JSON.stringify(body),
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  getLearningLoop(workspaceId: string, bundleId: string): Promise<LearningLoop> {
    return this.request({ method: 'GET', path: this.loopPath(workspaceId, bundleId) });
  }
  pauseLearningLoop(workspaceId: string, bundleId: string, key?: string): Promise<LearningLoop> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/pause',
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  resumeLearningLoop(workspaceId: string, bundleId: string, key?: string): Promise<LearningLoop> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/resume',
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  stopLearningLoop(workspaceId: string, bundleId: string, key?: string): Promise<LearningLoop> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/stop',
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  listLearningRounds(workspaceId: string, bundleId: string, options: { before?: number; limit?: number } = {}): Promise<{ items: LearningRoundSummary[]; next: number | null }> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/rounds' + this.query(options),
    });
  }
  getLearningRound(workspaceId: string, bundleId: string, roundId: string, options: { evaluation?: string } = {}): Promise<LearningRound> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + `/rounds/${this.part(roundId)}` + this.query(options),
    });
  }
  getLearningMemory(workspaceId: string, bundleId: string, options: { revision?: number } = {}): Promise<LearningMemory> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/memory' + this.query(options),
    });
  }
  startLearningLoop(workspaceId: string, bundleId: string, key?: string): Promise<LearningLoop> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/start',
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  listLearningTasks(workspaceId: string, bundleId: string, options: { after?: string; limit?: number; split?: string; source?: string; admission?: string; flagged?: boolean; confirmed?: boolean } = {}): Promise<LearningTaskPage> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/tasks' + this.query(options),
    });
  }
  createLearningTask(workspaceId: string, bundleId: string, body: LearningTaskRequest): Promise<LearningTaskReceipt> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/tasks',
      body: JSON.stringify(body),
      optionalKey: true,
    });
  }
  editLearningTask(workspaceId: string, bundleId: string, id: string, body: LearningTaskEdit): Promise<LearningTaskRevision> {
    return this.request({
      method: 'PATCH',
      path: this.loopPath(workspaceId, bundleId) + `/tasks/${this.part(id)}`,
      body: JSON.stringify(body),
      optionalKey: true,
    });
  }
  confirmLearningTasks(workspaceId: string, bundleId: string, taskIds: string[]): Promise<LearningTaskConfirmation> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/tasks/confirm',
      body: JSON.stringify({ taskIds }),
      optionalKey: true,
    });
  }
  recheckLearningTask(workspaceId: string, bundleId: string, id: string): Promise<LearningTaskRecheck> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + `/tasks/${this.part(id)}/recheck`,
      optionalKey: true,
    });
  }
  recheckLearningTasks(workspaceId: string, bundleId: string, taskIds?: string[]): Promise<{ taskIds: string[] }> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/tasks/recheck',
      body: JSON.stringify(taskIds ? { taskIds } : {}),
      optionalKey: true,
    });
  }
  listLearningImports(workspaceId: string, bundleId: string): Promise<{ items: LearningImportSummary[] }> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/tasks/imports',
    });
  }
  retireLearningTask(workspaceId: string, bundleId: string, id: string): Promise<LearningTaskRevision> {
    return this.request({
      method: 'DELETE',
      path: this.loopPath(workspaceId, bundleId) + `/tasks/${this.part(id)}`,
      optionalKey: true,
    });
  }
  exportHeldOutTasks(workspaceId: string, bundleId: string): Promise<LearningTaskPage> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/held-out-tasks/export',
    });
  }
  tryLearningTask(workspaceId: string, bundleId: string, id: string): Promise<LearningTrialReceipt> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + `/tasks/${this.part(id)}/try`,
      optionalKey: true,
    });
  }
  getLearningTrial(workspaceId: string, bundleId: string, id: string): Promise<LearningTrial> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + `/trials/${this.part(id)}`,
    });
  }
  getLearningImport(workspaceId: string, bundleId: string, id: string): Promise<LearningImport> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + `/tasks/imports/${this.part(id)}`,
    });
  }
  importLearningTasks(
    workspaceId: string,
    bundleId: string,
    data: ArrayBuffer | Uint8Array,
    contentType: string,
    filename?: string,
  ): Promise<LearningImport> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/tasks/import' + this.query({ filename }),
      body: toBodyBuffer(data),
      headers: { 'Content-Type': contentType },
      optionalKey: true,
    });
  }
  listBlockedLearningVersions(workspaceId: string, bundleId: string): Promise<BlockedLearningVersion[]> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/blocked-versions',
    });
  }
  unblockLearningVersion(workspaceId: string, bundleId: string, digest: string): Promise<void> {
    return this.request({
      method: 'DELETE',
      path: this.loopPath(workspaceId, bundleId) + '/blocked-versions/' + this.part(digest),
      optionalKey: true,
    });
  }
  getLearningUsage(workspaceId: string, bundleId: string): Promise<LearningUsage> {
    return this.request({
      method: 'GET',
      path: this.loopPath(workspaceId, bundleId) + '/usage',
    });
  }
  rollbackLearningRound(
    workspaceId: string,
    bundleId: string,
    body: LearningRollback,
    key?: string,
  ): Promise<LearningLoop> {
    return this.request({
      method: 'POST',
      path: this.loopPath(workspaceId, bundleId) + '/rollback',
      body: JSON.stringify(body),
      idempotencyKey: key,
      optionalKey: true,
    });
  }
  getModelProvider(workspaceId: string): Promise<ModelProvider> {
    return this.request({ method: 'GET', path: this.path(workspaceId, '/model-provider') });
  }
  setModelProvider(workspaceId: string, body: ModelProviderRequest): Promise<ModelProvider> {
    return this.request({
      method: 'PUT',
      path: this.path(workspaceId, '/model-provider'),
      body: JSON.stringify(body),
      optionalKey: true,
    });
  }
  listWorkspaces(options: ListOptions = {}): Promise<Page<Workspace>> {
    return this.request({ method: 'GET', path: `/v1/workspaces${this.query(options)}` });
  }
  listBundles(workspaceId: string, options: ListOptions = {}): Promise<Page<Bundle>> {
    return this.request({ method: 'GET', path: this.path(workspaceId, `/bundles${this.query(options)}`) });
  }
  listChannels(
    workspaceId: string,
    bundleId: string,
    options: ListOptions = {},
  ): Promise<Page<Channel>> {
    return this.request({
      method: 'GET',
      path: this.path(workspaceId, `/bundles/${this.part(bundleId)}/channels${this.query(options)}`),
    });
  }
  createBundleSetup(
    workspaceId: string,
    request: BundleSetupRequest,
    key: string,
  ): Promise<BundleSetup> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, '/bundle-setups'),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  listConnectionObservations(
    workspaceId: string,
    options: ListOptions = {},
  ): Promise<Page<ConnectionObservation>> {
    return this.request({
      method: 'GET',
      path: this.path(workspaceId, '/connection-observations' + this.query(options)),
    });
  }

  createConnection(
    workspaceId: string,
    request: CreateConnectionRequest,
    key: string,
  ): Promise<Connection> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, '/connections'),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  listConnections(workspaceId: string, options: ListOptions = {}): Promise<Page<Connection>> {
    return this.request({
      method: 'GET',
      path: this.path(workspaceId, '/connections' + this.query(options)),
    });
  }
  createConnectionCredential(
    workspaceId: string,
    id: string,
    request: { kind: ConnectionCredentialKind },
    key: string,
  ): Promise<ConnectionCredential> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, `/connections/${this.part(id)}/credentials`),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  revokeConnection(workspaceId: string, id: string, key: string): Promise<Connection> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, `/connections/${this.part(id)}/revoke`),
      body: '{}',
      idempotencyKey: key,
    });
  }
  revokeConnectionCredential(
    workspaceId: string,
    id: string,
    credentialId: string,
    key: string,
  ): Promise<{ revoked: true }> {
    return this.request({
      method: 'POST',
      path: this.path(
        workspaceId,
        `/connections/${this.part(id)}/credentials/${this.part(credentialId)}/revoke`,
      ),
      body: '{}',
      idempotencyKey: key,
    });
  }
  reportDeliveryReceipt(
    workspaceId: string,
    id: string,
    request: DeliveryReceiptRequest,
    key: string,
  ): Promise<DeliveryReceipt> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, `/connections/${this.part(id)}/receipts`),
      body: JSON.stringify(request),
      idempotencyKey: key,
    });
  }
  listDeliveryReceipts(
    workspaceId: string,
    id: string,
    options: ListOptions = {},
  ): Promise<Page<DeliveryReceipt>> {
    return this.request({
      method: 'GET',
      path: this.path(workspaceId, `/connections/${this.part(id)}/receipts${this.query(options)}`),
    });
  }
  getOperation(workspaceId: string, operationId: string, operationPath?: string): Promise<Operation> {
    return this.request({
      method: 'GET',
      path: this.path(
        workspaceId,
        `/operations/${this.part(operationId)}${this.query({ operationPath: operationPath || undefined })}`,
      ),
    });
  }
  closeOperation(
    workspaceId: string,
    operationId: string,
    operationPath?: string,
  ): Promise<Operation> {
    return this.request({
      method: 'POST',
      path: this.path(workspaceId, `/operations/${this.part(operationId)}/close`),
      body: JSON.stringify({ operationPath }),
      idempotencyKey: operationId,
    });
  }
}

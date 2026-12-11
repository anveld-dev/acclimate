"""Asyncio-friendly Acclimate client and job helpers with zero third-party dependencies."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path
import threading
from typing import Any, Literal, Self, overload

from ._jobs import Acclimate, Job
from .client import AcclimateClient, HttpTransport
from .delivery import Delivery, PreparedDelivery
from .errors import UsageError
from .receipts import DeliveryReporter
from .types import (
    BlockedLearningVersion,
    Bundle,
    BundlePayload,
    BundleSetup,
    BundleSetupRequest,
    Channel,
    ChannelResolution,
    Connection,
    ConnectionCredential,
    ConnectionCredentialKind,
    ConnectionObservationPage,
    CreateBundleRequest,
    CreateConnectionRequest,
    CreateReleaseRequest,
    CreateVersionRequest,
    DeliveryReceipt,
    DeliveryReceiptRequest,
    LearningImport,
    LearningImportSummary,
    LearningLoop,
    LearningLoopRequest,
    LearningMemory,
    LearningRollback,
    LearningRound,
    LearningRoundPage,
    LearningTaskConfirmation,
    LearningTaskEdit,
    LearningTaskPage,
    LearningTaskReceipt,
    LearningTaskRecheck,
    LearningTaskRequest,
    LearningTaskRevision,
    LearningTrial,
    LearningTrialReceipt,
    LearningUsage,
    ModelProvider,
    ModelProviderRequest,
    OfflinePolicy,
    Operation,
    Page,
    Release,
    ReleasePage,
    ReleaseResult,
    VerifiedVersion,
    VersionMetadata,
    Workspace,
)


class _CancelledPrepare:
    pass


_CANCELLED_PREPARE = _CancelledPrepare()


def _cleanup_quietly(target: Any) -> None:
    try:
        target.cleanup()
    except Exception:
        pass


@overload
async def _run_prepare_cancellable(
    fn: Callable[[], PreparedDelivery],
) -> AsyncPreparedDelivery: ...


@overload
async def _run_prepare_cancellable(
    fn: Callable[[], Delivery],
) -> AsyncDelivery: ...


async def _run_prepare_cancellable(
    fn: Callable[[], Delivery],
) -> AsyncDelivery:
    """Run blocking delivery staging on a worker thread, cleaning up if cancelled mid-flight."""
    state_lock = threading.Lock()
    cancelled = False
    produced: list[Delivery] = []

    def _worker() -> Delivery | _CancelledPrepare:
        delivery = fn()
        with state_lock:
            if cancelled:
                should_cleanup = True
            else:
                produced.append(delivery)
                should_cleanup = False
        if should_cleanup:
            _cleanup_quietly(delivery)
            return _CANCELLED_PREPARE
        return delivery

    task = asyncio.create_task(asyncio.to_thread(_worker))
    try:
        result = await asyncio.shield(task)
    except asyncio.CancelledError:
        with state_lock:
            cancelled = True
            orphaned = produced.pop() if produced else None
        task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
        if orphaned is not None:
            threading.Thread(target=_cleanup_quietly, args=(orphaned,), daemon=True).start()
        raise
    if isinstance(result, _CancelledPrepare):
        raise asyncio.CancelledError()
    if isinstance(result, PreparedDelivery):
        return AsyncPreparedDelivery(result)
    return AsyncDelivery(result)


class AsyncDelivery:
    """Async delivery handle wrapping ``Delivery`` without staged files on disk."""

    def __init__(self, delivery: Delivery):
        self._delivery = delivery
        self._cleanup_lock = threading.Lock()
        self._cleaned = False

    @property
    def version(self) -> VerifiedVersion:
        return self._delivery.version

    @property
    def instructions(self) -> str:
        return self._delivery.instructions

    @property
    def system_prompt(self) -> str:
        return self._delivery.system_prompt

    def report_started(self) -> DeliveryReceiptRequest | None:
        """Queue this job's start receipt once. Non-blocking."""
        return self._delivery.report_started()

    def _notify_prepared(self) -> None:
        self._delivery._notify_prepared()

    def cleanup_sync(self) -> None:
        with self._cleanup_lock:
            if self._cleaned:
                return
            self._delivery.cleanup()
            self._cleaned = True

    async def cleanup(self) -> None:
        await asyncio.to_thread(self.cleanup_sync)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.cleanup()


class AsyncPreparedDelivery(AsyncDelivery):
    """Async context manager wrapping ``PreparedDelivery`` for ``asyncio`` agent frameworks."""

    def __init__(self, delivery: PreparedDelivery):
        super().__init__(delivery)
        self._prepared = delivery

    @property
    def directory(self) -> str:
        return self._prepared.directory

    @property
    def files(self) -> list[dict[str, str]]:
        return self._prepared.files

    @property
    def skill_files(self) -> list[dict[str, str]]:
        return self._prepared.skill_files


class AsyncAcclimateClient:
    """Asyncio wrapper over ``AcclimateClient``.

    Delegates blocking HTTP and private filesystem I/O to worker threads via
    ``asyncio.to_thread`` while preserving all security invariants of
    ``AcclimateClient`` (no redirects, bounded payloads, SHA-256 verification,
    atomic cache writes) with zero third-party dependencies.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        scope: str | None = None,
        *,
        retries: int = 2,
        timeout: float = 30,
        max_payload_bytes: int = 1048576,
        max_json_response_bytes: int = 4194304,
        connection_id: str | None = None,
        session_token: str | None = None,
        transport: HttpTransport | None = None,
    ):
        self._sync = AcclimateClient(
            base_url,
            token,
            scope,
            retries=retries,
            timeout=timeout,
            max_payload_bytes=max_payload_bytes,
            max_json_response_bytes=max_json_response_bytes,
            connection_id=connection_id,
            session_token=session_token,
            transport=transport,
        )

    @classmethod
    def from_sync(cls, client: AcclimateClient) -> AsyncAcclimateClient:
        instance = cls.__new__(cls)
        instance._sync = client
        return instance

    @property
    def sync_client(self) -> AcclimateClient:
        return self._sync

    @property
    def base_url(self) -> str:
        return self._sync.base_url

    @property
    def scope(self) -> str:
        return self._sync.scope

    @property
    def connection_id(self) -> str | None:
        return self._sync.connection_id

    @overload
    async def prepare(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        cache_dir: str | Path | None = None,
        destination: str | Path | None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
        reporter: DeliveryReporter | None = None,
        materialize: Literal[True] = True,
    ) -> AsyncPreparedDelivery: ...

    @overload
    async def prepare(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        cache_dir: str | Path | None = None,
        destination: None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
        reporter: DeliveryReporter | None = None,
        materialize: Literal[False],
    ) -> AsyncDelivery: ...

    @overload
    async def prepare(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        cache_dir: str | Path | None = None,
        destination: str | Path | None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
        reporter: DeliveryReporter | None = None,
        materialize: bool = True,
    ) -> AsyncDelivery | AsyncPreparedDelivery: ...

    async def prepare(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        cache_dir: str | Path | None = None,
        destination: str | Path | None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
        reporter: DeliveryReporter | None = None,
        materialize: bool = True,
    ) -> AsyncDelivery | AsyncPreparedDelivery:
        if type(materialize) is not bool:
            raise UsageError("materialize must be a boolean", "materialize")
        if not materialize and destination is not None:
            raise UsageError(
                "destination cannot be used when materialize is False",
                "destination",
            )
        if not materialize:
            return await _run_prepare_cancellable(
                lambda: self._sync.prepare(
                    workspace_id,
                    bundle_id,
                    channel=channel,
                    version_id=version_id,
                    cache_dir=cache_dir,
                    offline=offline,
                    max_cache_bytes=max_cache_bytes,
                    reporter=reporter,
                    materialize=False,
                )
            )
        return await _run_prepare_cancellable(
            lambda: self._sync.prepare(
                workspace_id,
                bundle_id,
                channel=channel,
                version_id=version_id,
                cache_dir=cache_dir,
                destination=destination,
                offline=offline,
                max_cache_bytes=max_cache_bytes,
                reporter=reporter,
                materialize=True,
            )
        )

    async def health(self) -> str:
        return await asyncio.to_thread(self._sync.health)

    async def list_workspaces(
        self, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Workspace]:
        return await asyncio.to_thread(self._sync.list_workspaces, cursor=cursor, limit=limit)

    async def list_bundles(
        self, workspace_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Bundle]:
        return await asyncio.to_thread(
            self._sync.list_bundles, workspace_id, cursor=cursor, limit=limit
        )

    async def list_channels(
        self, workspace_id: str, bundle_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Channel]:
        return await asyncio.to_thread(
            self._sync.list_channels, workspace_id, bundle_id, cursor=cursor, limit=limit
        )

    async def create_bundle_setup(
        self, workspace_id: str, request: BundleSetupRequest, key: str
    ) -> BundleSetup:
        return await asyncio.to_thread(
            self._sync.create_bundle_setup, workspace_id, request, key
        )

    async def create_bundle(
        self, workspace_id: str, request: CreateBundleRequest, key: str
    ) -> Bundle:
        return await asyncio.to_thread(self._sync.create_bundle, workspace_id, request, key)

    async def create_version(
        self,
        workspace_id: str,
        bundle_id: str,
        request: CreateVersionRequest,
        key: str,
    ) -> VersionMetadata:
        return await asyncio.to_thread(
            self._sync.create_version, workspace_id, bundle_id, request, key
        )

    async def get_version(
        self, workspace_id: str, bundle_id: str, version_id: str
    ) -> VersionMetadata:
        return await asyncio.to_thread(
            self._sync.get_version, workspace_id, bundle_id, version_id
        )

    async def get_payload(
        self, workspace_id: str, bundle_id: str, version_id: str
    ) -> bytes:
        return await asyncio.to_thread(
            self._sync.get_payload, workspace_id, bundle_id, version_id
        )

    async def resolve_channel(
        self,
        workspace_id: str,
        bundle_id: str,
        channel: str,
        *,
        etag: str | None = None,
    ) -> tuple[ChannelResolution | None, str | None, bool]:
        return await asyncio.to_thread(
            self._sync.resolve_channel, workspace_id, bundle_id, channel, etag=etag
        )

    async def inspect_source(
        self, workspace_id: str, bundle_id: str, channel: str
    ) -> ChannelResolution | None:
        return await asyncio.to_thread(
            self._sync.inspect_source, workspace_id, bundle_id, channel
        )

    async def list_releases(
        self,
        workspace_id: str,
        bundle_id: str,
        channel: str,
        *,
        limit: int = 20,
        before_revision: str | None = None,
    ) -> ReleasePage:
        return await asyncio.to_thread(
            self._sync.list_releases,
            workspace_id,
            bundle_id,
            channel,
            limit=limit,
            before_revision=before_revision,
        )

    async def create_release(
        self,
        workspace_id: str,
        bundle_id: str,
        channel: str,
        request: CreateReleaseRequest,
        key: str,
    ) -> Release:
        return await asyncio.to_thread(
            self._sync.create_release,
            workspace_id,
            bundle_id,
            channel,
            request,
            key,
        )

    async def create_connection(
        self, workspace_id: str, request: CreateConnectionRequest, key: str
    ) -> Connection:
        return await asyncio.to_thread(
            self._sync.create_connection, workspace_id, request, key
        )

    async def list_connections(
        self, workspace_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Connection]:
        return await asyncio.to_thread(
            self._sync.list_connections, workspace_id, cursor=cursor, limit=limit
        )

    async def enroll_learning_loop(
        self,
        workspace_id: str,
        bundle_id: str,
        body: LearningLoopRequest,
        key: str | None = None,
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.enroll_learning_loop, workspace_id, bundle_id, body, key
        )

    async def get_learning_loop(
        self, workspace_id: str, bundle_id: str
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.get_learning_loop, workspace_id, bundle_id
        )

    async def pause_learning_loop(
        self, workspace_id: str, bundle_id: str, key: str | None = None
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.pause_learning_loop, workspace_id, bundle_id, key
        )

    async def resume_learning_loop(
        self, workspace_id: str, bundle_id: str, key: str | None = None
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.resume_learning_loop, workspace_id, bundle_id, key
        )

    async def stop_learning_loop(
        self, workspace_id: str, bundle_id: str, key: str | None = None
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.stop_learning_loop, workspace_id, bundle_id, key
        )

    async def list_learning_rounds(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        before: int | None = None,
        limit: int | None = None,
    ) -> LearningRoundPage:
        return await asyncio.to_thread(
            self._sync.list_learning_rounds,
            workspace_id,
            bundle_id,
            before=before,
            limit=limit,
        )

    async def get_learning_round(
        self,
        workspace_id: str,
        bundle_id: str,
        round_id: str,
        *,
        evaluation: str | None = None,
    ) -> LearningRound:
        return await asyncio.to_thread(
            self._sync.get_learning_round,
            workspace_id,
            bundle_id,
            round_id,
            evaluation=evaluation,
        )

    async def get_learning_memory(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        revision: int | None = None,
    ) -> LearningMemory:
        return await asyncio.to_thread(
            self._sync.get_learning_memory, workspace_id, bundle_id, revision=revision
        )

    async def start_learning_loop(
        self, workspace_id: str, bundle_id: str, key: str | None = None
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.start_learning_loop, workspace_id, bundle_id, key
        )

    async def list_learning_tasks(
        self,
        workspace_id: str,
        bundle_id: str,
        *,
        after: str | None = None,
        limit: int | None = None,
        split: str | None = None,
        source: str | None = None,
        admission: str | None = None,
        flagged: bool | None = None,
        confirmed: bool | None = None,
    ) -> LearningTaskPage:
        return await asyncio.to_thread(
            self._sync.list_learning_tasks,
            workspace_id,
            bundle_id,
            after=after,
            limit=limit,
            split=split,
            source=source,
            admission=admission,
            flagged=flagged,
            confirmed=confirmed,
        )

    async def create_learning_task(
        self, workspace_id: str, bundle_id: str, body: LearningTaskRequest
    ) -> LearningTaskReceipt:
        return await asyncio.to_thread(
            self._sync.create_learning_task, workspace_id, bundle_id, body
        )

    async def edit_learning_task(
        self, workspace_id: str, bundle_id: str, id: str, body: LearningTaskEdit
    ) -> LearningTaskRevision:
        return await asyncio.to_thread(
            self._sync.edit_learning_task, workspace_id, bundle_id, id, body
        )

    async def confirm_learning_tasks(
        self, workspace_id: str, bundle_id: str, task_ids: list[str]
    ) -> LearningTaskConfirmation:
        return await asyncio.to_thread(
            self._sync.confirm_learning_tasks, workspace_id, bundle_id, task_ids
        )

    async def recheck_learning_task(
        self, workspace_id: str, bundle_id: str, id: str
    ) -> LearningTaskRecheck:
        return await asyncio.to_thread(
            self._sync.recheck_learning_task, workspace_id, bundle_id, id
        )

    async def recheck_learning_tasks(
        self, workspace_id: str, bundle_id: str, task_ids: list[str] | None = None
    ) -> dict[str, list[str]]:
        return await asyncio.to_thread(
            self._sync.recheck_learning_tasks, workspace_id, bundle_id, task_ids
        )

    async def list_learning_imports(
        self, workspace_id: str, bundle_id: str
    ) -> dict[str, list[LearningImportSummary]]:
        return await asyncio.to_thread(
            self._sync.list_learning_imports, workspace_id, bundle_id
        )

    async def retire_learning_task(
        self, workspace_id: str, bundle_id: str, id: str
    ) -> LearningTaskRevision:
        return await asyncio.to_thread(
            self._sync.retire_learning_task, workspace_id, bundle_id, id
        )

    async def export_held_out_tasks(
        self, workspace_id: str, bundle_id: str
    ) -> LearningTaskPage:
        return await asyncio.to_thread(
            self._sync.export_held_out_tasks, workspace_id, bundle_id
        )

    async def try_learning_task(
        self, workspace_id: str, bundle_id: str, id: str
    ) -> LearningTrialReceipt:
        return await asyncio.to_thread(
            self._sync.try_learning_task, workspace_id, bundle_id, id
        )

    async def get_learning_trial(
        self, workspace_id: str, bundle_id: str, id: str
    ) -> LearningTrial:
        return await asyncio.to_thread(
            self._sync.get_learning_trial, workspace_id, bundle_id, id
        )

    async def get_learning_import(
        self, workspace_id: str, bundle_id: str, id: str
    ) -> LearningImport:
        return await asyncio.to_thread(
            self._sync.get_learning_import, workspace_id, bundle_id, id
        )

    async def import_learning_tasks(
        self,
        workspace_id: str,
        bundle_id: str,
        data: bytes,
        content_type: str,
        filename: str | None = None,
    ) -> LearningImport:
        return await asyncio.to_thread(
            self._sync.import_learning_tasks,
            workspace_id,
            bundle_id,
            data,
            content_type,
            filename,
        )

    async def list_blocked_learning_versions(
        self, workspace_id: str, bundle_id: str
    ) -> list[BlockedLearningVersion]:
        return await asyncio.to_thread(
            self._sync.list_blocked_learning_versions, workspace_id, bundle_id
        )

    async def unblock_learning_version(
        self, workspace_id: str, bundle_id: str, digest: str
    ) -> None:
        await asyncio.to_thread(
            self._sync.unblock_learning_version, workspace_id, bundle_id, digest
        )

    async def get_learning_usage(
        self, workspace_id: str, bundle_id: str
    ) -> LearningUsage:
        return await asyncio.to_thread(
            self._sync.get_learning_usage, workspace_id, bundle_id
        )

    async def rollback_learning_round(
        self,
        workspace_id: str,
        bundle_id: str,
        body: LearningRollback,
        key: str | None = None,
    ) -> LearningLoop:
        return await asyncio.to_thread(
            self._sync.rollback_learning_round, workspace_id, bundle_id, body, key
        )

    async def get_model_provider(self, workspace_id: str) -> ModelProvider:
        return await asyncio.to_thread(self._sync.get_model_provider, workspace_id)

    async def set_model_provider(
        self, workspace_id: str, body: ModelProviderRequest
    ) -> ModelProvider:
        return await asyncio.to_thread(
            self._sync.set_model_provider, workspace_id, body
        )

    async def create_connection_credential(
        self,
        workspace_id: str,
        connection_id: str,
        kind: ConnectionCredentialKind,
        key: str,
    ) -> ConnectionCredential:
        return await asyncio.to_thread(
            self._sync.create_connection_credential,
            workspace_id,
            connection_id,
            kind,
            key,
        )

    async def revoke_connection(
        self, workspace_id: str, connection_id: str, key: str
    ) -> Connection:
        return await asyncio.to_thread(
            self._sync.revoke_connection, workspace_id, connection_id, key
        )

    async def revoke_connection_credential(
        self, workspace_id: str, connection_id: str, credential_id: str, key: str
    ) -> None:
        await asyncio.to_thread(
            self._sync.revoke_connection_credential,
            workspace_id,
            connection_id,
            credential_id,
            key,
        )

    async def report_delivery_receipt(
        self, workspace_id: str, connection_id: str, receipt: DeliveryReceiptRequest
    ) -> DeliveryReceipt:
        return await asyncio.to_thread(
            self._sync.report_delivery_receipt, workspace_id, connection_id, receipt
        )

    async def list_delivery_receipts(
        self,
        workspace_id: str,
        connection_id: str,
        *,
        cursor: str | None = None,
        limit: int = 50,
    ) -> Page[DeliveryReceipt]:
        return await asyncio.to_thread(
            self._sync.list_delivery_receipts,
            workspace_id,
            connection_id,
            cursor=cursor,
            limit=limit,
        )

    async def list_connection_observations(
        self, workspace_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> ConnectionObservationPage:
        return await asyncio.to_thread(
            self._sync.list_connection_observations,
            workspace_id,
            cursor=cursor,
            limit=limit,
        )

    async def get_operation(
        self,
        workspace_id: str,
        operation_id: str,
        *,
        operation_path: str | None = None,
    ) -> Operation:
        return await asyncio.to_thread(
            self._sync.get_operation,
            workspace_id,
            operation_id,
            operation_path=operation_path,
        )

    async def close_operation(
        self,
        workspace_id: str,
        operation_id: str,
        *,
        operation_path: str | None = None,
    ) -> Operation:
        return await asyncio.to_thread(
            self._sync.close_operation,
            workspace_id,
            operation_id,
            operation_path=operation_path,
        )


class AsyncJob:
    """Async counterpart to ``Job`` returned by ``AsyncAcclimate.job(...)``."""

    def __init__(self, job: Job):
        self._job = job

    @property
    def version(self) -> VerifiedVersion:
        return self._job.version

    @property
    def instructions(self) -> str:
        return self._job.instructions

    @property
    def system_prompt(self) -> str:
        return self._job.system_prompt

    def report_started(self) -> DeliveryReceiptRequest | None:
        return self._job.report_started()

    def _notify_prepared(self) -> None:
        self._job._notify_prepared()

    def cleanup_sync(self) -> None:
        self._job.cleanup()

    async def cleanup(self) -> None:
        await asyncio.to_thread(self._job.cleanup)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.cleanup()

    async def prepare(
        self, destination: str | Path | None = None
    ) -> AsyncPreparedDelivery:
        return await _run_prepare_cancellable(lambda: self._job.prepare(destination))


class AsyncAcclimate:
    """Async high-level entry point mirroring ``Acclimate``."""

    def __init__(
        self,
        url: str | None = None,
        workspace: str | None = None,
        token: str | None = None,
        *,
        cache_dir: str | Path | None = None,
        scope: str | None = None,
        connection_id: str | None = None,
        transport: HttpTransport | None = None,
    ):
        self._sync = Acclimate(
            url,
            workspace,
            token,
            cache_dir=cache_dir,
            scope=scope,
            connection_id=connection_id,
            transport=transport,
        )
        self.client = AsyncAcclimateClient.from_sync(self._sync.client)
        self.workspace = self._sync.workspace
        self.cache_dir = self._sync.cache_dir

    @classmethod
    def from_env(
        cls,
        *,
        cache_dir: str | Path | None = None,
        scope: str | None = None,
        connection_id: str | None = None,
        transport: HttpTransport | None = None,
    ) -> AsyncAcclimate:
        return cls(
            cache_dir=cache_dir,
            scope=scope,
            connection_id=connection_id,
            transport=transport,
        )

    async def release(
        self,
        bundle: str,
        payload: BundlePayload,
        *,
        channel: str = "stable",
        reason: str,
    ) -> ReleaseResult:
        return await asyncio.to_thread(
            self._sync.release, bundle, payload, channel=channel, reason=reason
        )

    async def rollback(
        self, bundle: str, *, channel: str = "stable", reason: str
    ) -> ReleaseResult:
        return await asyncio.to_thread(
            self._sync.rollback, bundle, channel=channel, reason=reason
        )

    async def job(
        self,
        bundle: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        reporter: DeliveryReporter | None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
    ) -> AsyncJob:
        job = await asyncio.to_thread(
            self._sync.job,
            bundle,
            channel=channel,
            version_id=version_id,
            reporter=reporter,
            offline=offline,
            max_cache_bytes=max_cache_bytes,
        )
        return AsyncJob(job)

from __future__ import annotations

import hashlib
import math
import re
from pathlib import Path
from typing import Any, Literal, cast, overload
from .types import *
from ._http import (
    HttpRequest as HttpRequest,
    HttpResponse as HttpResponse,
    HttpTransport as HttpTransport,
    build_listing_query,
    build_no_redirect_opener,
    build_query,
    encode_part,
    execute_request,
    send_urllib,
    transport_error,
    validate_base_url,
)
from .delivery import (
    Delivery,
    PreparedDelivery,
    _resolve_and_cache_with_binding,
    _stage_delivery,
)
from .receipts import DeliveryReporter
from .errors import (
    ApiError as ApiError,
    TransportError as TransportError,
    UsageError,
)


def _default_cache_dir() -> Path:
    """Where verified payloads are cached when the caller passes no ``cache_dir``."""
    return Path.home().resolve() / ".cache" / "acclimate" / "python"


def _token_scope(token: str) -> str:
    """The cache scope for a bearer token. Only the token's digest reaches the cache."""
    return "python:" + hashlib.sha256(token.encode()).hexdigest()


class AcclimateClient:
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
        """Create a client for one authenticated principal.

        ``scope`` is a stable application identity that namespaces the local
        cache; it is never a token. It defaults to ``connection_id``, the
        connection UUID, which you set when this application reads content for
        a connection.
        """
        normalized_url = validate_base_url(base_url)
        if not isinstance(token, str) or not token:
            raise UsageError(
                "base_url and token are required; base_url must be an HTTP(S) URL without credentials, query or fragment",
                "token",
            )
        if not scope and not connection_id:
            raise UsageError("scope is required when there is no connection_id", "scope")
        if scope is not None and not isinstance(scope, str):
            raise UsageError("scope must be a string", "scope")
        if type(retries) is not int or not 0 <= retries <= 3:
            raise UsageError("retries must be an integer between 0 and 3", "retries")
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or not math.isfinite(timeout)
            or not 0 < timeout <= 120
        ):
            raise UsageError("timeout must be a finite number between 0 and 120", "timeout")
        if type(max_payload_bytes) is not int or not 1 <= max_payload_bytes <= 2097152:
            raise UsageError(
                "max_payload_bytes must be an integer between 1 and 2097152",
                "max_payload_bytes",
            )
        if type(max_json_response_bytes) is not int or not 1 <= max_json_response_bytes <= 8388608:
            raise UsageError(
                "max_json_response_bytes must be an integer between 1 and 8388608",
                "max_json_response_bytes",
            )
        if connection_id is not None and (
            not isinstance(connection_id, str)
            or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", connection_id)
        ):
            raise UsageError("connection_id must be a UUID", "connection_id")
        self.connection_id = connection_id.lower() if connection_id is not None else None
        self._session_token = session_token
        resolved_scope = scope or self.connection_id
        assert resolved_scope is not None
        self.base_url = normalized_url
        self.scope: str = resolved_scope
        self._token = token
        self.retries, self.timeout, self.max_payload_bytes = (
            retries,
            timeout,
            max_payload_bytes,
        )
        self._opener = build_no_redirect_opener()
        self._transport = transport
        self.max_json_response_bytes = max_json_response_bytes

    def _transport_error(self, exc: BaseException) -> TransportError:
        return transport_error(self.base_url, exc)

    def _send_urllib(self, request: HttpRequest, *, raw: bool) -> HttpResponse:
        return send_urllib(
            self._opener,
            request,
            raw=raw,
            max_payload_bytes=self.max_payload_bytes,
            max_json_response_bytes=self.max_json_response_bytes,
        )

    @overload
    def prepare(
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
    ) -> PreparedDelivery: ...

    @overload
    def prepare(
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
    ) -> Delivery: ...

    @overload
    def prepare(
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
    ) -> Delivery | PreparedDelivery: ...

    def prepare(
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
    ) -> Delivery | PreparedDelivery:
        """Resolve and stage verified content for one job. Use as a context manager or call cleanup.

        Each channel job confirms its release online. For an exact version, pass
        ``offline={"pinned_version_id": version_id}`` to permit verified cache fallback
        after a transport failure or HTTP 502, 503 or 504. Pass ``materialize=False`` to
        resolve and verify without writing job files to disk.
        """
        if type(materialize) is not bool:
            raise UsageError("materialize must be a boolean", "materialize")
        if not materialize and destination is not None:
            raise UsageError(
                "destination cannot be used when materialize is False",
                "destination",
            )
        if cache_dir is None:
            cache_dir = _default_cache_dir()
        version, bound = _resolve_and_cache_with_binding(
            self, workspace_id, bundle_id, channel=channel, version_id=version_id,
            cache_dir=str(cache_dir),
            offline=offline,
            max_cache_bytes=max_cache_bytes, reporter=reporter,
        )
        if not materialize:
            return Delivery(version, binding=bound)
        return _stage_delivery(version, destination, binding=bound)

    def _request(
        self,
        method: str,
        path: str,
        body: Any = None,
        key: str | None = None,
        *,
        raw: bool = False,
        etag: str | None = None,
        auth: bool = True,
        channel_resolution: bool = False,
        delivery: bool = False,
        _body_bytes: bytes | None = None,
        _content_type: str = "application/json",
        _optional_key: bool = False,
    ) -> Any:
        return execute_request(
            base_url=self.base_url,
            token=self._token,
            session_token=self._session_token,
            connection_id=self.connection_id,
            timeout=self.timeout,
            retries=self.retries,
            max_payload_bytes=self.max_payload_bytes,
            max_json_response_bytes=self.max_json_response_bytes,
            transport=self._transport,
            send_urllib_fn=lambda req, is_raw: self._send_urllib(req, raw=is_raw),
            method=method,
            path=path,
            body=body,
            key=key,
            raw=raw,
            etag=etag,
            auth=auth,
            channel_resolution=channel_resolution,
            delivery=delivery,
            body_bytes=_body_bytes,
            content_type=_content_type,
            optional_key=_optional_key,
        )

    @staticmethod
    def _part(value: str) -> str:
        return encode_part(value)

    def _base(self, p: str, b: str | None = None) -> str:
        path = self._workspace(p) + "/bundles"
        return path if b is None else path + "/" + self._part(b)

    def health(self) -> str:
        return cast(str, self._request("GET", "/health", auth=False))

    def _workspace(self, workspace_id: str) -> str:
        return "/v1/workspaces/" + self._part(workspace_id)

    @staticmethod
    def _query(**options: str | int | None) -> str:
        """A query string of the options that are not None, in argument order, or ``""``."""
        return build_query(**options)

    @classmethod
    def _listing(cls, cursor: str | None = None, limit: int = 50) -> str:
        return build_listing_query(cursor, limit)

    def list_workspaces(self, *, cursor: str | None = None, limit: int = 50) -> Page[Workspace]:
        return cast(Page[Workspace], self._request("GET", "/v1/workspaces" + self._listing(cursor, limit)))

    def list_bundles(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> Page[Bundle]:
        return cast(Page[Bundle], self._request("GET", self._base(workspace_id) + self._listing(cursor, limit)))

    def list_channels(
        self, workspace_id: str, bundle_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Channel]:
        return cast(
            Page[Channel],
            self._request("GET", self._base(workspace_id, bundle_id) + "/channels" + self._listing(cursor, limit)),
        )

    def create_bundle_setup(self, workspace_id: str, request: BundleSetupRequest, key: str) -> BundleSetup:
        """Create a bundle, its first version and its first release on ``channel`` in one write."""
        return cast(BundleSetup, self._request("POST", self._workspace(workspace_id) + "/bundle-setups", request, key))

    def create_bundle(
        self, workspace_id: str, request: CreateBundleRequest, key: str
    ) -> Bundle:
        return cast(Bundle, self._request("POST", self._base(workspace_id), request, key))

    def create_version(
        self, workspace_id: str, bundle_id: str, request: CreateVersionRequest, key: str
    ) -> VersionMetadata:
        return cast(
            VersionMetadata,
            self._request("POST", self._base(workspace_id, bundle_id) + "/versions", request, key),
        )

    def get_version(
        self, workspace_id: str, bundle_id: str, version_id: str
    ) -> VersionMetadata:
        return cast(
            VersionMetadata,
            self._request(
                "GET",
                self._base(workspace_id, bundle_id) + "/versions/" + self._part(version_id),
                delivery=True,
            ),
        )

    def get_payload(self, workspace_id: str, bundle_id: str, version_id: str) -> bytes:
        return cast(
            bytes,
            self._request(
                "GET",
                self._base(workspace_id, bundle_id)
                + "/versions/"
                + self._part(version_id)
                + "/payload",
                raw=True,
                delivery=True,
            ),
        )

    def resolve_channel(
        self, workspace_id: str, bundle_id: str, channel: str, *, etag: str | None = None
    ) -> tuple[ChannelResolution | None, str | None, bool]:
        return cast(
            tuple[ChannelResolution | None, str | None, bool],
            self._request(
                "GET",
                self._base(workspace_id, bundle_id) + "/channels/" + self._part(channel),
                etag=etag,
                channel_resolution=True,
                delivery=True,
            ),
        )

    def inspect_source(self, workspace_id: str, bundle_id: str, channel: str) -> ChannelResolution | None:
        """Read source history for evaluation or management."""
        releases = self.list_releases(workspace_id, bundle_id, channel, limit=1)["items"]
        if not releases:
            return None
        release = releases[0]
        return {"channel": release["channel"], "revision": release["revision"], "version": release["version"]}

    def list_releases(
        self, workspace_id: str, bundle_id: str, channel: str, *,
        limit: int = 20, before_revision: str | None = None,
    ) -> ReleasePage:
        return cast(
            ReleasePage,
            self._request(
                "GET", self._base(workspace_id, bundle_id) + "/channels/" + self._part(channel)
                + "/releases" + self._query(limit=limit, beforeRevision=before_revision),
            ),
        )

    def create_release(
        self,
        workspace_id: str,
        bundle_id: str,
        channel: str,
        request: CreateReleaseRequest,
        key: str,
    ) -> Release:
        return cast(
            Release,
            self._request(
                "POST",
                self._base(workspace_id, bundle_id)
                + "/channels/"
                + self._part(channel)
                + "/releases",
                request,
                key,
            ),
        )

    def create_connection(self, workspace_id: str, request: CreateConnectionRequest, key: str) -> Connection:
        return cast(Connection, self._request("POST", self._workspace(workspace_id) + "/connections", request, key))

    def list_connections(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> Page[Connection]:
        return cast(
            Page[Connection],
            self._request("GET", self._workspace(workspace_id) + "/connections" + self._listing(cursor, limit)),
        )

    def _loop_path(self, workspace_id: str, bundle_id: str) -> str:
        return self._base(workspace_id, bundle_id) + "/learning"

    def enroll_learning_loop(self, workspace_id: str, bundle_id: str, body: LearningLoopRequest,
                             key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("PUT", self._loop_path(workspace_id, bundle_id), body, key, _optional_key=True))

    def get_learning_loop(self, workspace_id: str, bundle_id: str) -> LearningLoop:
        return cast(LearningLoop, self._request("GET", self._loop_path(workspace_id, bundle_id)))

    def pause_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/pause", key=key, _optional_key=True))

    def resume_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/resume", key=key, _optional_key=True))

    def stop_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/stop", key=key, _optional_key=True))

    def list_learning_rounds(self, workspace_id: str, bundle_id: str, *,
                             before: int | None = None, limit: int | None = None) -> LearningRoundPage:
        path = self._loop_path(workspace_id, bundle_id) + "/rounds"
        return cast(LearningRoundPage, self._request("GET", path + self._query(before=before, limit=limit)))

    def get_learning_round(self, workspace_id: str, bundle_id: str, round_id: str, *,
                           evaluation: str | None = None) -> LearningRound:
        path = self._loop_path(workspace_id, bundle_id) + "/rounds/" + self._part(round_id)
        return cast(LearningRound, self._request("GET", path + self._query(evaluation=evaluation)))

    def get_learning_memory(self, workspace_id: str, bundle_id: str, *,
                            revision: int | None = None) -> LearningMemory:
        """Read the latest optimizer memory or the exact revision requested."""
        path = self._loop_path(workspace_id, bundle_id) + "/memory"
        return cast(LearningMemory, self._request("GET", path + self._query(revision=revision)))

    def start_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/start", key=key, _optional_key=True))

    def list_learning_tasks(self, workspace_id: str, bundle_id: str, *, after: str | None = None, limit: int | None = None, split: str | None = None, source: str | None = None, admission: str | None = None, flagged: bool | None = None, confirmed: bool | None = None) -> LearningTaskPage:
        return cast(LearningTaskPage, self._request("GET", self._loop_path(workspace_id, bundle_id) + "/tasks" + self._query(after=after, limit=limit, split=split, source=source, admission=admission, flagged=None if flagged is None else str(flagged).lower(), confirmed=None if confirmed is None else str(confirmed).lower())))

    def create_learning_task(self, workspace_id: str, bundle_id: str, body: LearningTaskRequest) -> LearningTaskReceipt:
        return cast(LearningTaskReceipt, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks", body, _optional_key=True))

    def edit_learning_task(self, workspace_id: str, bundle_id: str, id: str, body: LearningTaskEdit) -> LearningTaskRevision:
        return cast(LearningTaskRevision, self._request("PATCH", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}", body, _optional_key=True))

    def confirm_learning_tasks(self, workspace_id: str, bundle_id: str, task_ids: list[str]) -> LearningTaskConfirmation:
        return cast(LearningTaskConfirmation, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/confirm", {"taskIds": task_ids}, _optional_key=True))

    def recheck_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTaskRecheck:
        return cast(LearningTaskRecheck, self._request("POST", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}/recheck", _optional_key=True))

    def recheck_learning_tasks(self, workspace_id: str, bundle_id: str, task_ids: list[str] | None = None) -> dict[str, list[str]]:
        body = {"taskIds": task_ids} if task_ids is not None else {}
        return cast(dict[str, list[str]], self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/recheck", body, _optional_key=True))

    def list_learning_imports(self, workspace_id: str, bundle_id: str) -> dict[str, list[LearningImportSummary]]:
        return cast(dict[str, list[LearningImportSummary]], self._request("GET", self._loop_path(workspace_id, bundle_id) + "/tasks/imports"))

    def retire_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTaskRevision:
        return cast(LearningTaskRevision, self._request("DELETE", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}", _optional_key=True))

    def export_held_out_tasks(self, workspace_id: str, bundle_id: str) -> LearningTaskPage:
        return cast(LearningTaskPage, self._request("GET", self._loop_path(workspace_id, bundle_id) + "/held-out-tasks/export"))

    def try_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTrialReceipt:
        return cast(LearningTrialReceipt, self._request("POST", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}/try", _optional_key=True))

    def get_learning_trial(self, workspace_id: str, bundle_id: str, id: str) -> LearningTrial:
        return cast(LearningTrial, self._request("GET", self._loop_path(workspace_id, bundle_id) + f"/trials/{self._part(id)}"))

    def get_learning_import(self, workspace_id: str, bundle_id: str, id: str) -> LearningImport:
        return cast(LearningImport, self._request("GET", self._loop_path(workspace_id, bundle_id) + f"/tasks/imports/{self._part(id)}"))

    def import_learning_tasks(self, workspace_id: str, bundle_id: str, data: bytes, content_type: str, filename: str | None = None) -> LearningImport:
        return cast(LearningImport, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/import" + self._query(filename=filename), _body_bytes=data, _content_type=content_type, _optional_key=True))

    def list_blocked_learning_versions(self, workspace_id: str, bundle_id: str) -> list[BlockedLearningVersion]:
        return cast(list[BlockedLearningVersion], self._request("GET", self._loop_path(workspace_id, bundle_id) + "/blocked-versions"))

    def unblock_learning_version(self, workspace_id: str, bundle_id: str, digest: str) -> None:
        self._request("DELETE", self._loop_path(workspace_id, bundle_id) + f"/blocked-versions/{self._part(digest)}", _optional_key=True)

    def get_learning_usage(self, workspace_id: str, bundle_id: str) -> LearningUsage:
        return cast(LearningUsage, self._request("GET", self._loop_path(workspace_id, bundle_id) + "/usage"))

    def rollback_learning_round(self, workspace_id: str, bundle_id: str, body: LearningRollback, key: str | None = None) -> LearningLoop:
        return cast(LearningLoop, self._request("POST", self._loop_path(workspace_id, bundle_id) + "/rollback", body, key, _optional_key=True))

    def get_model_provider(self, workspace_id: str) -> ModelProvider:
        return cast(ModelProvider, self._request("GET", self._workspace(workspace_id) + "/model-provider"))

    def set_model_provider(self, workspace_id: str, body: ModelProviderRequest) -> ModelProvider:
        return cast(ModelProvider, self._request("PUT", self._workspace(workspace_id) + "/model-provider", body, _optional_key=True))

    def _connection(self, workspace_id: str, connection_id: str) -> str:
        return self._workspace(workspace_id) + "/connections/" + self._part(connection_id)

    def create_connection_credential(
        self, workspace_id: str, connection_id: str, kind: ConnectionCredentialKind, key: str
    ) -> ConnectionCredential:
        return cast(ConnectionCredential, self._request("POST", self._connection(workspace_id, connection_id) + "/credentials", {"kind": kind}, key))

    def revoke_connection(self, workspace_id: str, connection_id: str, key: str) -> Connection:
        return cast(Connection, self._request("POST", self._connection(workspace_id, connection_id) + "/revoke", {}, key))

    def revoke_connection_credential(self, workspace_id: str, connection_id: str, credential_id: str, key: str) -> None:
        self._request("POST", self._connection(workspace_id, connection_id) + "/credentials/" + self._part(credential_id) + "/revoke", {}, key)

    def report_delivery_receipt(
        self, workspace_id: str, connection_id: str, receipt: DeliveryReceiptRequest
    ) -> DeliveryReceipt:
        return cast(DeliveryReceipt, self._request("POST", self._connection(workspace_id, connection_id) + "/receipts", receipt, receipt["eventId"]))

    def list_delivery_receipts(
        self, workspace_id: str, connection_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[DeliveryReceipt]:
        return cast(Page[DeliveryReceipt], self._request("GET", self._connection(workspace_id, connection_id) + "/receipts" + self._listing(cursor, limit)))

    def list_connection_observations(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> ConnectionObservationPage:
        return cast(ConnectionObservationPage, self._request("GET", self._workspace(workspace_id) + "/connection-observations" + self._listing(cursor, limit)))

    def get_operation(self, workspace_id: str, operation_id: str, *, operation_path: str | None = None) -> Operation:
        return cast(
            Operation,
            self._request("GET", self._workspace(workspace_id) + "/operations/" + self._part(operation_id)
                          + self._query(operationPath=operation_path)),
        )

    def close_operation(self, workspace_id: str, operation_id: str, *, operation_path: str | None = None) -> Operation:
        body = {"operationPath": operation_path} if operation_path is not None else {}
        return cast(
            Operation,
            self._request("POST", self._workspace(workspace_id) + "/operations/" + self._part(operation_id) + "/close", body, operation_id),
        )

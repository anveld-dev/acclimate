from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import json
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Literal
from .types import *
from .delivery import (
    PreparedDelivery,
    _resolve_and_cache_with_binding,
    _stage_delivery,
)
from .receipts import DeliveryReporter
from .errors import AcclimateError, ApiError, TransportError, UsageError


@dataclass(frozen=True)
class HttpRequest:
    """An outbound HTTP request passed to a custom ``AcclimateClient`` transport.

    Custom transports must not follow HTTP redirects (so ``Authorization`` headers
    are never forwarded to another host) and should stop reading once
    ``max_response_bytes`` is exceeded.
    """

    method: str
    url: str
    headers: Mapping[str, str]
    body: bytes | None
    timeout: float
    max_response_bytes: int


@dataclass(frozen=True)
class HttpResponse:
    """A raw HTTP response returned by a custom ``AcclimateClient`` transport."""

    status: int
    headers: Mapping[str, str]
    body: bytes


# Custom transports must not follow redirects and should enforce request.max_response_bytes.
HttpTransport = Callable[[HttpRequest], HttpResponse]


def _header(headers: Mapping[str, str], name: str, default: str | None = None) -> str | None:
    direct = headers.get(name)
    if direct is not None:
        return direct
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return default


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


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
        u = urllib.parse.urlsplit(base_url)
        if (
            u.scheme not in ("http", "https")
            or not u.hostname
            or u.username
            or u.password
            or u.query
            or u.fragment
            or not token
        ):
            raise UsageError(
                "base_url and token are required; base_url must be an HTTP(S) URL without credentials, query or fragment",
                "token" if not token else "base_url",
            )
        if not scope and not connection_id:
            raise UsageError("scope is required when there is no connection_id", "scope")
        if (
            not isinstance(retries, int)
            or not 0 <= retries <= 3
            or not 0 < timeout <= 120
            or not 1 <= max_payload_bytes <= 2097152
            or type(max_json_response_bytes) is not int
            or not 1 <= max_json_response_bytes <= 8388608
        ):
            raise UsageError("invalid retries, timeout or payload limit", "retries")
        if connection_id is not None and (
            not isinstance(connection_id, str)
            or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", connection_id)
        ):
            raise UsageError("connection_id must be a UUID", "connection_id")
        self.connection_id = connection_id.lower() if connection_id is not None else None
        self._session_token = session_token
        self.base_url, self.scope, self._token = base_url.rstrip("/"), scope or self.connection_id, token
        self.retries, self.timeout, self.max_payload_bytes = (
            retries,
            timeout,
            max_payload_bytes,
        )
        self._opener = urllib.request.build_opener(_NoRedirect())
        self._transport = transport
        self.max_json_response_bytes = max_json_response_bytes

    def _send_urllib(self, request: HttpRequest, *, raw: bool) -> HttpResponse:
        req = urllib.request.Request(
            request.url, data=request.body, headers=dict(request.headers), method=request.method
        )
        try:
            response = self._opener.open(req, timeout=request.timeout)
        except urllib.error.HTTPError as e:
            response = e
        with response:
            status = response.status
            limit = self.max_payload_bytes if raw and status < 300 else self.max_json_response_bytes
            content = response.read(limit + 1)
            return HttpResponse(status=status, headers=dict(response.headers.items()), body=content)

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
    ) -> PreparedDelivery:
        """Resolve and stage verified content for one job. Use as a context manager or call cleanup.

        Each channel job confirms its release online. For an exact version, pass
        ``offline={"pinned_version_id": version_id}`` to permit verified cache fallback
        after a transport failure or HTTP 502, 503 or 504.
        """
        if cache_dir is None:
            cache_dir = Path.home().resolve() / ".cache" / "acclimate" / "python"
        version, bound = _resolve_and_cache_with_binding(
            self, workspace_id, bundle_id, channel=channel, version_id=version_id,
            cache_dir=str(cache_dir),
            offline=offline,
            max_cache_bytes=max_cache_bytes, reporter=reporter,
        )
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
        _retained: bool = False,
        _optional_key: bool = False,
    ):
        mutation = method != "GET"
        if mutation and not (_optional_key and key is None) and (
            not isinstance(key, str) or not re.fullmatch(r"[\x20-\x7e]{1,128}", key)
        ):
            raise UsageError(
                "mutations require a printable ASCII idempotency key (1..128 characters)", "key"
            )
        data = _body_bytes if _body_bytes is not None else (
            json.dumps(
                body, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
            if body is not None
            else None
        )
        headers = {"Authorization": "Bearer " + self._token} if auth else {}
        if auth and self._session_token:
            headers["X-Acclimate-Session"] = self._session_token
        if data is not None:
            headers["Content-Type"] = _content_type
        if key is not None:
            headers["Idempotency-Key"] = key
        if etag:
            headers["If-None-Match"] = etag
        if delivery and self.connection_id is not None:
            headers["X-Acclimate-Connection-Id"] = self.connection_id
        if _retained:
            headers["X-Acclimate-Durable-Operation"] = "true"
        retries = self.retries if mutation and key else 0
        for attempt in range(retries + 1):
            request = HttpRequest(
                method=method,
                url=self.base_url + path,
                headers=headers,
                body=data,
                timeout=self.timeout,
                max_response_bytes=self.max_payload_bytes if raw else self.max_json_response_bytes,
            )
            try:
                if self._transport is not None:
                    try:
                        response = self._transport(request)
                    except AcclimateError:
                        raise
                    except Exception as e:
                        raise TransportError(
                            f"Could not reach the Acclimate service at {self.base_url}. "
                            "Check that the service is running and reachable from this machine.",
                            self.base_url,
                        ) from e
                else:
                    response = self._send_urllib(request, raw=raw)
                status = response.status
                limit = self.max_payload_bytes if raw and status < 300 else self.max_json_response_bytes
                content = response.body
                if len(content) > limit:
                    raise ApiError(
                        413,
                        "payload_too_large" if raw else "response_too_large",
                        "Response exceeds configured limit",
                    )
                if status == 304:
                    return None, _header(response.headers, "ETag"), True
                if not 200 <= status < 300:
                    try:
                        error = json.loads(content).get("error", {})
                    except (ValueError, AttributeError):
                        error = {}
                    if not isinstance(error, dict):
                        error = {}
                    if mutation and status >= 500 and attempt < retries:
                        continue
                    raise ApiError(
                        status,
                        error.get("code", "http_error"),
                        error.get("message", f"HTTP {status}"),
                        error.get(
                            "requestId", _header(response.headers, "X-Request-Id", "") or ""
                        ),
                        error.get("details"),
                    )
                if raw:
                    return content
                if not auth:
                    return content.decode("utf-8")
                if status == 204:
                    return None
                value = json.loads(content)
                return (
                    (value, _header(response.headers, "ETag"), False)
                    if channel_resolution
                    else value
                )
            except (
                TransportError,
                urllib.error.URLError,
                TimeoutError,
                socket.timeout,
                ConnectionError,
                OSError,
            ) as e:
                if attempt == retries:
                    if isinstance(e, TransportError):
                        raise
                    raise TransportError(
                        f"Could not reach the Acclimate service at {self.base_url}. "
                        "Check that the service is running and reachable from this machine.",
                        self.base_url,
                    ) from e

    @staticmethod
    def _part(value: str) -> str:
        if not isinstance(value, str) or not value or value in (".", ".."):
            raise UsageError("path identifiers must be nonempty and not dot segments", "path")
        return urllib.parse.quote(value, safe="")

    def _base(self, p: str, b: str | None = None) -> str:
        path = "/v1/workspaces/" + self._part(p) + "/bundles"
        return path if b is None else path + "/" + self._part(b)

    def health(self) -> str:
        return self._request("GET", "/health", auth=False)

    def _workspace(self, workspace_id: str) -> str:
        return "/v1/workspaces/" + self._part(workspace_id)

    def list_workspaces(self, *, cursor: str | None = None, limit: int = 50) -> Page[Workspace]:
        return self._request("GET", "/v1/workspaces" + self._listing(cursor, limit))

    def list_bundles(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> Page[Bundle]:
        return self._request("GET", self._base(workspace_id) + self._listing(cursor, limit))

    def list_channels(
        self, workspace_id: str, bundle_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[Channel]:
        return self._request(
            "GET", self._base(workspace_id, bundle_id) + "/channels" + self._listing(cursor, limit)
        )

    def create_bundle_setup(self, workspace_id: str, request: BundleSetupRequest, key: str) -> BundleSetup:
        """Create a bundle, its first version and its first release on ``channel`` in one write."""
        return self._request("POST", self._workspace(workspace_id) + "/bundle-setups", request, key)

    def create_bundle(
        self, workspace_id: str, request: CreateBundleRequest, key: str
    ) -> Bundle:
        return self._request("POST", self._base(workspace_id), request, key)

    def create_version(
        self, workspace_id: str, bundle_id: str, request: CreateVersionRequest, key: str
    ) -> VersionMetadata:
        return self._request(
            "POST", self._base(workspace_id, bundle_id) + "/versions", request, key
        )

    def get_version(
        self, workspace_id: str, bundle_id: str, version_id: str
    ) -> VersionMetadata:
        return self._request(
            "GET",
            self._base(workspace_id, bundle_id) + "/versions/" + self._part(version_id),
            delivery=True,
        )

    def get_payload(self, workspace_id: str, bundle_id: str, version_id: str) -> bytes:
        return self._request(
            "GET",
            self._base(workspace_id, bundle_id)
            + "/versions/"
            + self._part(version_id)
            + "/payload",
            raw=True,
            delivery=True,
        )

    def resolve_channel(
        self, workspace_id: str, bundle_id: str, channel: str, *, etag: str | None = None
    ) -> tuple[ChannelResolution | None, str | None, bool]:
        return self._request(
            "GET",
            self._base(workspace_id, bundle_id) + "/channels/" + self._part(channel),
            etag=etag,
            channel_resolution=True,
            delivery=True,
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
        query = {"limit": str(limit)}
        if before_revision is not None:
            query["beforeRevision"] = before_revision
        return self._request(
            "GET", self._base(workspace_id, bundle_id) + "/channels/" + self._part(channel)
            + "/releases?" + urllib.parse.urlencode(query),
        )

    def create_release(
        self,
        workspace_id: str,
        bundle_id: str,
        channel: str,
        request: CreateReleaseRequest,
        key: str,
    ) -> Release:
        return self._request(
            "POST",
            self._base(workspace_id, bundle_id)
            + "/channels/"
            + self._part(channel)
            + "/releases",
            request,
            key,
        )

    def create_connection(self, workspace_id: str, request: CreateConnectionRequest, key: str) -> Connection:
        return self._request("POST", "/v1/workspaces/" + self._part(workspace_id) + "/connections", request, key)

    def list_connections(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> Page[Connection]:
        query = {"limit": str(limit)}
        if cursor is not None:
            query["cursor"] = cursor
        return self._request("GET", "/v1/workspaces/" + self._part(workspace_id) + "/connections?" + urllib.parse.urlencode(query))

    def _loop_path(self, workspace_id: str, bundle_id: str) -> str:
        return self._base(workspace_id, bundle_id) + "/learning"

    @staticmethod
    def _learning_query(**options: str | int | None) -> str:
        query = urllib.parse.urlencode({k: v for k, v in options.items() if v is not None})
        return "?" + query if query else ""

    def enroll_learning_loop(self, workspace_id: str, bundle_id: str, body: LearningLoopRequest,
                             key: str | None = None) -> LearningLoop:
        return self._request("PUT", self._loop_path(workspace_id, bundle_id), body, key, _optional_key=True)

    def get_learning_loop(self, workspace_id: str, bundle_id: str) -> LearningLoop:
        return self._request("GET", self._loop_path(workspace_id, bundle_id))

    def pause_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/pause", key=key, _optional_key=True)

    def resume_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/resume", key=key, _optional_key=True)

    def stop_learning_loop(self, workspace_id: str, bundle_id: str, key: str | None = None) -> LearningLoop:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/stop", key=key, _optional_key=True)

    def list_learning_rounds(self, workspace_id: str, bundle_id: str, *,
                             before: int | None = None, limit: int | None = None) -> LearningRoundPage:
        path = self._loop_path(workspace_id, bundle_id) + "/rounds"
        return self._request("GET", path + self._learning_query(before=before, limit=limit))

    def get_learning_round(self, workspace_id: str, bundle_id: str, round_id: str, *,
                           evaluation: str | None = None) -> LearningRound:
        path = self._loop_path(workspace_id, bundle_id) + "/rounds/" + self._part(round_id)
        return self._request("GET", path + self._learning_query(evaluation=evaluation))

    def get_learning_memory(self, workspace_id: str, bundle_id: str, *,
                            revision: int | None = None) -> LearningMemory:
        """Read the latest optimizer memory or the exact revision requested."""
        path = self._loop_path(workspace_id, bundle_id) + "/memory"
        return self._request("GET", path + self._learning_query(revision=revision))

    def start_learning_loop(self, workspace_id: str, bundle_id: str) -> LearningLoop:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/start", _optional_key=True)

    def list_learning_tasks(self, workspace_id: str, bundle_id: str, *, after: str | None = None, limit: int | None = None, split: str | None = None, source: str | None = None, admission: str | None = None, flagged: bool | None = None, confirmed: bool | None = None) -> LearningTaskPage:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + "/tasks" + self._learning_query(after=after, limit=limit, split=split, source=source, admission=admission, flagged=None if flagged is None else str(flagged).lower(), confirmed=None if confirmed is None else str(confirmed).lower()))

    def create_learning_task(self, workspace_id: str, bundle_id: str, body: LearningTaskRequest) -> LearningTaskReceipt:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks", body, _optional_key=True)

    def edit_learning_task(self, workspace_id: str, bundle_id: str, id: str, body: LearningTaskEdit) -> LearningTaskRevision:
        return self._request("PATCH", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}", body, _optional_key=True)

    def confirm_learning_tasks(self, workspace_id: str, bundle_id: str, task_ids: list[str]) -> LearningTaskConfirmation:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/confirm", {"taskIds": task_ids}, _optional_key=True)

    def recheck_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTaskRecheck:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}/recheck", _optional_key=True)

    def recheck_learning_tasks(self, workspace_id: str, bundle_id: str, task_ids: list[str] | None = None) -> dict[str, list[str]]:
        body = {"taskIds": task_ids} if task_ids else {}
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/recheck", body, _optional_key=True)

    def list_learning_imports(self, workspace_id: str, bundle_id: str) -> dict[str, list[LearningImportSummary]]:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + "/tasks/imports")

    def retire_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTaskRevision:
        return self._request("DELETE", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}", _optional_key=True)

    def export_held_out_tasks(self, workspace_id: str, bundle_id: str) -> LearningTaskPage:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + "/held-out-tasks/export")

    def try_learning_task(self, workspace_id: str, bundle_id: str, id: str) -> LearningTrialReceipt:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + f"/tasks/{self._part(id)}/try", _optional_key=True)

    def get_learning_trial(self, workspace_id: str, bundle_id: str, id: str) -> LearningTrial:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + f"/trials/{self._part(id)}")

    def get_learning_import(self, workspace_id: str, bundle_id: str, id: str) -> LearningImport:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + f"/tasks/imports/{self._part(id)}")

    def import_learning_tasks(self, workspace_id: str, bundle_id: str, data: bytes, content_type: str, filename: str | None = None) -> LearningImport:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/tasks/import" + self._learning_query(filename=filename), _body_bytes=data, _content_type=content_type, _optional_key=True)

    def list_blocked_learning_versions(self, workspace_id: str, bundle_id: str) -> list[BlockedLearningVersion]:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + "/blocked-versions")

    def unblock_learning_version(self, workspace_id: str, bundle_id: str, digest: str) -> None:
        self._request("DELETE", self._loop_path(workspace_id, bundle_id) + f"/blocked-versions/{self._part(digest)}", _optional_key=True)

    def get_learning_usage(self, workspace_id: str, bundle_id: str) -> LearningUsage:
        return self._request("GET", self._loop_path(workspace_id, bundle_id) + "/usage")

    def rollback_learning_round(self, workspace_id: str, bundle_id: str, body: LearningRollback) -> LearningLoop:
        return self._request("POST", self._loop_path(workspace_id, bundle_id) + "/rollback", body, _optional_key=True)

    def get_model_provider(self, workspace_id: str) -> ModelProvider:
        return self._request("GET", self._workspace(workspace_id) + "/model-provider")

    def set_model_provider(self, workspace_id: str, body: ModelProviderRequest) -> ModelProvider:
        return self._request("PUT", self._workspace(workspace_id) + "/model-provider", body, _optional_key=True)

    def _connection(self, workspace_id: str, connection_id: str) -> str:
        return "/v1/workspaces/" + self._part(workspace_id) + "/connections/" + self._part(connection_id)

    def create_connection_credential(
        self, workspace_id: str, connection_id: str, kind: ConnectionCredentialKind, key: str
    ) -> ConnectionCredential:
        return self._request("POST", self._connection(workspace_id, connection_id) + "/credentials", {"kind": kind}, key)

    def revoke_connection(self, workspace_id: str, connection_id: str, key: str) -> Connection:
        return self._request("POST", self._connection(workspace_id, connection_id) + "/revoke", {}, key)

    def revoke_connection_credential(self, workspace_id: str, connection_id: str, credential_id: str, key: str) -> None:
        self._request("POST", self._connection(workspace_id, connection_id) + "/credentials/" + self._part(credential_id) + "/revoke", {}, key)

    def report_delivery_receipt(
        self, workspace_id: str, connection_id: str, receipt: DeliveryReceiptRequest
    ) -> DeliveryReceipt:
        return self._request("POST", self._connection(workspace_id, connection_id) + "/receipts", receipt, receipt["eventId"])

    def list_delivery_receipts(
        self, workspace_id: str, connection_id: str, *, cursor: str | None = None, limit: int = 50
    ) -> Page[DeliveryReceipt]:
        query = {"limit": str(limit)}
        if cursor is not None:
            query["cursor"] = cursor
        return self._request("GET", self._connection(workspace_id, connection_id) + "/receipts?" + urllib.parse.urlencode(query))

    def _listing(self, cursor=None, limit=50):
        query = {"limit": str(limit)}
        if cursor is not None:
            query["cursor"] = cursor
        return "?" + urllib.parse.urlencode(query)

    def list_connection_observations(self, workspace_id: str, *, cursor: str | None = None, limit: int = 50) -> ConnectionObservationPage:
        return self._request("GET", "/v1/workspaces/" + self._part(workspace_id) + "/connection-observations" + self._listing(cursor, limit))

    def get_operation(self, workspace_id: str, operation_id: str, *, operation_path: str | None = None) -> Operation:
        query = "?" + urllib.parse.urlencode({"operationPath": operation_path}) if operation_path is not None else ""
        return self._request("GET", "/v1/workspaces/" + self._part(workspace_id) + "/operations/" + self._part(operation_id) + query)

    def close_operation(self, workspace_id: str, operation_id: str, *, operation_path: str) -> Operation:
        return self._request("POST", "/v1/workspaces/" + self._part(workspace_id) + "/operations/" + self._part(operation_id) + "/close", {"operationPath": operation_path}, operation_id)

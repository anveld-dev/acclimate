"""Resolve and stage channel versions by bundle name."""

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import threading
from typing import Any, Self, cast
from uuid import uuid4

from .client import AcclimateClient, HttpTransport, _default_cache_dir, _token_scope
from .delivery import (
    PreparedDelivery,
    _instructions,
    _resolve_and_cache_with_binding,
    _stage_delivery,
    system_prompt,
    validate_payload,
)
from .errors import UsageError
from .receipts import BoundDeliveryReporter, DeliveryReporter, lookup_delivery_binding
from .types import (
    BundlePayload,
    DeliveryReceiptRequest,
    OfflinePolicy,
    ReleaseResult,
    VerifiedVersion,
)


def payload_digest(payload: BundlePayload) -> str:
    """The digest the service stores: SHA-256 of the payload's compact JSON, fields in schema order, and a newline."""
    canonical = {
        "schemaVersion": payload["schemaVersion"],
        "files": [{"path": f["path"], "kind": f["kind"], "text": f["text"]} for f in payload["files"]],
    }
    data = json.dumps(canonical, ensure_ascii=False, separators=(",", ":")) + "\n"
    return "sha256:" + hashlib.sha256(data.encode()).hexdigest()


def _reason(reason: str) -> str:
    if not isinstance(reason, str) or not reason.strip():
        raise UsageError("reason is required. It is recorded with the release.", "reason")
    return reason


def _bundle_ids_named(client: AcclimateClient, workspace: str, name: str) -> list[str]:
    """IDs of the bundles named ``name``. Stops at two, enough to tell a unique name from a shared one."""
    matches: list[str] = []
    cursor = None
    while True:
        page = client.list_bundles(workspace, cursor=cursor, limit=100)
        matches += [bundle["id"] for bundle in page["items"] if bundle["name"] == name]
        cursor = page["nextCursor"]
        if len(matches) > 1 or cursor is None:
            return matches


def find_bundle_id(client: AcclimateClient, workspace: str, name: str) -> str:
    """The ID of the one bundle named ``name``. Raises ``UsageError`` when none or several share it."""
    matches = _bundle_ids_named(client, workspace, name)
    if len(matches) > 1:
        raise UsageError(
            f"More than one bundle is named {name!r} in workspace {workspace!r}. Use a unique bundle name.",
            "bundle",
        )
    if not matches:
        raise UsageError(f"No bundle named {name!r} in workspace {workspace!r}.", "bundle")
    return matches[0]


def _setting(value: str | None, name: str) -> str:
    value = os.getenv(name) if value is None else value
    if not value:
        raise UsageError(f"Set {name}.", name)
    return value


class Acclimate:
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
        url = _setting(url, "ACCLIMATE_URL")
        workspace = _setting(workspace, "ACCLIMATE_WORKSPACE")
        token = _setting(token, "ACCLIMATE_TOKEN")
        resolved_scope = (
            scope if scope is not None else (None if connection_id is not None else _token_scope(token))
        )
        self.client = AcclimateClient(
            url,
            token,
            resolved_scope,
            connection_id=connection_id,
            transport=transport,
        )
        self.workspace = workspace
        self.cache_dir = Path(cache_dir) if cache_dir is not None else _default_cache_dir()

    @classmethod
    def from_env(
        cls,
        *,
        cache_dir: str | Path | None = None,
        scope: str | None = None,
        connection_id: str | None = None,
        transport: HttpTransport | None = None,
    ) -> "Acclimate":
        """Read ACCLIMATE_URL, ACCLIMATE_WORKSPACE and ACCLIMATE_TOKEN."""
        return cls(
            cache_dir=cache_dir,
            scope=scope,
            connection_id=connection_id,
            transport=transport,
        )

    def _bundle_id(self, name: str) -> str:
        return find_bundle_id(self.client, self.workspace, name)

    def release(self, bundle: str, payload: BundlePayload, *, channel: str = "stable",
                reason: str) -> ReleaseResult:
        """Upload ``payload`` as a new version of the named bundle and release it on ``channel``.

        A payload identical to the channel's current version changes nothing and returns it. A
        channel that moved during the call raises ``ApiError`` with code ``revision_conflict``.
        """
        _reason(reason)
        validate_payload(payload)
        bundle_id = self._bundle_id(bundle)
        current = self.client.inspect_source(self.workspace, bundle_id, channel)
        if current and current["version"]["digest"] == payload_digest(payload):
            return {"bundleId": bundle_id, "channel": channel, "revision": current["revision"],
                    "version": current["version"], "changed": False}
        version = self.client.create_version(
            self.workspace, bundle_id,
            {"parentVersionId": current["version"]["id"] if current else None, "payload": payload},
            str(uuid4()),
        )
        release = self.client.create_release(
            self.workspace, bundle_id, channel,
            {"versionId": version["id"], "expectedRevision": current["revision"] if current else "0",
             "unevaluatedReason": reason},
            str(uuid4()),
        )
        return {"bundleId": bundle_id, "channel": channel, "revision": release["revision"],
                "version": release["version"], "changed": True}

    def rollback(self, bundle: str, *, channel: str = "stable", reason: str) -> ReleaseResult:
        """Release the version the channel served before its latest release."""
        _reason(reason)
        bundle_id = self._bundle_id(bundle)
        items = self.client.list_releases(self.workspace, bundle_id, channel, limit=1)["items"]
        if not items:
            raise UsageError("The channel has no earlier version to roll back to.", "channel")
        latest = items[0]
        previous_version_id = latest["previousVersionId"]
        if not previous_version_id:
            raise UsageError("The channel has no earlier version to roll back to.", "channel")
        release = self.client.create_release(
            self.workspace, bundle_id, channel,
            {"versionId": previous_version_id, "expectedRevision": latest["revision"],
             "unevaluatedReason": reason},
            str(uuid4()),
        )
        return {"bundleId": bundle_id, "channel": channel, "revision": release["revision"],
                "version": release["version"], "changed": True}

    def job(
        self,
        bundle: str,
        *,
        channel: str | None = None,
        version_id: str | None = None,
        reporter: DeliveryReporter | None = None,
        offline: OfflinePolicy | None = None,
        max_cache_bytes: int = 20 * 1024 * 1024,
    ) -> "Job":
        """Pin a verified channel version or exact version for one production job."""
        if channel is not None and version_id is not None:
            raise UsageError("Select exactly one channel or version_id", "selection")
        selected_channel = "stable" if channel is None and version_id is None else channel
        bundle_id = self._bundle_id(bundle)
        version, bound = _resolve_and_cache_with_binding(
            self.client,
            self.workspace,
            bundle_id,
            channel=selected_channel,
            version_id=version_id,
            cache_dir=str(self.cache_dir),
            offline=offline,
            max_cache_bytes=max_cache_bytes,
            reporter=reporter,
        )
        return Job(version, binding=bound)


class Job:
    def __init__(self, version: VerifiedVersion, *, binding: Any = None):
        self._binding = binding if binding is not None else lookup_delivery_binding(version)
        self._version = deepcopy(version)
        self._started = False
        self._started_receipt: DeliveryReceiptRequest | None = None
        self._start_lock = threading.Lock()

    @property
    def version(self) -> VerifiedVersion:
        return deepcopy(self._version)

    @property
    def instructions(self) -> str:
        """The instruction files' text only. ``system_prompt`` is the whole bundle as the loop sends it."""
        return _instructions(self._version["payload"])

    @property
    def system_prompt(self) -> str:
        """The full bundle rendered as the system prompt the learning loop scores."""
        return system_prompt(self._version["payload"])

    def report_started(self) -> DeliveryReceiptRequest | None:
        """Queue this job's start once and return a copy of its exact audit receipt."""
        binding = self._binding
        if binding is None:
            return None
        if isinstance(binding, BoundDeliveryReporter):
            return binding.report_started_once()
        with self._start_lock:
            if not self._started:
                self._started = True
                try:
                    receipt = binding.report_started()
                    if isinstance(receipt, dict):
                        self._started_receipt = cast(DeliveryReceiptRequest, dict(receipt))
                except Exception:
                    pass
            return (
                cast(DeliveryReceiptRequest, dict(self._started_receipt))
                if self._started_receipt is not None
                else None
            )

    def cleanup(self) -> None:
        return None

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()

    def prepare(self, destination: str | Path | None = None) -> PreparedDelivery:
        """Stage the pinned payload using the SDK's delivery context manager."""
        return _stage_delivery(self.version, destination, binding=self._binding)

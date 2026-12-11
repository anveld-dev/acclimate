"""Resolve and stage channel versions by bundle name."""

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
from typing import Any, Self
from uuid import uuid4

from .client import AcclimateClient, HttpTransport, _default_cache_dir, _token_scope
from .delivery import (
    DeliveryError,
    PreparedDelivery,
    _ReceiptHooks,
    _bundle_name_key,
    _check_reporter_scope,
    _fallback,
    _instructions,
    _pins_version,
    _recall_bundle_name,
    _remember_bundle_name,
    _resolve_and_cache_with_binding,
    _stage_delivery,
    system_prompt,
    validate_payload,
)
from .errors import ApiError, TransportError, UsageError
from .receipts import DeliveryReporter, lookup_delivery_binding
from .types import (
    BundlePayload,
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
        """Pin a verified channel version or exact version for one production job.

        Pass ``offline={"pinned_version_id": version_id}`` with the same ``version_id`` to run the
        cached version when the service is unreachable. The bundle is then found by the ID an
        earlier job recorded in the same cache directory.
        """
        if channel is not None and version_id is not None:
            raise UsageError("Select exactly one channel or version_id", "selection")
        selected_channel = "stable" if channel is None and version_id is None else channel
        # Before the bundle lookup too, so a mismatched reporter is refused before any request.
        _check_reporter_scope(reporter, self.client, self.workspace)
        cache_dir = str(self.cache_dir)
        found_online = True
        try:
            bundle_id = self._bundle_id(bundle)
        except (TransportError, ApiError) as error:
            # The same rule as the version's own fallback: an outage, and the pinned version only.
            if not _fallback(error) or not _pins_version(offline, version_id):
                raise
            cached = _recall_bundle_name(self.client, cache_dir, self.workspace, bundle)
            if cached is None:
                raise DeliveryError("cache_miss", "Bundle name is not cached") from error
            bundle_id = cached
            found_online = False
        version, bound = _resolve_and_cache_with_binding(
            self.client,
            self.workspace,
            bundle_id,
            channel=selected_channel,
            version_id=version_id,
            cache_dir=cache_dir,
            offline=offline,
            max_cache_bytes=max_cache_bytes,
            reporter=reporter,
            keep=(_bundle_name_key(self.client, self.workspace, bundle),),
        )
        # Recorded only after the service named the bundle and its version is in the cache.
        if found_online:
            _remember_bundle_name(self.client, cache_dir, self.workspace, bundle, bundle_id)
        return Job(version, binding=bound)


class Job(_ReceiptHooks):
    def __init__(self, version: VerifiedVersion, *, binding: Any = None):
        self._bind_receipts(binding if binding is not None else lookup_delivery_binding(version))
        self._version = deepcopy(version)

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

    def cleanup(self) -> None:
        return None

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()

    def prepare(self, destination: str | Path | None = None) -> PreparedDelivery:
        """Stage the pinned payload using the SDK's delivery context manager."""
        # One `prepared` receipt per job, however often it is staged or handed to an integration.
        return _stage_delivery(
            self.version, destination, binding=self._binding, on_prepared=self._notify_prepared
        )

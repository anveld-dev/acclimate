"""Optional memory-only reporting with a bounded, lazy daemon worker."""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from datetime import datetime, timezone
import math
from threading import Condition, Lock, Thread
import time
from typing import Any, Literal, Protocol
import uuid
import weakref

from .errors import UsageError
from .types import DeliveryReceiptRequest, VerifiedVersion

ReceiptStage = Literal["resolved", "downloaded", "verified", "prepared", "started"]
ReceiptSource = Literal["network", "cache", "offline"]


class _WeakRefDict(dict[str, Any]):
    """Plain dict subclass that supports weak references for lifetime-scoped bindings."""

    __slots__ = ("__weakref__",)


_BINDINGS_LOCK = Lock()
_BINDINGS: dict[int, tuple[weakref.ref[Any], Any]] = {}


class ReceiptClient(Protocol):
    def report_delivery_receipt(
        self, workspace_id: str, connection_id: str, receipt: DeliveryReceiptRequest
    ) -> Any: ...


def _drop_delivery_binding(key: int, ref: weakref.ref[Any]) -> None:
    with _BINDINGS_LOCK:
        entry = _BINDINGS.get(key)
        if entry is not None and entry[0] is ref:
            _BINDINGS.pop(key, None)


def register_delivery_binding(version: VerifiedVersion, binding: Any) -> VerifiedVersion:
    """Associate a reporter binding with a ``VerifiedVersion`` for the version's lifetime."""
    tracked: VerifiedVersion = (
        version if isinstance(version, _WeakRefDict) else _WeakRefDict(version)  # type: ignore[assignment]
    )
    key = id(tracked)

    def _on_finalize(dead: weakref.ref[Any], k: int = key) -> None:
        _drop_delivery_binding(k, dead)

    ref = weakref.ref(tracked, _on_finalize)
    with _BINDINGS_LOCK:
        _BINDINGS[key] = (ref, binding)
    return tracked


def lookup_delivery_binding(version: VerifiedVersion) -> Any | None:
    """Return the external reporter binding registered for this exact ``VerifiedVersion`` object."""
    key = id(version)
    with _BINDINGS_LOCK:
        entry = _BINDINGS.get(key)
        if entry is None or entry[0]() is not version:
            return None
        return entry[1]


def _timestamp(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat().replace("+00:00", "Z")


def _deadline(timeout: float) -> float:
    if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or not 0 <= timeout <= 30:
        raise UsageError("timeout must be between 0 and 30 seconds")
    return time.monotonic() + timeout


class DeliveryReporter:
    client: ReceiptClient
    workspace_id: str
    connection_id: str
    max_queue: int
    clock: Callable[[], float]
    _ready: deque[tuple[float, DeliveryReceiptRequest]]
    _failed: deque[tuple[float, DeliveryReceiptRequest]]
    _condition: Condition
    _worker: Thread | None
    _active: bool
    _active_id: str | None
    _closed: bool

    def __init__(
        self,
        client: ReceiptClient,
        workspace_id: str,
        connection_id: str,
        *,
        max_queue: int = 100,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if type(max_queue) is not int or not 1 <= max_queue <= 1000:
            raise UsageError("max_queue must be 1..1000")
        self.client, self.workspace_id, self.connection_id = client, workspace_id, connection_id
        self.max_queue, self.clock = max_queue, clock
        self._ready, self._failed = deque(), deque()
        self._condition = Condition()
        self._worker = None
        self._active = False
        self._active_id = None
        self._closed = False

    def check_delivery_scope(self, workspace_id: str, connection_id: str | None = None) -> None:
        """Raise ``UsageError`` when this reporter cannot report a delivery from this scope.

        Called before a delivery resolves anything. ``connection_id`` is the reading client's;
        a client without one is checked by workspace only, as in TypeScript.
        """
        if workspace_id != self.workspace_id:
            raise UsageError(
                f"This receipt reporter is for workspace {self.workspace_id}, but the delivery reads "
                f"workspace {workspace_id}. Create the reporter with the delivery's workspace_id.",
                "reporter",
            )
        if connection_id is not None and connection_id.lower() != str(self.connection_id).lower():
            raise UsageError(
                f"This receipt reporter is for connection {self.connection_id}, but the client delivers "
                f"for connection {connection_id}. Create the reporter with the client's connection_id.",
                "reporter",
            )

    def bind(
        self, bundle_id: str, version: VerifiedVersion | dict[str, Any], source: ReceiptSource
    ) -> BoundDeliveryReporter:
        if source not in ("network", "cache", "offline"):
            raise UsageError("invalid receipt source")
        metadata = version.get("version") if isinstance(version, dict) else None
        if not isinstance(metadata, dict):
            raise UsageError("version must be a verified version")
        # A receipt must describe delivery in this reporter's scope, as in TypeScript.
        connection = version.get("connection")
        if ("bundleId" in metadata and metadata["bundleId"] != bundle_id) or (
            isinstance(connection, dict)
            and (
                connection.get("workspaceId") != self.workspace_id
                or str(connection.get("connectionId", "")).lower() != str(self.connection_id).lower()
            )
        ):
            raise UsageError("Delivery scope must match reporter scope")
        return BoundDeliveryReporter(self, bundle_id, version, source)

    def _expire(self) -> None:
        now = self.clock()
        self._ready = deque((t, r) for t, r in self._ready if now - t < 86400)
        self._failed = deque((t, r) for t, r in self._failed if now - t < 86400)

    def _start(self) -> None:
        if self._worker is None and self._ready:
            self._worker = Thread(target=self._run, name="acclimate-receipts", daemon=True)
            self._worker.start()
        self._condition.notify_all()

    def _enqueue(self, receipt: DeliveryReceiptRequest) -> bool:
        with self._condition:
            if self._closed:
                return False
            self._expire()
            event_id = receipt.get("eventId")
            if event_id is not None and (
                event_id == self._active_id
                or any(r.get("eventId") == event_id for _, r in self._ready)
                or any(r.get("eventId") == event_id for _, r in self._failed)
            ):
                return False
            if len(self._ready) + len(self._failed) + int(self._active) >= self.max_queue:
                return False
            self._ready.append((self.clock(), receipt.copy()))
            self._start()
            return True

    def _run(self) -> None:
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._closed or bool(self._ready))
                if self._closed:
                    return
                created, receipt = self._ready.popleft()
                self._active = True
                self._active_id = receipt.get("eventId")
            failed = False
            try:
                if self.clock() - created < 86400:
                    self.client.report_delivery_receipt(self.workspace_id, self.connection_id, receipt)
            except Exception:
                failed = True
            with self._condition:
                if failed:
                    # Only explicit flush retries failures. Fresh arrivals still drain.
                    self._failed.append((created, receipt))
                self._active = False
                self._active_id = None
                self._condition.notify_all()

    def flush(self) -> bool:
        """Schedule one retry of retained events; never refresh their IDs or times."""
        with self._condition:
            if self._closed:
                return False
            self._expire()
            self._ready.extend(self._failed)
            self._failed.clear()
            self._start()
            return True

    def wait(self, timeout: float = 1.0) -> bool:
        """Wait at most timeout seconds for scheduled work; failed events remain retained.

        Return False if a client is still blocked or queued work remains. This never
        cancels an injected client. Timeout is bounded to 0..30 seconds.
        """
        deadline = _deadline(timeout)
        with self._condition:
            while self._active or self._ready:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or (self._closed and not self._active):
                    return False
                self._condition.wait(remaining)
            return True

    def close(self, timeout: float = 0.1) -> bool:
        """Stop claiming events and wait at most timeout seconds for an in-flight call.

        An already claimed call may finish after close. The daemon never holds up
        interpreter exit, even if an injected client never returns.
        """
        deadline = _deadline(timeout)
        with self._condition:
            self._closed = True
            self._condition.notify_all()
            worker = self._worker
        if worker is not None:
            worker.join(max(0.0, deadline - time.monotonic()))
        return worker is None or not worker.is_alive()

    @property
    def worker_started(self) -> bool:
        """Whether the lazy background delivery thread has been started."""
        with self._condition:
            return self._worker is not None

    @property
    def pending_count(self) -> int:
        with self._condition:
            return len(self._ready) + len(self._failed) + int(self._active)


class BoundDeliveryReporter:
    reporter: DeliveryReporter
    bundle_id: str
    version: dict[str, Any]
    source: ReceiptSource
    _start_lock: Lock
    _started: bool
    _started_receipt: DeliveryReceiptRequest | None
    _refused_start: DeliveryReceiptRequest | None

    def __init__(
        self,
        reporter: DeliveryReporter,
        bundle_id: str,
        version: VerifiedVersion | dict[str, Any],
        source: ReceiptSource,
    ) -> None:
        copied = dict(version)
        if isinstance(copied.get("version"), dict):
            copied["version"] = dict(copied["version"])
        if isinstance(copied.get("resolution"), dict):
            res = dict(copied["resolution"])
            if isinstance(res.get("version"), dict):
                res["version"] = dict(res["version"])
            copied["resolution"] = res
        if isinstance(copied.get("connection"), dict):
            copied["connection"] = dict(copied["connection"])
        self.reporter, self.bundle_id, self.version, self.source = (
            reporter,
            bundle_id,
            copied,
            source,
        )
        self._start_lock = Lock()
        self._started = False
        self._started_receipt = None
        self._refused_start = None

    def _make_receipt(self, stage: ReceiptStage) -> DeliveryReceiptRequest:
        if stage not in ("resolved", "downloaded", "verified", "prepared", "started"):
            raise UsageError("invalid receipt stage")
        resolution = self.version.get("resolution")
        if (stage == "resolved" and resolution is None) or (
            stage == "downloaded" and self.source != "network"
        ):
            raise UsageError("impossible receipt stage/source")
        r = self.reporter
        receipt: DeliveryReceiptRequest = {
            "eventId": str(uuid.uuid4()),
            "connectionId": r.connection_id,
            "workspaceId": r.workspace_id,
            "bundleId": self.bundle_id,
            "versionId": self.version["version"]["id"],
            "digest": self.version["version"]["digest"],
            "stage": stage,
            "occurredAt": _timestamp(r.clock()),
            "source": self.source,
        }
        if isinstance(resolution, dict):
            receipt["channel"] = resolution["channel"]
            receipt["revision"] = resolution["revision"]
            receipt["resolvedAt"] = _timestamp(self.version["resolvedAt"] / 1000)
            receipt["stale"] = self.version["stale"]
        return receipt

    def report(self, stage: ReceiptStage) -> DeliveryReceiptRequest | None:
        try:
            receipt = self._make_receipt(stage)
            return receipt if self.reporter._enqueue(receipt) else None
        except UsageError:
            raise
        except Exception:
            return None

    def report_prepared(self) -> None:
        self.report("prepared")

    def report_started(self) -> DeliveryReceiptRequest | None:
        return self.report("started")

    def report_started_once(self) -> DeliveryReceiptRequest | None:
        """Queue this delivery's ``started`` receipt once, retrying with the original identity if refused."""
        with self._start_lock:
            if self._started:
                return self._started_receipt.copy() if self._started_receipt is not None else None
            try:
                receipt = (
                    self._refused_start
                    if self._refused_start is not None
                    else self._make_receipt("started")
                )
                queued = self.reporter._enqueue(receipt)
            except Exception:
                self._started = True
                return None
            if not queued:
                self._refused_start = receipt
                return None
            self._refused_start = None
            self._started = True
            self._started_receipt = receipt.copy()
            return receipt.copy()


__all__ = ["BoundDeliveryReporter", "DeliveryReporter", "ReceiptClient", "ReceiptSource", "ReceiptStage"]

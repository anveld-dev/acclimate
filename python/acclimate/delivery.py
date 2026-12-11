from __future__ import annotations

import base64
import errno
from contextlib import AbstractContextManager
import hashlib
import json
import os
import re
import stat
import tempfile
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Self, cast
from collections.abc import Callable, Sequence
from ._validation import (
    MAX_PAYLOAD_BYTES as _MAX_PAYLOAD_BYTES,
    validate_payload as validate_payload,
)
from .errors import AcclimateError, ApiError, TransportError, UsageError
from .types import (
    BundlePayload,
    ChannelResolution,
    DeliveryReceiptRequest,
    FileKind,
    OfflinePolicy,
    VerifiedVersion,
    VersionMetadata,
)
from .receipts import (
    BoundDeliveryReporter,
    DeliveryReporter,
    ReceiptSource,
    lookup_delivery_binding,
    register_delivery_binding,
)

if TYPE_CHECKING:
    from .client import AcclimateClient
    from .compatibility import CompatibilityIssue


DeliveryErrorCode = Literal[
    "cache_miss",
    "collision",
    "digest_mismatch",
    "invalid_cache",
    "invalid_overlay",
    "invalid_payload",
    "invalid_response",
    "stale_resolution",
    "unsafe_cache",
    "unsafe_destination",
    "unsafe_path",
    "unsupported_platform",
    "unsupported_schema",
]


class DeliveryError(AcclimateError):
    """Delivered content could not be resolved, verified, cached or written safely."""

    code: DeliveryErrorCode
    issues: list[CompatibilityIssue] | None

    def __init__(
        self,
        code: DeliveryErrorCode,
        message: str,
        issues: Sequence[CompatibilityIssue] | None = None,
    ):
        super().__init__(code, message)
        self.issues = list(issues) if issues is not None else None


def file_kind_for_path(path: str) -> FileKind:
    """Return the bundle file kind inferred from its bundle-relative path."""
    if path.startswith("skills/"):
        return "skill"
    if path.startswith("memory/"):
        return "memory"
    return "instruction"


def verify_payload_bytes(data: bytes, expected_digest: str) -> BundlePayload:
    """Verify immutable payload bytes against an expected SHA-256 digest before decoding."""
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    if digest != expected_digest:
        raise DeliveryError(
            "digest_mismatch",
            "Payload SHA-256 does not match version metadata",
        )
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeError, ValueError) as e:
        raise DeliveryError("invalid_payload", "Payload is not UTF-8 JSON") from e
    validate_payload(payload)
    return cast(BundlePayload, payload)


# Owner of the symlinks the operating system ships, such as macOS's /tmp and /var.
_SYSTEM_UID = 0
# Linux's limit on symlinks in one lookup. It also ends a loop of links.
_MAX_SYSTEM_SYMLINKS = 40


class _NotADirectory(DeliveryError):
    """A part of the path is a file or other non-directory, not a symlink."""


def _runs_as_root() -> bool:
    return os.geteuid() == 0


def _system_symlink_target(fd: int, name: str) -> str | None:
    """Return where ``name`` in directory ``fd`` points if only root could have put it there.

    Root must own the link, and root must own the directory holding it with nobody else
    able to write that directory. Another local user cannot create a root-owned link,
    and cannot place any entry (such as a hard link to an existing root-owned symlink)
    in a directory only root can write. The same holds between this check and the walk
    that follows the link, so the link cannot be swapped in between.

    A process running as root owns every link its own tools create, such as one checked
    out from a repository, so ownership proves nothing there. It follows only a link held
    directly in ``/``, which covers ``/tmp`` and ``/var`` on macOS and ``/home`` on an
    image-based Linux.
    """
    try:
        link = os.stat(name, dir_fd=fd, follow_symlinks=False)
        parent = os.fstat(fd)
        if (
            not stat.S_ISLNK(link.st_mode)
            or link.st_uid != _SYSTEM_UID
            or parent.st_uid != _SYSTEM_UID
            or parent.st_mode & 0o022
        ):
            return None
        if _runs_as_root():
            root = os.stat("/")
            if (parent.st_dev, parent.st_ino) != (root.st_dev, root.st_ino):
                return None
        return os.readlink(name, dir_fd=fd)
    except OSError:
        return None


def _is_symlink(fd: int, name: str) -> bool:
    try:
        return stat.S_ISLNK(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode)
    except OSError:
        return False


def _open_directory(
    path: str,
    *,
    code: DeliveryErrorCode,
    create: bool,
    refusal: str = "Path contains a symlink or non-directory",
) -> int:
    """Open the absolute ``path`` as a directory, crossing no symlink another user could have made.

    The walk opens every part without following symlinks. It follows a symlink only when
    root alone could have created it (see ``_system_symlink_target``), as with ``/tmp`` on
    macOS, and then walks each part of the link's target the same way. Any other symlink
    is refused with ``code``, so another local user cannot redirect the directory through a
    link they planted. The TypeScript SDK's ``ensurePrivateDirectory`` applies the same rule.

    With ``create``, a missing part is made as a directory private to the current user.
    Without it, nothing is created and a missing part raises ``FileNotFoundError``.
    A part that is a file, not a symlink, is refused as ``_NotADirectory``.
    """
    if os.name != "posix":
        raise DeliveryError(
            "unsupported_platform", "Private filesystem helpers require POSIX"
        )
    pending = [segment for segment in path.split("/") if segment not in ("", ".")]
    followed = 0
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        while pending:
            part = pending.pop(0)
            if create and part != "..":
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            try:
                child = os.open(
                    part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd
                )
            except OSError as e:
                if e.errno not in (errno.ELOOP, errno.ENOTDIR):
                    raise
                target = _system_symlink_target(fd, part)
                followed += 1
                if target is None or followed > _MAX_SYSTEM_SYMLINKS:
                    kind = DeliveryError if _is_symlink(fd, part) else _NotADirectory
                    raise kind(code, refusal) from e
                if target.startswith("/"):
                    root = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
                    os.close(fd)
                    fd = root
                pending[:0] = [segment for segment in target.split("/") if segment not in ("", ".")]
                continue
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _private_dir(
    path: str, *, code: DeliveryErrorCode = "unsafe_destination", create: bool = True
) -> int:
    """Open ``path`` as a directory that is private to the current user and owned by them.

    ``_open_directory`` walks the path, so a symlink is followed only when root alone could
    have created it. Missing parts are created unless ``create`` is false.
    """
    fd = _open_directory(os.path.abspath(path), code=code, create=create)
    try:
        metadata = os.fstat(fd)
        if metadata.st_uid != os.geteuid() or metadata.st_mode & 0o077:
            raise DeliveryError(
                code,
                "Existing directory must be private and owned by the current user",
            )
        return fd
    except BaseException:
        os.close(fd)
        raise


def _key(client: AcclimateClient, *parts: str) -> str:
    connection_id = getattr(client, "connection_id", None)
    if connection_id:
        encoded = json.dumps(
            [client.base_url, client.scope, connection_id, *parts],
            ensure_ascii=False,
            separators=(",", ":"),
        )
    else:
        encoded = "\0".join((client.base_url, client.scope, *parts))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _read(fd: int, key: str) -> Any:
    try:
        f = os.open(
            key,
            os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0),
            dir_fd=fd,
        )
    except FileNotFoundError:
        return None
    except OSError as e:
        raise DeliveryError("unsafe_cache", "Unsafe cache entry") from e
    try:
        if not stat.S_ISREG(os.fstat(f).st_mode):
            raise DeliveryError("unsafe_cache", "Unsafe cache entry")
        with os.fdopen(f, "rb", closefd=False) as stream:
            data = stream.read(2 * 1024 * 1024 + 1)
        if len(data) > 2 * 1024 * 1024:
            raise DeliveryError("unsafe_cache", "Cache entry too large")
        try:
            return json.loads(data)
        except (ValueError, UnicodeError) as e:
            raise DeliveryError("invalid_cache", "Malformed cache entry") from e
    finally:
        os.close(f)


def _write(fd: int, key: str, value: Any) -> None:
    name = ".tmp-" + os.urandom(16).hex()
    f = os.open(
        name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd
    )
    f_owned = True
    try:
        with os.fdopen(f, "w", encoding="utf-8") as out:
            f_owned = False
            json.dump(value, out, separators=(",", ":"), ensure_ascii=True)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, key, src_dir_fd=fd, dst_dir_fd=fd)
    except BaseException:
        if f_owned:
            os.close(f)
        raise
    finally:
        try:
            os.unlink(name, dir_fd=fd)
        except FileNotFoundError:
            pass


def _version(v: Any, bundle_id: str, version_id: str | None = None) -> None:
    if (
        not isinstance(v, dict)
        or not isinstance(v.get("id"), str)
        or not v["id"]
        or (version_id is not None and v["id"] != version_id)
        or v.get("bundleId") != bundle_id
        or not isinstance(v.get("digest"), str)
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", v["digest"])
        or not isinstance(v.get("createdAt"), str)
        or not (
            v.get("parentVersionId") is None
            or isinstance(v.get("parentVersionId"), str)
        )
        or "parentVersionId" not in v
    ):
        raise DeliveryError("invalid_response", "Malformed version metadata")


def _fallback(exc: Exception) -> bool:
    return (
        isinstance(exc, TransportError)
        or isinstance(exc, ApiError)
        and exc.status in (502, 503, 504)
    )


def _offline_pin(offline: Any, channel: str | None) -> str | None:
    if offline is None:
        return None
    if channel is None and isinstance(offline, dict) and set(offline) == {"pinned_version_id"}:
        pin = offline["pinned_version_id"]
        if isinstance(pin, str) and pin:
            return pin
    raise UsageError("Offline reads require an exact version. New jobs resolve the channel online.", "offline")


def _pins_version(offline: Any, version_id: str | None) -> bool:
    """Whether ``offline`` permits reading ``version_id`` from the cache during an outage."""
    try:
        return version_id is not None and _offline_pin(offline, None) == version_id
    except UsageError:
        return False


def _bundle_name_key(client: AcclimateClient, workspace_id: str, name: str) -> str:
    return _key(client, workspace_id, "bundle-name", name)


def _remember_bundle_name(
    client: AcclimateClient, cache_dir: str, workspace_id: str, name: str, bundle_id: str
) -> None:
    """Record which bundle a name resolved to, beside the versions cached for it.

    A pinned offline job then finds its bundle without the service. Call it only with an ID
    the service just returned. The TypeScript SDK's ``rememberBundleName`` keeps the same record.
    """
    fd = _private_dir(cache_dir, code="unsafe_cache")
    try:
        _write(
            fd,
            _bundle_name_key(client, workspace_id, name),
            {"name": name, "bundleId": bundle_id, "cachedAt": time.time()},
        )
    finally:
        os.close(fd)


def _recall_bundle_name(
    client: AcclimateClient, cache_dir: str, workspace_id: str, name: str
) -> str | None:
    """The bundle ID last recorded for this name by ``_remember_bundle_name``, if the cache still has it."""
    key = _bundle_name_key(client, workspace_id, name)
    fd = _private_dir(cache_dir, code="unsafe_cache")
    try:
        try:
            entry = _read(fd, key)
        except DeliveryError as e:
            if e.code != "invalid_cache":
                raise
            try:
                os.unlink(key, dir_fd=fd)
            except FileNotFoundError:
                pass
            return None
    finally:
        os.close(fd)
    if not isinstance(entry, dict) or entry.get("name") != name:
        return None
    bundle_id = entry.get("bundleId")
    return bundle_id if isinstance(bundle_id, str) and bundle_id else None


def _check_reporter_scope(
    reporter: DeliveryReporter | None, client: AcclimateClient, workspace_id: str
) -> None:
    """Refuse a reporter for another workspace or connection before anything is requested.

    It would drop every receipt silently: a caller bug, so it raises ``UsageError``.
    """
    check = getattr(reporter, "check_delivery_scope", None)
    if check is not None:
        check(workspace_id, getattr(client, "connection_id", None))


def _resolve_and_cache_with_binding(
    client: AcclimateClient,
    workspace_id: str,
    bundle_id: str,
    *,
    cache_dir: str,
    channel: str | None = None,
    version_id: str | None = None,
    offline: OfflinePolicy | None = None,
    max_cache_bytes: int = 20 * 1024 * 1024,
    reporter: DeliveryReporter | None = None,
    keep: Sequence[str] = (),
) -> tuple[VerifiedVersion, Any | None]:
    """Resolve a channel online or inspect an exact version, returning any bound reporter explicitly.

    ``keep`` names further cache entries that eviction must leave in place.
    """
    if (channel is None) == (version_id is None):
        raise UsageError("Select exactly one channel or version_id", "selection")
    offline_pinned_version = _offline_pin(offline, channel)
    if type(max_cache_bytes) is not int or not 1 <= max_cache_bytes <= 1024 * 1024 * 1024:
        raise UsageError("invalid max_cache_bytes", "max_cache_bytes")
    _check_reporter_scope(reporter, client, workspace_id)
    fd = _private_dir(cache_dir, code="unsafe_cache")
    now = time.time()
    stale = False
    resolved_at = now
    resolution: ChannelResolution | None = None
    channel_key: str | None = None
    try:
        if channel is not None:
            channel_key = _key(client, workspace_id, bundle_id, "channel", channel)
            try:
                old = _read(fd, channel_key)
            except DeliveryError as e:
                if e.code != "invalid_cache":
                    raise
                try:
                    os.unlink(channel_key, dir_fd=fd)
                except FileNotFoundError:
                    pass
                old = None
            response, etag, not_modified = client.resolve_channel(
                workspace_id,
                bundle_id,
                channel,
                etag=old.get("etag") if isinstance(old, dict) else None,
            )
            if not_modified:
                if not isinstance(old, dict) or not old.get("resolution"):
                    raise DeliveryError("cache_miss", "304 without cached mapping")
                resolution = old["resolution"]
                etag = etag or old.get("etag")
            else:
                resolution = response
            if (
                not isinstance(resolution, dict)
                or resolution.get("channel") != channel
                or not isinstance(resolution.get("revision"), str)
                or not re.fullmatch(r"[0-9]+", resolution["revision"])
            ):
                raise DeliveryError(
                    "invalid_response", "Malformed channel resolution"
                )
            _version(resolution.get("version"), bundle_id)
            _write(
                fd, channel_key, {"resolution": resolution, "resolvedAt": now, "etag": etag}
            )
            version: VersionMetadata = resolution["version"]
        else:
            assert version_id is not None
            index_key = _key(client, workspace_id, bundle_id, "version", version_id)
            try:
                version = client.get_version(workspace_id, bundle_id, version_id)
            except (TransportError, ApiError) as e:
                if not _fallback(e) or offline_pinned_version != version_id:
                    raise
                old = _read(fd, index_key)
                if not isinstance(old, dict) or not isinstance(
                    old.get("cachedAt"), (int, float)
                ):
                    raise DeliveryError(
                        "cache_miss", "Pinned version is not cached"
                    ) from e
                version = cast(VersionMetadata, old.get("version"))
                stale = True
                resolved_at = float(old["cachedAt"])
            _version(version, bundle_id, version_id)
        payload_key = _key(
            client, workspace_id, bundle_id, version["id"], version["digest"]
        )
        data: bytes | None = None
        payload: BundlePayload | None = None
        try:
            cached = _read(fd, payload_key)
        except DeliveryError as e:
            if e.code == "invalid_cache" or (e.code == "unsafe_cache" and "too large" in str(e)):
                try:
                    os.unlink(payload_key, dir_fd=fd)
                except FileNotFoundError:
                    pass
                if stale:
                    raise
                cached = None
            else:
                raise
        if cached is not None:
            try:
                if not isinstance(cached, dict) or not isinstance(cached.get("payloadBytes"), str):
                    raise DeliveryError("invalid_cache", "Malformed cached payload")
                try:
                    data = base64.b64decode(cached["payloadBytes"], validate=True)
                except (ValueError, TypeError) as e:
                    raise DeliveryError("invalid_cache", "Malformed cached payload") from e
                if len(data) > _MAX_PAYLOAD_BYTES:
                    raise DeliveryError("invalid_cache", "Cached payload exceeds size limit")
                payload = verify_payload_bytes(data, version["digest"])
            except DeliveryError as e:
                if e.code in ("invalid_cache", "digest_mismatch", "invalid_payload", "unsupported_schema"):
                    try:
                        os.unlink(payload_key, dir_fd=fd)
                    except FileNotFoundError:
                        pass
                    if stale:
                        raise
                    data = None
                    payload = None
                else:
                    raise
        downloaded = payload is None
        if downloaded:
            data = client.get_payload(workspace_id, bundle_id, version["id"])
            if len(data) > _MAX_PAYLOAD_BYTES:
                raise DeliveryError("invalid_payload", "Payload exceeds size limit")
            payload = verify_payload_bytes(data, version["digest"])
        assert payload is not None
        if downloaded:
            assert data is not None
            _write(
                fd,
                payload_key,
                {"payloadBytes": base64.b64encode(data).decode("ascii")},
            )
        version_index_key = _key(client, workspace_id, bundle_id, "version", version["id"])
        if not stale:
            _write(
                fd,
                version_index_key,
                {"version": version, "cachedAt": now},
            )
        protected = {payload_key, version_index_key, *keep}
        if channel_key is not None:
            protected.add(channel_key)
        # Evict oldest regular entries without following symlinks; preserve active entries.
        # Another thread or process sharing the cache may evict an entry first.
        entries: list[tuple[float, str, int]] = []
        for name in os.listdir(fd):
            if not re.fullmatch("[a-f0-9]{64}", name):
                continue
            try:
                s = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(s.st_mode):
                raise DeliveryError("unsafe_cache", "Unsafe cache entry")
            entries.append((s.st_mtime, name, s.st_size))
        total = sum(x[2] for x in entries)
        for _, name, size in sorted(entries):
            if total <= max_cache_bytes:
                break
            if name in protected:
                continue
            try:
                os.unlink(name, dir_fd=fd)
            except FileNotFoundError:
                pass
            total -= size
        result: VerifiedVersion = {
            "version": version,
            "payload": payload,
            "resolvedAt": resolved_at * 1000,
            "stale": stale,
        }
        if resolution is not None:
            result["resolution"] = resolution
        connection_id = getattr(client, "connection_id", None)
        if connection_id is not None:
            result["connection"] = {"workspaceId": workspace_id, "connectionId": connection_id}
        bound: Any | None = None
        if reporter is not None:
            # The reporter's scope was checked before resolving; a reporting failure here never
            # changes delivery.
            try:
                source: ReceiptSource = "network" if downloaded else "offline" if stale else "cache"
                bound = reporter.bind(bundle_id, result, source)
                if resolution is not None:
                    bound.report("resolved")
                if downloaded:
                    bound.report("downloaded")
                bound.report("verified")
            except Exception:
                bound = None
        return result, bound
    finally:
        os.close(fd)


def resolve_and_cache(
    client: AcclimateClient,
    workspace_id: str,
    bundle_id: str,
    *,
    cache_dir: str,
    channel: str | None = None,
    version_id: str | None = None,
    offline: OfflinePolicy | None = None,
    max_cache_bytes: int = 20 * 1024 * 1024,
    reporter: DeliveryReporter | None = None,
) -> VerifiedVersion:
    """Resolve a channel online, or inspect an exact version with optional pinned cache fallback."""
    result, bound = _resolve_and_cache_with_binding(
        client,
        workspace_id,
        bundle_id,
        cache_dir=cache_dir,
        channel=channel,
        version_id=version_id,
        offline=offline,
        max_cache_bytes=max_cache_bytes,
        reporter=reporter,
    )
    if bound is not None:
        return register_delivery_binding(result, bound)
    return result


class PreparedFiles(AbstractContextManager["PreparedFiles"]):
    def __init__(
        self,
        root_fd: int,
        files: list[dict[str, str]],
        created: list[tuple[tuple[str, ...], bool]],
    ):
        self.files = files
        self._root_fd: int | None = root_fd
        self._created = created
        self._lock = threading.Lock()

    def cleanup(self) -> None:
        with self._lock:
            root_fd = self._root_fd
            if root_fd is None:
                return
            created = self._created
            self._root_fd = None
            self._created = []
            first_error: OSError | None = None
            try:
                for parts, is_dir in reversed(created):
                    dir_fd: int | None = None
                    try:
                        parent_fd = root_fd
                        for segment in parts[:-1]:
                            next_fd = os.open(
                                segment,
                                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                dir_fd=parent_fd,
                            )
                            if dir_fd is not None:
                                os.close(dir_fd)
                            dir_fd = next_fd
                            parent_fd = dir_fd
                        leaf = parts[-1]
                        if is_dir:
                            os.rmdir(leaf, dir_fd=parent_fd)
                        else:
                            os.unlink(leaf, dir_fd=parent_fd)
                    except FileNotFoundError:
                        pass
                    except OSError as error:
                        if not is_dir or error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                            if first_error is None:
                                first_error = error
                    finally:
                        if dir_fd is not None:
                            os.close(dir_fd)
            finally:
                os.close(root_fd)
            if first_error is not None:
                raise first_error

    def __enter__(self) -> PreparedFiles:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()


def _instructions(payload: BundlePayload) -> str:
    """The instruction files' text only, joined by a blank line."""
    return "\n\n".join(f["text"] for f in payload["files"] if f["kind"] == "instruction")


def system_prompt(payload: BundlePayload) -> str:
    """Render a bundle as the system message the learning loop's rollouts send.

    Instruction files come first, then skills, then memory, each as ``# <path>`` followed by its
    text, joined by a blank line. Send this as your system message so production runs the prompt
    the loop scores.
    """
    files = [file for kind in ("instruction", "skill", "memory") for file in payload["files"] if file["kind"] == kind]
    return "\n\n".join(f"# {file['path']}\n{file['text']}" for file in files)


class _ReceiptHooks:
    """The once-only ``prepared`` and ``started`` receipts of one job, shared by ``Delivery`` and ``Job``."""

    def _bind_receipts(self, binding: Any, *, prepared_reported: bool = False) -> None:
        self._binding = binding
        self._started = False
        self._started_receipt: DeliveryReceiptRequest | None = None
        self._start_lock = threading.Lock()
        self._prepared_reported = prepared_reported
        self._prepared_lock = threading.Lock()

    def _notify_prepared(self) -> None:
        with self._prepared_lock:
            if self._prepared_reported:
                return
            self._prepared_reported = True
        binding = self._binding
        if binding is not None:
            try:
                binding.report_prepared()
            except Exception:
                pass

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


class Delivery(_ReceiptHooks, AbstractContextManager["Delivery"]):
    """Verified delivery handle for one job without staged files on disk."""

    def __init__(
        self,
        version: VerifiedVersion,
        *,
        binding: Any = None,
        prepared_reported: bool = False,
    ):
        # The verified version this job runs. Its metadata is ``version["version"]``.
        self.version = version
        # The instruction files' text only. ``system_prompt`` is the whole bundle as the loop sends it.
        self.instructions = _instructions(version["payload"])
        self.system_prompt = system_prompt(version["payload"])
        self._bind_receipts(
            binding if binding is not None else lookup_delivery_binding(version),
            prepared_reported=prepared_reported,
        )

    def cleanup(self) -> None:
        return None

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()


class PreparedDelivery(Delivery):
    """Pinned instructions, staged skills and the complete file inventory for one job."""

    def __init__(
        self,
        version: VerifiedVersion,
        staged: PreparedFiles,
        directory: str,
        owned: bool,
        binding: Any = None,
    ):
        super().__init__(version, binding=binding, prepared_reported=True)
        self.files = staged.files
        self.directory = directory
        self.skill_files = [f for f in self.files if f["kind"] == "skill"]
        self._staged = staged
        self._owned = owned
        self._cleanup_lock = threading.Lock()

    def cleanup(self) -> None:
        with self._cleanup_lock:
            try:
                self._staged.cleanup()
            finally:
                if self._owned:
                    try:
                        _remove_job_directory(self.directory)
                    finally:
                        self._owned = False


def _stage_delivery(
    version: VerifiedVersion,
    destination: str | Path | None,
    *,
    binding: Any = None,
    on_prepared: Callable[[], None] | None = None,
) -> PreparedDelivery:
    resolved_binding = binding if binding is not None else lookup_delivery_binding(version)
    if destination is None:
        directory = tempfile.mkdtemp(prefix="acclimate-job-", dir=os.path.realpath(tempfile.gettempdir()))
    else:
        directory = os.path.abspath(destination)
    try:
        staged = _prepare_files(
            version, directory, binding=resolved_binding, on_prepared=on_prepared
        )
    except BaseException:
        if destination is None:
            _remove_job_directory(directory)
        raise
    return PreparedDelivery(version, staged, directory, destination is None, binding=resolved_binding)


def _remove_job_directory(directory: str) -> None:
    try:
        os.rmdir(directory)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
            raise


def prepare_files(version: VerifiedVersion, destination: str | Path) -> PreparedFiles:
    return _prepare_files(version, os.fspath(destination), binding=None)


def _prepare_files(
    version: VerifiedVersion,
    destination: str,
    *,
    binding: Any = None,
    on_prepared: Callable[[], None] | None = None,
) -> PreparedFiles:
    """Stage the files, then report ``prepared``: through ``on_prepared`` when the caller
    keeps its own once-only record, as a job does, or else straight to the binding."""
    validate_payload(version["payload"])
    root = os.path.abspath(destination)
    root_fd = _private_dir(root, code="unsafe_destination")
    result = PreparedFiles(root_fd, [], [])
    try:
        for item in version["payload"]["files"]:
            parts = item["path"].split("/")
            current = os.dup(root_fd)
            try:
                for index, segment in enumerate(parts[:-1]):
                    names = os.listdir(current)
                    if any(
                        n.lower() == segment.lower() and n != segment for n in names
                    ):
                        raise DeliveryError(
                            "collision", "Destination has case collision"
                        )
                    try:
                        os.mkdir(segment, 0o700, dir_fd=current)
                        result._created.append((tuple(parts[: index + 1]), True))
                    except FileExistsError:
                        pass
                    try:
                        child = os.open(
                            segment,
                            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=current,
                        )
                    except OSError as e:
                        if e.errno in (errno.ELOOP, errno.ENOTDIR):
                            raise DeliveryError(
                                "unsafe_destination", "Unsafe destination path"
                            ) from e
                        raise
                    os.close(current)
                    current = child
                name = parts[-1]
                if any(n.lower() == name.lower() for n in os.listdir(current)):
                    raise DeliveryError(
                        "collision", "Destination file already exists or case collides"
                    )
                f = os.open(
                    name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                    0o600,
                    dir_fd=current,
                )
                fd_owned = True
                try:
                    result._created.append((tuple(parts), False))
                    with os.fdopen(f, "w", encoding="utf-8", newline="") as out:
                        fd_owned = False
                        out.write(item["text"])
                except BaseException:
                    if fd_owned:
                        os.close(f)
                    raise
                result.files.append(
                    {
                        "path": item["path"],
                        "kind": item["kind"],
                        "absolutePath": os.path.join(root, *parts),
                    }
                )
            finally:
                os.close(current)
        reporter = binding if binding is not None else lookup_delivery_binding(version)
        if on_prepared is not None:
            on_prepared()
        elif reporter is not None:
            try:
                reporter.report_prepared()
            except Exception:
                pass
        return result
    except BaseException:
        result.cleanup()
        raise

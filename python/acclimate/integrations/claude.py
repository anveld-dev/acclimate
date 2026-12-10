"""Acclimate integration for the Python Claude Agent SDK (`claude-agent-sdk`)."""

from __future__ import annotations

from collections.abc import Callable, Sequence
import errno
import hashlib
import os
from pathlib import Path
import shutil
import stat
import tempfile
import threading
from typing import Any

from ..compatibility import assert_compatible
from ..delivery import DeliveryError, validate_payload
from ..skills import _select_approved_memory_validated
from ..types import DeliveryReceiptRequest
from . import (
    DeliveryInput,
    notify_delivery_prepared,
    run_cleanup_async,
    unwrap_source,
)

CLAUDE_PROJECT_OVERLAY: tuple[str, ...] = (
    ".claude/settings.json",
    ".claude/agents",
    ".claude/commands",
    ".claude/hooks",
    ".claude/output-styles",
    ".mcp.json",
)

_OVERLAY_MAX_FILES = 256
_OVERLAY_MAX_BYTES = 1024 * 1024
_OVERLAY_MAX_DEPTH = 16


def _open_dir_nofollow(absolute_dir: str) -> int:
    """Open an absolute directory by traversing every component with O_NOFOLLOW."""
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for segment in Path(absolute_dir).parts[1:]:
            try:
                child = os.open(segment, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise DeliveryError(
                        "invalid_overlay",
                        f"base_dir contains a symlink or non-directory: {absolute_dir}",
                    ) from exc
                raise
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _copy_overlay(root: str, base_dir: str, paths: Sequence[str]) -> list[dict[str, Any]]:
    """Copy allowlisted project files without following symlinks at any path component."""
    if not os.path.isabs(base_dir):
        raise DeliveryError("invalid_overlay", f"base_dir must be absolute: {base_dir}")
    copied: list[dict[str, Any]] = []
    base_fd = _open_dir_nofollow(base_dir)

    def copy_from_fd(dir_fd: int, name: str, relative: str, depth: int = 0) -> None:
        if depth > _OVERLAY_MAX_DEPTH:
            raise DeliveryError(
                "invalid_overlay", f"Overlay exceeds maximum nesting depth at {relative}"
            )
        try:
            info = os.lstat(name, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(info.st_mode) or not (
            stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)
        ):
            raise DeliveryError(
                "invalid_overlay", f"Overlay path is a symlink or special file: {relative}"
            )
        if stat.S_ISDIR(info.st_mode):
            try:
                child_fd = os.open(
                    name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd
                )
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    raise DeliveryError(
                        "invalid_overlay",
                        f"Overlay path is a symlink or special file: {relative}",
                    ) from exc
                raise
            try:
                for entry in sorted(os.listdir(child_fd)):
                    copy_from_fd(child_fd, entry, f"{relative}/{entry}", depth + 1)
            finally:
                os.close(child_fd)
            return

        try:
            open_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
            file_fd = os.open(name, open_flags, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise DeliveryError(
                    "invalid_overlay", f"Overlay path is a symlink or special file: {relative}"
                ) from exc
            raise
        try:
            finfo = os.fstat(file_fd)
            if not stat.S_ISREG(finfo.st_mode):
                raise DeliveryError(
                    "invalid_overlay", f"Overlay path is a symlink or special file: {relative}"
                )
            if finfo.st_size > _OVERLAY_MAX_BYTES or len(copied) >= _OVERLAY_MAX_FILES:
                raise DeliveryError(
                    "invalid_overlay", f"Overlay exceeds its file or size limit at {relative}"
                )
            with os.fdopen(file_fd, "rb") as handle:
                file_fd = -1
                data = handle.read(_OVERLAY_MAX_BYTES + 1)
            if len(data) > _OVERLAY_MAX_BYTES:
                raise DeliveryError(
                    "invalid_overlay", f"Overlay exceeds its file or size limit at {relative}"
                )
        finally:
            if file_fd >= 0:
                os.close(file_fd)

        target = os.path.join(root, *relative.split("/"))
        os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
        mode = 0o600 | (finfo.st_mode & 0o100)
        out_fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
        out_owned = True
        try:
            with os.fdopen(out_fd, "wb") as out:
                out_owned = False
                out.write(data)
        except BaseException:
            if out_owned:
                os.close(out_fd)
            raise
        copied.append(
            {
                "path": relative,
                "sha256": hashlib.sha256(data).hexdigest(),
                "bytes": len(data),
            }
        )

    try:
        for relative in paths:
            parts = relative.split("/")
            if (
                not relative
                or os.path.isabs(relative)
                or any(not part or part in (".", "..") for part in parts)
            ):
                raise DeliveryError("invalid_overlay", f"Overlay paths must be relative: {relative}")
            current_fd = os.dup(base_fd)
            try:
                traversed: list[str] = []
                missing_ancestor = False
                for segment in parts[:-1]:
                    traversed.append(segment)
                    try:
                        next_fd = os.open(
                            segment,
                            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                            dir_fd=current_fd,
                        )
                    except FileNotFoundError:
                        missing_ancestor = True
                        break
                    except OSError as exc:
                        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                            raise DeliveryError(
                                "invalid_overlay",
                                f"Overlay ancestor is a symlink or non-directory: {'/'.join(traversed)}",
                            ) from exc
                        raise
                    os.close(current_fd)
                    current_fd = next_fd
                if not missing_ancestor:
                    copy_from_fd(current_fd, parts[-1], relative)
            finally:
                os.close(current_fd)
    finally:
        os.close(base_fd)
    return copied


class PreparedClaudeVersion:
    """Staged private Claude Agent SDK workspace with `CLAUDE.md` and `.claude/skills/`."""

    def __init__(
        self,
        *,
        cwd: str,
        version_id: str,
        digest: str,
        instruction_path: str | None,
        skill_paths: list[str],
        memory_files: list[dict[str, str]],
        overlay_files: list[dict[str, Any]],
        report_started: Callable[[], DeliveryReceiptRequest | None],
        release: Callable[[], None],
    ):
        self._root = cwd
        self.cwd = cwd
        self.version_id = version_id
        self.digest = digest
        self.setting_sources: list[str] = ["project"]
        self.instruction_path = instruction_path
        self.skill_paths = skill_paths
        self.memory_files = memory_files
        self.overlay_files = overlay_files
        self._report_started = report_started
        self._release = release
        self._lock = threading.Lock()
        self._dir_removed = False
        self._released = False

    def report_started(self) -> DeliveryReceiptRequest | None:
        return self._report_started()

    def cleanup(self) -> None:
        with self._lock:
            try:
                if not self._dir_removed:
                    try:
                        shutil.rmtree(self._root)
                    except FileNotFoundError:
                        pass
                    self._dir_removed = True
            finally:
                if not self._released:
                    self._release()
                    self._released = True

    async def acleanup(self) -> None:
        await run_cleanup_async(self.cleanup)

    def __enter__(self) -> PreparedClaudeVersion:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()

    async def __aenter__(self) -> PreparedClaudeVersion:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.acleanup()


def prepare(
    source: DeliveryInput,
    *,
    base_dir: str | Path | None = None,
    approved_memory_paths: Sequence[str] | None = None,
) -> PreparedClaudeVersion:
    """Stage verified bundle instructions and skills for a fresh Python Claude Agent SDK session.

    When ``approved_memory_paths`` is provided, only those memory files are staged
    and returned (raising ``DeliveryError`` for unknown paths).
    """
    verified, report_started, release = unwrap_source(source)
    root: str | None = None
    overlay_files: list[dict[str, Any]] = []
    instruction_path: str | None = None
    skill_paths: list[str] = []
    memory_files: list[dict[str, str]] = []

    try:
        if os.name != "posix":
            raise DeliveryError("unsupported_platform", "Private filesystem helpers require POSIX")
        payload = verified["payload"]
        validate_payload(payload)
        assert_compatible(payload, "claude")
        approved_memory = (
            {item["path"] for item in _select_approved_memory_validated(payload, approved_memory_paths)}
            if approved_memory_paths is not None
            else None
        )

        root = tempfile.mkdtemp(prefix="acclimate-claude-", dir=os.path.realpath(tempfile.gettempdir()))
        os.chmod(root, 0o700)
        if base_dir is not None:
            overlay_files = _copy_overlay(root, os.fspath(base_dir), CLAUDE_PROJECT_OVERLAY)
        for file in payload["files"]:
            if file["kind"] == "memory" and approved_memory is not None and file["path"] not in approved_memory:
                continue
            if file["kind"] == "instruction":
                mapped = "CLAUDE.md"
            elif file["kind"] == "skill":
                mapped = "/".join([".claude/skills", *file["path"].split("/")[1:]])
            else:
                mapped = "/".join([".acclimate/memory", *file["path"].split("/")])
            absolute = os.path.join(root, *mapped.split("/"))
            os.makedirs(os.path.dirname(absolute), mode=0o700, exist_ok=True)
            try:
                fd = os.open(absolute, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            except FileExistsError as exc:
                raise DeliveryError(
                    "invalid_payload",
                    f"Bundle file {file['path']} collides with overlay file {mapped}",
                ) from exc
            fd_owned = True
            try:
                with os.fdopen(fd, "w", encoding="utf-8", newline="") as out:
                    fd_owned = False
                    out.write(file["text"])
            except BaseException:
                if fd_owned:
                    os.close(fd)
                raise
            if file["kind"] == "instruction":
                instruction_path = absolute
            elif file["kind"] == "skill" and mapped.endswith("/SKILL.md"):
                skill_paths.append(absolute)
            elif file["kind"] == "memory":
                memory_files.append(
                    {"path": file["path"], "text": file["text"], "absolutePath": absolute}
                )
        notify_delivery_prepared(source)
    except BaseException:
        if root is not None:
            shutil.rmtree(root, ignore_errors=True)
        try:
            release()
        except Exception:
            pass
        raise

    return PreparedClaudeVersion(
        cwd=root,
        version_id=verified["version"]["id"],
        digest=verified["version"]["digest"],
        instruction_path=instruction_path,
        skill_paths=skill_paths,
        memory_files=memory_files,
        overlay_files=overlay_files,
        report_started=report_started,
        release=release,
    )


def claude_session_options(prepared: PreparedClaudeVersion) -> dict[str, Any]:
    """Return kwargs suitable for `ClaudeAgentOptions(**claude_session_options(prepared))`.

    `skills` is omitted when the bundle has none because an empty list disables
    every skill in the Claude Agent SDK.
    """
    skills = [Path(file).parent.name for file in prepared.skill_paths]
    options: dict[str, Any] = {
        "cwd": prepared.cwd,
        "setting_sources": list(prepared.setting_sources),
    }
    if skills:
        options["skills"] = skills
    return options


__all__ = [
    "CLAUDE_PROJECT_OVERLAY",
    "PreparedClaudeVersion",
    "prepare",
    "claude_session_options",
]

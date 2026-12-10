"""Pure bundle payload schema, path, and size validation helpers."""

from __future__ import annotations

import re
from typing import Any, Literal, NoReturn

MAX_FILES = 128
MAX_PATH_LENGTH = 240
MAX_FILE_BYTES = 256 * 1024
MAX_PAYLOAD_BYTES = 1048576

_SAFE_PATH_RE = re.compile(r"[-A-Za-z0-9._/]+")
_RESERVED_SEGMENT_RE = re.compile(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?")
_VALID_KINDS = ("instruction", "skill", "memory")


def _raise_delivery_error(
    code: Literal["unsupported_schema", "invalid_payload"], message: str
) -> NoReturn:
    from .delivery import DeliveryError

    raise DeliveryError(code, message)


def _validate_file_path(path: str, seen_paths: set[str]) -> None:
    if (
        not path
        or len(path) > MAX_PATH_LENGTH
        or not _SAFE_PATH_RE.fullmatch(path)
        or any(
            not segment
            or segment in (".", "..")
            or _RESERVED_SEGMENT_RE.fullmatch(segment)
            for segment in path.split("/")
        )
    ):
        _raise_delivery_error("invalid_payload", "Bundle contains an unsafe path")
    lower = path.lower()
    if lower in seen_paths or any(
        lower.startswith(existing + "/") or existing.startswith(lower + "/")
        for existing in seen_paths
    ):
        _raise_delivery_error("invalid_payload", "Bundle contains colliding paths")
    seen_paths.add(lower)


def _validate_file_entry(entry: Any, seen_paths: set[str]) -> int:
    if (
        not isinstance(entry, dict)
        or set(entry) != {"path", "kind", "text"}
        or not isinstance(entry["path"], str)
        or not isinstance(entry["text"], str)
        or entry["kind"] not in _VALID_KINDS
    ):
        _raise_delivery_error("invalid_payload", "Bundle contains an invalid file")
    _validate_file_path(entry["path"], seen_paths)
    try:
        size = len(entry["text"].encode("utf-8"))
    except UnicodeError as e:
        from .delivery import DeliveryError

        raise DeliveryError("invalid_payload", "Invalid text encoding") from e
    if size > MAX_FILE_BYTES:
        _raise_delivery_error("invalid_payload", "File exceeds size limit")
    return size


def validate_payload(value: Any) -> None:
    """Validate bundle payload schema, path safety, collisions, and size limits."""
    if (
        not isinstance(value, dict)
        or set(value) != {"schemaVersion", "files"}
        or type(value["schemaVersion"]) is not int
        or value["schemaVersion"] != 1
        or not isinstance(value["files"], list)
        or not 1 <= len(value["files"]) <= MAX_FILES
    ):
        _raise_delivery_error(
            "unsupported_schema", "Unsupported or malformed bundle payload schema"
        )
    seen_paths: set[str] = set()
    total_bytes = 0
    for entry in value["files"]:
        total_bytes += _validate_file_entry(entry, seen_paths)
    if total_bytes > MAX_PAYLOAD_BYTES:
        _raise_delivery_error("invalid_payload", "Bundle exceeds size limit")

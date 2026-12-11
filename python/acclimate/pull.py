"""``python -m acclimate pull``: save a channel's released payload to a new JSON file."""

from __future__ import annotations

import argparse
from collections.abc import Mapping, Sequence
import errno
import json
import os
from pathlib import Path
import re
import stat
import sys
from typing import Any, TextIO
from urllib.parse import urlsplit

from .errors import AcclimateError, ApiError
from ._jobs import _bundle_ids_named
from .client import AcclimateClient, _default_cache_dir, _token_scope
from .delivery import DeliveryError, _NotADirectory, _private_dir, resolve_and_cache

USAGE = "pull --bundle <name or id> --out <file> [--channel <name>] [--config <file>]"
_UUID = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.IGNORECASE)


class PullError(Exception):
    """A failure the command reports with a stable ``code``."""

    def __init__(self, code: str, message: str, **detail: Any) -> None:
        self.detail: dict[str, Any] = {"code": code, "message": message, **detail}
        super().__init__(message)


def _target(
    flags: Mapping[str, Any],
    *,
    env: Mapping[str, str] | None = None,
    cache_dir: str | Path | None = None,
) -> tuple[AcclimateClient, str, str]:
    """The client, workspace and cache directory from --config, or from the environment."""
    environ = os.environ if env is None else env
    if flags.get("config"):
        config = read_pull_config(str(flags["config"]), env=environ)
        client = AcclimateClient(config["serviceUrl"], token=config["token"], scope=config["scope"])
        return client, str(config["workspaceId"]), str(config["cacheDir"])
    url = flags.get("url") or environ.get("ACCLIMATE_URL")
    workspace = flags.get("workspace") or environ.get("ACCLIMATE_WORKSPACE")
    token = environ.get("ACCLIMATE_TOKEN")
    if not (isinstance(url, str) and url and isinstance(workspace, str) and workspace and token):
        raise PullError(
            "config.missing", "Set ACCLIMATE_URL, ACCLIMATE_WORKSPACE and ACCLIMATE_TOKEN.",
            hint="--url and --workspace can replace the first two. The token is read only from ACCLIMATE_TOKEN.",
        )
    if cache_dir is not None:
        resolved_cache = os.fspath(cache_dir)
    elif env is not None and (home := environ.get("HOME")):
        resolved_cache = str(Path(home).resolve() / ".cache" / "acclimate" / "python")
    else:
        resolved_cache = str(_default_cache_dir())
    return AcclimateClient(url, token, _token_scope(token)), workspace, resolved_cache


def _bundle_id(client: AcclimateClient, workspace: str, value: str) -> str:
    """Find a bundle by name, or take a UUID as its ID."""
    if _UUID.match(value):
        return value
    matches = _bundle_ids_named(client, workspace, value)
    if len(matches) > 1:
        raise PullError("bundle.ambiguous", f"More than one bundle is named {json.dumps(value)}.",
                        field="--bundle", hint="Pass the bundle ID instead.")
    if not matches:
        raise PullError("bundle.missing", f"No bundle is named {json.dumps(value)} in this workspace.",
                        field="--bundle", hint="Check the name and ACCLIMATE_WORKSPACE.")
    return matches[0]


def _write_out_exclusive(target: str, out: str, text: str) -> None:
    if os.path.lexists(target):
        raise PullError("usage.invalid_flag", f"{out} already exists. Choose a new --out file.", field="--out")
    target_dir = os.path.dirname(target)
    tmp_path = os.path.join(target_dir, f".{os.path.basename(target)}.tmp-{os.urandom(16).hex()}")
    try:
        fd = os.open(tmp_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        fd_owned = True
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                fd_owned = False
                stream.write(text)
                stream.flush()
                os.fsync(stream.fileno())
        except BaseException:
            if fd_owned:
                os.close(fd)
            raise
        try:
            os.link(tmp_path, target)
        except FileExistsError:
            raise PullError(
                "usage.invalid_flag",
                f"{out} already exists. Choose a new --out file.",
                field="--out",
            ) from None
        except OSError as exc:
            if exc.errno not in (
                errno.EPERM,
                errno.ENOTSUP,
                getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
                errno.EXDEV,
            ):
                raise
            try:
                fallback_fd = os.open(
                    target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600
                )
            except FileExistsError:
                raise PullError(
                    "usage.invalid_flag",
                    f"{out} already exists. Choose a new --out file.",
                    field="--out",
                ) from None
            fallback_owned = True
            try:
                with os.fdopen(fallback_fd, "w", encoding="utf-8") as stream:
                    fallback_owned = False
                    stream.write(text)
                    stream.flush()
                    os.fsync(stream.fileno())
            except BaseException:
                if fallback_owned:
                    os.close(fallback_fd)
                try:
                    os.unlink(target)
                except FileNotFoundError:
                    pass
                raise
    finally:
        try:
            os.unlink(tmp_path)
        except FileNotFoundError:
            pass


def pull_payload(
    flags: Mapping[str, Any],
    *,
    env: Mapping[str, str] | None = None,
    cache_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Write a new private payload file and return the command's result."""
    client, workspace, resolved_cache_dir = _target(flags, env=env, cache_dir=cache_dir)
    channel = str(flags.get("channel") or "stable")
    out = str(flags["out"])
    bundle_id = _bundle_id(client, workspace, str(flags["bundle"]))

    def missing(**detail: Any) -> PullError:
        return PullError("bundle.missing", f"No version of this bundle is released on {json.dumps(channel)}.",
                         field="--bundle", hint="Check the bundle, the --channel and the workspace.", **detail)

    try:
        source = client.inspect_source(workspace, bundle_id, channel)
        if not source:
            raise missing()
        resolved = resolve_and_cache(
            client, workspace, bundle_id, version_id=source["version"]["id"], cache_dir=resolved_cache_dir,
        )
    except ApiError as error:
        if error.status == 404:
            raise missing(httpStatus=404) from None
        raise
    target = os.path.abspath(out)
    payload_text = json.dumps(resolved["payload"], indent=2, ensure_ascii=False) + "\n"
    _write_out_exclusive(target, out, payload_text)
    return {
        "schemaVersion": 1,
        "bundleId": bundle_id,
        "channel": channel,
        "versionId": resolved["version"]["id"],
        "digest": resolved["version"]["digest"],
        "revision": source["revision"],
        "files": len(resolved["payload"]["files"]),
        "out": target,
    }


def _private_text(filename: str, limit: int) -> str:
    """Read a file only its owner can read, in a directory only the current user can access.

    A symlink on the way to the directory is refused unless only root could have created it,
    as with ``/tmp`` on macOS: ``_private_dir`` applies the rule of the cache directory. The
    file itself is never a symlink. Nothing is created.
    """
    unreadable = PullError("config.unreadable", f"Cannot read {filename}.", field="--config")
    directory, name = os.path.split(os.path.abspath(filename))
    try:
        parent_fd = _private_dir(directory, create=False)
    except (FileNotFoundError, _NotADirectory):
        raise unreadable from None
    except DeliveryError as error:
        if error.code == "unsupported_platform":
            raise
        raise _permissions() from None
    try:
        parent = os.fstat(parent_fd)
        try:
            fd = os.open(
                name, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0), dir_fd=parent_fd
            )
        except FileNotFoundError:
            raise unreadable from None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise _permissions() from None
            raise
    finally:
        os.close(parent_fd)
    fd_owned = True
    try:
        with os.fdopen(fd, "rb") as stream:
            fd_owned = False
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_mode & 0o077
                or info.st_uid != parent.st_uid
                or info.st_size > limit
            ):
                raise _permissions()
            raw = stream.read(limit + 1)
    except BaseException:
        if fd_owned:
            os.close(fd)
        raise
    if len(raw) > limit:
        raise _permissions()
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        raise _schema() from None


def _permissions() -> PullError:
    return PullError("config.permissions", "Keep the pull config and token file private to their owner.",
                     field="--config")


def _schema() -> PullError:
    return PullError("config.schema", "The pull config is not valid.", field="--config")


def read_pull_config(filename: str, env: Mapping[str, str] | None = None) -> dict[str, Any]:
    environ = os.environ if env is None else env
    try:
        config = json.loads(_private_text(filename, 65536))
    except json.JSONDecodeError:
        raise _schema() from None
    if not isinstance(config, dict):
        raise _schema()
    if "tokenFile" in config:
        if (
            "token" in config
            or not isinstance(config["tokenFile"], str)
            or not Path(config["tokenFile"]).is_absolute()
        ):
            raise _schema()
        config["token"] = (
            _private_text(config["tokenFile"], 8192)
            .removesuffix("\n")
            .removesuffix("\r")
        )
    else:
        config.setdefault("token", environ.get("ACCLIMATE_TOKEN"))
    if (
        type(config.get("schemaVersion")) is not int
        or config.get("schemaVersion") != 1
        or not all(
            isinstance(config.get(k), str) and config[k].strip()
            for k in ("token", "serviceUrl", "scope", "cacheDir", "workspaceId")
        )
        or not Path(config["cacheDir"]).is_absolute()
    ):
        raise _schema()
    try:
        url = urlsplit(config["serviceUrl"])
        _ = url.port
    except ValueError:
        raise PullError(
            "config.url",
            "serviceUrl must be an HTTPS origin, or HTTP on localhost.",
            field="--config",
        ) from None
    if (
        not url.hostname
        or url.username
        or url.password
        or url.query
        or url.fragment
        or url.path not in ("", "/")
        or not (
            url.scheme == "https"
            or (url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1"))
        )
    ):
        raise PullError("config.url", "serviceUrl must be an HTTPS origin, or HTTP on localhost.",
                        field="--config")
    return config


def _failure(error: Exception) -> dict[str, Any]:
    if isinstance(error, PullError):
        return error.detail
    if isinstance(error, ApiError):
        detail: dict[str, Any] = {"code": error.code, "message": str(error), "httpStatus": error.status}
        if error.request_id:
            detail["requestId"] = error.request_id
        return detail
    if isinstance(error, AcclimateError):
        return {"code": error.code, "message": str(error)}
    return {"code": "cli.failed", "message": "The command failed. Check the command, the settings and the service."}


def main(
    argv: Sequence[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    cache_dir: str | Path | None = None,
) -> int:
    """Run ``pull`` and return its exit status: 0, 1 for a failure, 2 for a usage error."""
    out_stream = sys.stdout if stdout is None else stdout
    err_stream = sys.stderr if stderr is None else stderr
    parser = argparse.ArgumentParser(prog="python -m acclimate")
    pull = parser.add_subparsers(dest="command", required=True).add_parser("pull", usage=USAGE)
    for field in ("config", "bundle", "channel", "out", "url", "workspace"):
        pull.add_argument("--" + field)
    flags = vars(parser.parse_args(argv))
    try:
        for name in ("bundle", "out"):
            if not flags.get(name):
                raise PullError("usage.missing_flag", f"--{name} is required.", field="--" + name,
                                hint="Usage: " + USAGE)
        result = pull_payload(flags, env=env, cache_dir=cache_dir)
        noun = "file" if result["files"] == 1 else "files"
        print(json.dumps(result), file=out_stream)
        print(f"Saved {result['channel']} (version {result['versionId']}, {result['files']} {noun}) to {result['out']}.",
              file=err_stream)
        return 0
    except (PullError, OSError, ValueError, TypeError, KeyError, AcclimateError) as error:
        detail = _failure(error)
        print(json.dumps({"error": detail}), file=out_stream)
        hint = detail.get("hint")
        print(f"acclimate: {detail['message']}" + (f" {hint}" if hint else ""), file=err_stream)
        return 2 if str(detail["code"]).startswith("usage.") else 1

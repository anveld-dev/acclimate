"""Framework integrations for Acclimate Python deliveries.

All integrations accept a ``Job``, ``AsyncJob``, ``Delivery``, ``PreparedDelivery``,
``AsyncDelivery``, ``AsyncPreparedDelivery`` or ``VerifiedVersion`` and require no
third-party packages at import time.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import dataclass
import threading
from typing import Any, Self

from .._jobs import Job
from ..async_client import AsyncDelivery, AsyncJob
from ..delivery import Delivery, validate_payload
from ..errors import UsageError
from ..skills import (
    BundleSkill,
    SkillLookup,
    _extract_bundle_skills_validated,
    _render_bundle_prompt_validated,
    _select_approved_memory_validated,
)
from ..telemetry import telemetry_attributes
from ..types import BundlePayload, DeliveryReceiptRequest, VerifiedVersion

DeliveryInput = VerifiedVersion | Delivery | AsyncDelivery | Job | AsyncJob


def unwrap_source(
    source: DeliveryInput,
) -> tuple[
    VerifiedVersion,
    Callable[[], DeliveryReceiptRequest | None],
    Callable[[], None],
]:
    """Split a job, delivery handle or verified version into version + lifecycle callbacks.

    Raises ``UsageError`` for any other input.
    """
    if isinstance(source, (AsyncDelivery, AsyncJob)):
        return source.version, source.report_started, source.cleanup_sync
    if isinstance(source, (Delivery, Job)):
        return source.version, source.report_started, source.cleanup
    # A verified version is a plain dict at runtime; the helpers below read it as one.
    if isinstance(source, dict) and "version" in source and "payload" in source:
        return source, (lambda: None), (lambda: None)
    raise UsageError(
        "source must be a Job, AsyncJob, Delivery, PreparedDelivery, AsyncDelivery, "
        f"AsyncPreparedDelivery or VerifiedVersion, not {type(source).__name__}",
        "source",
    )


def notify_delivery_prepared(source: DeliveryInput) -> None:
    """Emit the optional ``prepared`` receipt once for a job or non-materialized delivery handle."""
    if isinstance(source, (Delivery, AsyncDelivery, Job, AsyncJob)):
        source._notify_prepared()


async def run_cleanup_async(cleanup_fn: Callable[[], None]) -> None:
    await asyncio.to_thread(cleanup_fn)


def make_skill_tool_callables(
    list_skills: Callable[[], list[Any]],
    read_skill: Callable[[str, str | None], str],
) -> tuple[Callable[[], list[dict[str, Any]]], Callable[[str, str | None], str]]:
    """Build documented, strictly-typed tool functions for progressive skill disclosure."""

    def list_acclimate_skills() -> list[dict[str, Any]]:
        """List available Acclimate bundle skills with their names, descriptions, and supporting files."""
        return list_skills()

    def read_acclimate_skill(name: str, file_path: str | None = None) -> str:
        """Read a skill manifest (SKILL.md) or a supporting file from a named Acclimate bundle skill.

        Args:
            name: Skill name returned by list_acclimate_skills.
            file_path: Optional relative supporting file path inside the skill folder; defaults to SKILL.md.
        """
        return read_skill(name, file_path)

    return list_acclimate_skills, read_acclimate_skill


@dataclass(frozen=True)
class _PreparedInProcessData:
    verified: VerifiedVersion
    payload: BundlePayload
    version_id: str
    digest: str
    system_prompt: str
    skills: tuple[BundleSkill, ...]
    memory_files: list[dict[str, str]]
    telemetry: dict[str, str | bool]
    report_started: Callable[[], DeliveryReceiptRequest | None]
    release: Callable[[], None]


def _prepare_in_process(
    source: DeliveryInput,
    *,
    include_skills_in_prompt: bool = True,
    approved_memory_paths: Sequence[str] | None = None,
) -> _PreparedInProcessData:
    verified, report_started, release = unwrap_source(source)
    try:
        payload = verified["payload"]
        validate_payload(payload)
        memory_files = _select_approved_memory_validated(payload, approved_memory_paths)
        prompt = _render_bundle_prompt_validated(
            payload,
            include_skills=include_skills_in_prompt,
            approved_memory=memory_files,
        )
        skills = tuple(_extract_bundle_skills_validated(payload))
        telemetry = telemetry_attributes(verified)
        notify_delivery_prepared(source)
    except BaseException:
        try:
            release()
        except Exception:
            pass
        raise
    return _PreparedInProcessData(
        verified=verified,
        payload=payload,
        version_id=verified["version"]["id"],
        digest=verified["version"]["digest"],
        system_prompt=prompt,
        skills=skills,
        memory_files=memory_files,
        telemetry=telemetry,
        report_started=report_started,
        release=release,
    )


class PreparedInProcessVersion:
    """Shared base for in-process framework adapters with lazy skill lookup and thread-safe cleanup."""

    def __init__(self, data: _PreparedInProcessData):
        self.version_id = data.version_id
        self.digest = data.digest
        self.system_prompt = data.system_prompt
        self.skills = data.skills
        self.memory_files = data.memory_files
        self._payload = data.payload
        self._lookup: SkillLookup | None = None
        self._lookup_lock = threading.Lock()
        self._report_started = data.report_started
        self._release = data.release
        self._cleanup_lock = threading.Lock()
        self._cleaned = False

    def _get_lookup(self) -> SkillLookup:
        with self._lookup_lock:
            if self._lookup is None:
                self._lookup = SkillLookup(self._payload, _skills=self.skills)
            return self._lookup

    def skill_tools(
        self,
    ) -> tuple[Callable[[], list[dict[str, Any]]], Callable[[str, str | None], str]]:
        """Return ``(list_acclimate_skills, read_acclimate_skill)`` tool callables."""
        lookup = self._get_lookup()
        return make_skill_tool_callables(lookup.list_skills, lookup.read_skill)

    def report_started(self) -> DeliveryReceiptRequest | None:
        return self._report_started()

    def cleanup(self) -> None:
        with self._cleanup_lock:
            if self._cleaned:
                return
            self._release()
            self._cleaned = True

    async def acleanup(self) -> None:
        await run_cleanup_async(self.cleanup)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args: Any) -> None:
        self.cleanup()

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.acleanup()


__all__ = ["DeliveryInput", "PreparedInProcessVersion"]

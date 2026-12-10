"""Acclimate integration for PydanticAI (`pydantic-ai`)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from . import (
    DeliveryInput,
    PreparedInProcessVersion,
    _PreparedInProcessData,
    _prepare_in_process,
)


class PreparedPydanticAiVersion(PreparedInProcessVersion):
    """Prepared Acclimate bundle for PydanticAI (`Agent`, `@agent.instructions`, toolsets)."""

    def __init__(self, data: _PreparedInProcessData):
        super().__init__(data)
        self.telemetry_attributes = data.telemetry

    def instructions(self, ctx: Any = None) -> str:
        """Instructions provider compatible with `Agent(instructions=...)` and `@agent.instructions`."""
        del ctx
        self._report_started()
        return self.system_prompt


def prepare(
    source: DeliveryInput,
    *,
    include_skills_in_prompt: bool = True,
    approved_memory_paths: Sequence[str] | None = None,
) -> PreparedPydanticAiVersion:
    """Prepare a verified Acclimate bundle for PydanticAI."""
    data = _prepare_in_process(
        source,
        include_skills_in_prompt=include_skills_in_prompt,
        approved_memory_paths=approved_memory_paths,
    )
    return PreparedPydanticAiVersion(data)


__all__ = ["PreparedPydanticAiVersion", "prepare"]

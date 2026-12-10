"""Acclimate integration for the OpenAI Agents Python SDK (`openai-agents`)."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from ..types import DeliveryReceiptRequest
from . import (
    DeliveryInput,
    PreparedInProcessVersion,
    _PreparedInProcessData,
    _prepare_in_process,
    run_cleanup_async,
)


def _make_run_hooks(
    report_started: Callable[[], DeliveryReceiptRequest | None],
    cleanup: Callable[[], None],
    *,
    cleanup_on_end: bool = False,
) -> Any:
    """Return an `agents.RunHooks` subclass if installed, else a duck-typed RunHooks object."""
    base_cls: type[Any]
    try:
        from agents import RunHooks as imported_run_hooks  # type: ignore[import-not-found]

        base_cls = imported_run_hooks
    except ImportError:
        base_cls = object

    class _AcclimateRunHooks(base_cls):  # type: ignore[misc]
        async def on_agent_start(self, context: Any = None, agent: Any = None) -> None:
            del context, agent
            report_started()

        async def on_agent_end(
            self, context: Any = None, agent: Any = None, output: Any = None
        ) -> None:
            del context, agent, output
            if cleanup_on_end:
                await run_cleanup_async(cleanup)

        async def on_llm_start(
            self,
            context: Any = None,
            agent: Any = None,
            system_prompt: Any = None,
            input_items: Any = None,
        ) -> None:
            del context, agent, system_prompt, input_items

        async def on_llm_end(
            self, context: Any = None, agent: Any = None, response: Any = None
        ) -> None:
            del context, agent, response

        async def on_handoff(
            self, context: Any = None, from_agent: Any = None, to_agent: Any = None
        ) -> None:
            del context, from_agent, to_agent

        async def on_tool_start(
            self, context: Any = None, agent: Any = None, tool: Any = None
        ) -> None:
            del context, agent, tool

        async def on_tool_end(
            self, context: Any = None, agent: Any = None, tool: Any = None, result: Any = None
        ) -> None:
            del context, agent, tool, result

    return _AcclimateRunHooks()


class PreparedOpenAiAgentsVersion(PreparedInProcessVersion):
    """Prepared Acclimate bundle for `openai-agents` (`Agent`, `Runner`, `RunHooks`)."""

    def __init__(
        self,
        data: _PreparedInProcessData,
        *,
        trace_metadata: dict[str, str],
        cleanup_on_end: bool = False,
    ):
        super().__init__(data)
        self.trace_metadata = trace_metadata
        self._cleanup_on_end = cleanup_on_end

    def instructions(self, context: Any = None, agent: Any = None) -> str:
        """Dynamic instructions callback for `Agent(instructions=prepared.instructions)`."""
        del context, agent
        self._report_started()
        return self.system_prompt

    def run_hooks(self) -> Any:
        """Return an `agents.RunHooks`-compatible lifecycle hooks object for `Runner.run(..., hooks=...)`."""
        return _make_run_hooks(
            self._report_started, self.cleanup, cleanup_on_end=self._cleanup_on_end
        )


def prepare(
    source: DeliveryInput,
    *,
    include_skills_in_prompt: bool = True,
    approved_memory_paths: Sequence[str] | None = None,
    cleanup_on_end: bool = False,
) -> PreparedOpenAiAgentsVersion:
    """Prepare a verified Acclimate bundle for the OpenAI Agents Python SDK."""
    data = _prepare_in_process(
        source,
        include_skills_in_prompt=include_skills_in_prompt,
        approved_memory_paths=approved_memory_paths,
    )
    trace_metadata = {
        key: str(value).lower() if isinstance(value, bool) else str(value)
        for key, value in data.telemetry.items()
    }
    return PreparedOpenAiAgentsVersion(
        data,
        trace_metadata=trace_metadata,
        cleanup_on_end=cleanup_on_end,
    )


__all__ = ["PreparedOpenAiAgentsVersion", "prepare"]

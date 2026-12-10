"""Acclimate integration for LangChain and LangGraph (Python)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

from ..types import DeliveryReceiptRequest
from . import (
    DeliveryInput,
    PreparedInProcessVersion,
    _PreparedInProcessData,
    _prepare_in_process,
)


def _make_callback_handler(report_started: Callable[[], DeliveryReceiptRequest | None]) -> Any:
    """Return a LangChain `BaseCallbackHandler` subclass if installed, else a duck-typed handler."""
    base_cls: type[Any]
    try:
        from langchain_core.callbacks import (  # type: ignore[import-not-found]
            BaseCallbackHandler as imported_base_cls,
        )

        base_cls = imported_base_cls
    except ImportError:
        base_cls = object

    class _AcclimateCallbackHandler(base_cls):  # type: ignore[misc]
        name = "acclimate_delivery_callback"

        def on_chain_start(self, serialized: Any = None, inputs: Any = None, **kwargs: Any) -> None:
            del serialized, inputs, kwargs
            report_started()

        def on_llm_start(self, serialized: Any = None, prompts: Any = None, **kwargs: Any) -> None:
            del serialized, prompts, kwargs
            report_started()

        def on_chat_model_start(
            self, serialized: Any = None, messages: Any = None, **kwargs: Any
        ) -> None:
            del serialized, messages, kwargs
            report_started()

    return _AcclimateCallbackHandler()


class PreparedLangChainVersion(PreparedInProcessVersion):
    """Prepared Acclimate bundle for LangChain and LangGraph runs."""

    def __init__(self, data: _PreparedInProcessData, *, tags: list[str]):
        super().__init__(data)
        self.system_message: tuple[str, str] = ("system", data.system_prompt)
        self.system_message_dict: dict[str, str] = {"role": "system", "content": data.system_prompt}
        self.metadata = data.telemetry
        self.tags = tags

    def callback_handler(self) -> Any:
        """Return a LangChain callback handler that fires `report_started()` on chain/LLM start."""
        return _make_callback_handler(self._report_started)

    def runnable_config(self, base: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """Merge Acclimate metadata, tags, and callback handler into a LangChain `RunnableConfig`."""
        config: dict[str, Any] = dict(base) if base is not None else {}
        existing_meta = config.get("metadata")
        merged_meta = dict(self.metadata)
        if isinstance(existing_meta, Mapping):
            merged_meta.update(existing_meta)
        config["metadata"] = merged_meta

        raw_tags = config.get("tags")
        existing_tags = (
            list(raw_tags)
            if isinstance(raw_tags, Sequence) and not isinstance(raw_tags, (str, bytes))
            else []
        )
        merged_tags = list(dict.fromkeys([*existing_tags, *self.tags]))
        config["tags"] = merged_tags

        handler = self.callback_handler()
        existing_callbacks = config.get("callbacks")
        if (
            existing_callbacks is not None
            and not isinstance(existing_callbacks, (list, tuple, Sequence))
            and hasattr(existing_callbacks, "copy")
            and callable(existing_callbacks.copy)
            and hasattr(existing_callbacks, "add_handler")
            and callable(existing_callbacks.add_handler)
        ):
            copied = existing_callbacks.copy()
            copied.add_handler(handler)
            config["callbacks"] = copied
        elif isinstance(existing_callbacks, Sequence) and not isinstance(
            existing_callbacks, (str, bytes)
        ):
            config["callbacks"] = [*existing_callbacks, handler]
        else:
            config["callbacks"] = [handler]
        return config


def prepare(
    source: DeliveryInput,
    *,
    include_skills_in_prompt: bool = True,
    approved_memory_paths: Sequence[str] | None = None,
) -> PreparedLangChainVersion:
    """Prepare a verified Acclimate bundle for LangChain and LangGraph."""
    data = _prepare_in_process(
        source,
        include_skills_in_prompt=include_skills_in_prompt,
        approved_memory_paths=approved_memory_paths,
    )
    verified = data.verified
    tags = [
        "acclimate",
        f"acclimate:bundle:{verified['version']['bundleId']}",
        f"acclimate:version:{verified['version']['id']}",
    ]
    resolution = verified.get("resolution")
    if isinstance(resolution, dict) and isinstance(resolution.get("channel"), str):
        tags.append(f"acclimate:channel:{resolution['channel']}")
    return PreparedLangChainVersion(data, tags=tags)


__all__ = ["PreparedLangChainVersion", "prepare"]

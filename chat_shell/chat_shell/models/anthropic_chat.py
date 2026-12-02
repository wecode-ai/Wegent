# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Anthropic chat model adapter for streaming from compatible providers."""

from anthropic.types import RawMessageStreamEvent
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import AIMessageChunk
from pydantic import RootModel


class AnthropicChatModel(ChatAnthropic):
    """Accept context management metadata on standard message delta events."""

    def _make_message_chunk_from_anthropic_event(
        self,
        event: RawMessageStreamEvent,
        *,
        stream_usage: bool = True,
        coerce_content_to_string: bool,
        block_start_event: RawMessageStreamEvent | None = None,
    ) -> tuple[AIMessageChunk | None, RawMessageStreamEvent | None]:
        if event.type == "message_delta" and stream_usage:
            context_management = getattr(event, "context_management", None)
            if isinstance(context_management, dict) and context_management:
                # The Anthropic SDK leaves extras on standard events as raw
                # dictionaries. LangChain expects this metadata to support
                # model_dump(). Preserve the entire mapping for serialization.
                event = event.model_copy(
                    update={"context_management": RootModel(context_management)}
                )
        return super()._make_message_chunk_from_anthropic_event(
            event,
            stream_usage=stream_usage,
            coerce_content_to_string=coerce_content_to_string,
            block_start_event=block_start_event,
        )

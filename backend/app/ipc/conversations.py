# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Private batch reads from the co-located Rust task service."""

from pydantic import BaseModel, TypeAdapter

from app.ipc.client import post


class ConversationPair(BaseModel):
    task_id: int
    subtask_id: int
    user_prompt: str | None
    assistant_answer: str | None


_PAIRS = TypeAdapter(dict[int, ConversationPair])


def conversation_pairs(
    path: str, anchors: list[dict[str, int]]
) -> dict[int, ConversationPair]:
    if not anchors:
        return {}
    return _PAIRS.validate_json(
        post(path, "/uds/tasks/conversation-pairs", {"anchors": anchors})
    )

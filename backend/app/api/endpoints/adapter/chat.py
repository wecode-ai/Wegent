# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Chat Shell API endpoints.

Provides streaming chat API for Chat Shell type, bypassing Docker Executor.

Business logic has been extracted to services/chat/ modules:
- config/: Chat configuration and model resolution
- storage/: Task and subtask creation
- trigger/: AI response triggering
- correction/: AI correction functionality
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, model_validator
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core import security
from app.models.kind import Kind
from app.models.subtask import SubtaskRole
from app.models.task import TaskResource
from app.models.user import User
from app.services.chat.config import (
    get_team_first_bot_shell_type,
)
from app.services.chat.correction import (
    apply_correction_to_subtask,
    build_chat_history,
    delete_correction_from_subtask,
    evaluate_and_save_correction,
    get_existing_correction,
)
from app.stores.tasks import subtask_store, task_access_store, task_store

logger = logging.getLogger(__name__)

router = APIRouter()


class StreamChatRequest(BaseModel):
    """Request body for streaming chat."""

    message: str
    team_id: int
    task_id: Optional[int] = None  # Optional for multi-turn conversations
    title: Optional[str] = None  # Optional custom title for new tasks
    model_id: Optional[str] = None  # Optional model override
    force_override_bot_model: bool = False
    attachment_id: Optional[int] = None  # Optional attachment ID for file upload
    # Web search toggle
    enable_web_search: bool = False  # Enable web search for this message
    search_engine: Optional[str] = None  # Search engine to use
    # Clarification mode toggle
    enable_clarification: bool = False  # Enable clarification mode for this message
    # Git info (optional, for record keeping)
    git_url: Optional[str] = None
    git_repo: Optional[str] = None
    git_repo_id: Optional[int] = None
    git_domain: Optional[str] = None
    branch_name: Optional[str] = None
    # Resume/reconnect parameters for offset-based streaming
    subtask_id: Optional[int] = None  # For resuming an existing stream
    offset: Optional[int] = None  # Character offset for resuming (0 = new stream)
    # Group chat flag
    is_group_chat: bool = False  # Whether this is a group chat

    @model_validator(mode="after")
    def default_model_selection_to_override(self) -> "StreamChatRequest":
        """Treat an explicit model_id as an override selection."""
        if self.model_id:
            self.force_override_bot_model = True
        return self


# AI Correction Feature
class CorrectionRequest(BaseModel):
    """Request body for AI correction."""

    task_id: int
    message_id: int
    original_question: str
    original_answer: str
    correction_model_id: str
    force_retry: bool = False  # Force re-evaluation even if correction exists
    enable_web_search: bool = False  # Enable web search tool for fact verification
    search_engine: Optional[str] = None  # Search engine name to use


class ApplyCorrectionRequest(BaseModel):
    """Request body for applying correction to replace AI message."""

    improved_answer: str

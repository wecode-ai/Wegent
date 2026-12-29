# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Value objects shared by local and IPC background task execution."""

from dataclasses import dataclass
from typing import Any, Dict, Optional


@dataclass
class BackgroundTaskConfig:
    """Background task configuration."""

    task_type: str  # "summary", "tagging", "review", etc.
    summary_type: Optional[str] = None  # "document" | "knowledge_base"
    document_id: Optional[int] = None
    knowledge_base_id: Optional[int] = None
    # Model configuration (optional, defaults to environment variable config)
    model_config: Optional[Dict[str, Any]] = None


@dataclass
class BackgroundTaskResult:
    """Background task result."""

    success: bool
    task_id: int
    subtask_id: int
    raw_content: str  # LLM raw output
    parsed_content: Optional[Dict[str, Any]] = None  # Parsed JSON content
    error: Optional[str] = None

# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

from dataclasses import dataclass
from typing import Optional


@dataclass
class TaskTokenInfo:
    """Decoded task token information."""

    task_id: int
    subtask_id: int
    user_id: int
    user_name: str
    dispatch_id: Optional[str] = None
    dispatch_role: Optional[str] = None
    manager_agent_id: Optional[str] = None
    device_manager_execution_id: Optional[int] = None
    expire_at: Optional[int] = None
    project_group_execution: Optional[bool] = False
    personal_runtime_control: bool = False

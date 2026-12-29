# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Task creation payload for Code Wiki."""


from typing import Any, List, Optional

from pydantic import BaseModel, Field, model_validator

from app.core.constants import CLIENT_ORIGIN_FRONTEND, SUPPORTED_CLIENT_ORIGINS


class SkillRef(BaseModel):
    """Skill reference retaining the canonical ID across shared bindings."""

    skill_id: Optional[int] = Field(default=None, gt=0)
    name: str
    namespace: str
    is_public: bool


class TaskCreate(BaseModel):
    """Task creation model"""

    title: Optional[str] = None
    team_id: Optional[int] = None
    team_name: Optional[str] = None
    team_namespace: Optional[str] = None
    git_url: Optional[str] = ""
    git_repo: Optional[str] = ""
    git_repo_id: Optional[int] = 0
    git_domain: Optional[str] = ""
    branch_name: Optional[str] = ""
    prompt: str
    type: Optional[str] = "online"  # online、offline
    task_type: Optional[str] = "chat"  # chat、code
    auto_delete_executor: Optional[str] = "false"  # true、fasle
    source: Optional[str] = "web"
    client_origin: str = CLIENT_ORIGIN_FRONTEND
    project_id: Optional[int] = 0
    # Model selection fields
    model_id: Optional[str] = None  # Model name (not database ID)
    force_override_bot_model: Optional[bool] = False
    force_override_bot_model_type: Optional[str] = (
        None  # Model type: 'public', 'user', 'group'
    )
    model_options: Optional[dict[str, Any]] = None
    # API key name field
    api_key_name: Optional[str] = None  # API key name used for this request

    # Skill selection (user-selected skills for this message)
    # Backend determines preload vs download based on executor type
    additional_skills: Optional[List[SkillRef]] = None

    @model_validator(mode="after")
    def default_model_selection_to_override(self) -> "TaskCreate":
        """Treat an explicit model_id as an override selection."""
        if self.model_id:
            self.force_override_bot_model = True
        if self.client_origin not in SUPPORTED_CLIENT_ORIGINS:
            raise ValueError("Unsupported client_origin")
        return self


MAX_TASK_DELETE_BATCH_SIZE = 50

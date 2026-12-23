# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Project API endpoints for managing projects and project-task associations.

Projects are containers for organizing tasks. Each task can belong to one project.
"""

from typing import Annotated, Literal

from fastapi import APIRouter, Body, Depends, HTTPException, Path, Query, status
from pydantic import Field
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.constants import CLIENT_ORIGIN_FRONTEND, SUPPORTED_CLIENT_ORIGINS
from app.core.security import get_current_user
from app.models.user import User
from app.schemas.project import (
    AddTaskToProjectResponse,
    GitWorkspaceProjectCreate,
    GitWorkspaceProjectResponse,
    ProjectConversationCreate,
    ProjectConversationResponse,
    ProjectCreate,
    ProjectDeviceSessionCreate,
    ProjectDeviceSessionResponse,
    ProjectResponse,
    ProjectTaskCreate,
    ProjectTaskDeletionCount,
    ProjectTaskDeletionScope,
    ProjectTaskDeletionStatus,
    ProjectTaskListResponse,
    ProjectWithTasksResponse,
    ProjectWorktreeDeleteResponse,
    ProjectWorktreeListResponse,
    RemoveTaskFromProjectResponse,
)
from app.schemas.task import MAX_TASK_DELETE_BATCH_SIZE, TaskArchiveBatchResponse
from app.services import (
    project_device_session_service,
    project_service,
    project_task_queries,
)

router = APIRouter()

ClientOriginQuery = Annotated[
    str,
    Query(
        pattern=f"^({'|'.join(SUPPORTED_CLIENT_ORIGINS)})$",
        description="Client surface to scope projects and project chats",
    ),
]


# ============================================================================
# Project-Task association routes
# ============================================================================

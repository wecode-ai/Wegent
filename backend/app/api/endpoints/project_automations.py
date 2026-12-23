# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wework project automation endpoints."""

from fastapi import APIRouter, Depends, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_current_user, get_current_user_jwt_apikey_tasktoken
from app.models.user import User
from app.schemas.project_automation import (
    ProjectAutomationCreate,
    ProjectAutomationDeleteView,
    ProjectAutomationRunView,
    ProjectAutomationUpdate,
    ProjectAutomationView,
    ProjectAutomationWorkflowMigration,
    ProjectAutomationWorkflowMigrationView,
)
from app.schemas.workspace import (
    CollaborationGroupCreate,
    CollaborationGroupListResponse,
    CollaborationGroupResponse,
    CollaborationGroupUpdate,
)
from app.services.project_automations import (
    project_automation_service,
)
from app.services.workspaces.service import workspace_service

router = APIRouter()
reference_router = APIRouter()


@reference_router.get(
    "/{project_id}/collaboration-groups",
    response_model=CollaborationGroupListResponse,
)
def list_project_collaboration_groups(
    project_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CollaborationGroupListResponse:
    return CollaborationGroupListResponse(
        items=[
            CollaborationGroupResponse.model_validate(group)
            for group in workspace_service.list_project_collaboration_groups(
                db, project_id, current_user.id
            )
        ]
    )


@reference_router.post(
    "/{project_id}/collaboration-groups",
    response_model=CollaborationGroupResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_project_collaboration_group(
    project_id: int,
    values: CollaborationGroupCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> CollaborationGroupResponse:
    return CollaborationGroupResponse.model_validate(
        workspace_service.create_project_collaboration_group(
            db, project_id, current_user.id, values
        )
    )


def add_project_collaboration_group(
    project_id: int,
    group_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> CollaborationGroupResponse:
    return CollaborationGroupResponse.model_validate(
        workspace_service.add_project_collaboration_group(
            db, project_id, group_id, current_user.id
        )
    )


@reference_router.patch(
    "/{project_id}/collaboration-groups/{group_id}",
    response_model=CollaborationGroupResponse,
)
def update_project_collaboration_group(
    project_id: int,
    group_id: int,
    values: CollaborationGroupUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> CollaborationGroupResponse:
    return CollaborationGroupResponse.model_validate(
        workspace_service.update_project_collaboration_group(
            db,
            project_id,
            group_id,
            current_user.id,
            values,
        )
    )


def remove_project_collaboration_group(
    project_id: int,
    group_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> None:
    workspace_service.remove_project_collaboration_group(
        db, project_id, group_id, current_user.id
    )


@reference_router.get(
    "/{project_id}/automations", response_model=list[ProjectAutomationView]
)
def list_automations(
    project_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[ProjectAutomationView]:
    return project_automation_service.list(db, project_id, current_user.id)


def migrate_workflow_automation(
    project_id: str,
    values: ProjectAutomationWorkflowMigration,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationWorkflowMigrationView:
    return project_automation_service.migrate_workflow(
        db,
        project_id,
        current_user.id,
        values,
    )


@reference_router.post(
    "/{project_id}/automations",
    response_model=ProjectAutomationView,
    status_code=status.HTTP_201_CREATED,
)
def create_automation(
    project_id: str,
    values: ProjectAutomationCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationView:
    return project_automation_service.create(db, project_id, current_user.id, values)


@reference_router.patch(
    "/{project_id}/automations/{automation_id}", response_model=ProjectAutomationView
)
def update_automation(
    project_id: str,
    automation_id: str,
    values: ProjectAutomationUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationView:
    return project_automation_service.update(
        db, project_id, automation_id, current_user.id, values
    )


@reference_router.delete(
    "/{project_id}/automations/{automation_id}",
    response_model=ProjectAutomationDeleteView,
)
def delete_automation(
    project_id: str,
    automation_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationDeleteView:
    return project_automation_service.delete(
        db,
        project_id,
        automation_id,
        current_user.id,
    )


async def run_automation(
    project_id: str,
    automation_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationRunView:
    return await project_automation_service.run_now(
        db, project_id, automation_id, current_user.id
    )


def list_runs(
    project_id: str,
    automation_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[ProjectAutomationRunView]:
    return project_automation_service.list_runs(
        db, project_id, automation_id, current_user.id
    )


async def cancel_run(
    project_id: str,
    run_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationRunView:
    return await project_automation_service.cancel_run(
        db, project_id, run_id, current_user.id
    )


async def retry_run(
    project_id: str,
    run_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> ProjectAutomationRunView:
    return await project_automation_service.retry_run(
        db, project_id, run_id, current_user.id
    )

# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Collaboration Workspace API shared by Wegent and Wework clients."""

import logging
from time import perf_counter
from typing import Literal

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.api.router import standalone_route
from app.core.async_utils import run_in_threadpool_with_cleanup
from app.core.security import (
    get_current_user_jwt_apikey_tasktoken,
    get_personal_resource_user,
)
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.cloud_project import (
    CloudProjectCreate,
    CloudProjectListResponse,
    CloudProjectResponse,
)
from app.schemas.runner_routing import WorkspaceRunnerCreate
from app.schemas.workspace import (
    CollaborationGroupCreate,
    CollaborationGroupListResponse,
    CollaborationGroupResponse,
    CollaborationGroupUpdate,
    ExecutionEnvironmentInitialize,
    PersonalResourcesResponse,
    WorkspaceAgentCreate,
    WorkspaceAgentListResponse,
    WorkspaceAgentResponse,
    WorkspaceCreate,
    WorkspaceExecutionEnvironmentCreate,
    WorkspaceExecutionEnvironmentListResponse,
    WorkspaceExecutionEnvironmentResponse,
    WorkspaceMemberCreate,
    WorkspaceMemberListResponse,
    WorkspaceMemberResponse,
    WorkspaceMemberUpdate,
    WorkspaceNavigationContextResponse,
    WorkspaceOwnershipTransfer,
    WorkspaceResponse,
    WorkspaceUpdate,
)
from app.services.cloud_projects.responses import (
    list_project_responses,
)
from app.services.cloud_projects.responses import project_response as _project_response
from app.services.cloud_projects.service import cloud_project_service
from app.services.workspaces.agent_market import list_agent_market
from app.services.workspaces.service import workspace_service
from shared.telemetry.decorators import trace_sync

router = APIRouter()
resources_router = APIRouter()
logger = logging.getLogger(__name__)


# @router.post("/{workspace_id}/transfer-ownership", response_model=WorkspaceResponse)
def transfer_workspace_ownership(
    workspace_id: int,
    values: WorkspaceOwnershipTransfer,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
):
    workspace = workspace_service.transfer_ownership(
        db, workspace_id, current_user.id, values
    )
    return _response(db, workspace, current_user)


def _response(
    db: Session,
    workspace: object,
    current_user: User,
) -> WorkspaceResponse:
    role = workspace_service.access(db, int(workspace.id), current_user.id).role
    return WorkspaceResponse.model_validate(
        {
            **workspace.__dict__,
            "access_role": role,
            **workspace_service.summary_counts(db, int(workspace.id)),
        }
    )


# @standalone_route(
#     resources_router.get(
#         "", response_model=PersonalResourcesResponse, response_model_exclude_unset=True
#     )
# )
async def list_personal_resources(
    project_id: str | None = Query(
        None, description="Restrict the resource picker to this project."
    ),
    group_id: int | None = Query(
        None, gt=0, le=2**63 - 1, description="Include the selected group's roster."
    ),
    catalog: Literal["agents", "groups"] | None = Query(
        None,
        description="Request only the authorized entries for a collaboration picker.",
    ),
    include_activity: bool = Query(False),
    include_readiness: bool = Query(
        True,
        description=(
            "Resolve execution readiness for every Agent. Catalog clients should "
            "disable this to omit unused binding expansions and return unchecked status."
        ),
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_personal_resource_user),
) -> PersonalResourcesResponse:
    """Discover the Agent market or personal resources in the current user scope."""
    if catalog == "groups":
        groups = await run_in_threadpool_with_cleanup(
            workspace_service.list_issue_groups,
            db,
            current_user.id,
            project_id,
            group_id,
        )
        return PersonalResourcesResponse(
            agents=[], execution_environments=[], collaboration_groups=groups
        )
    if catalog == "agents":
        agents = await run_in_threadpool_with_cleanup(
            list_agent_market, db, current_user.id, project_id, include_activity
        )
        return PersonalResourcesResponse(agents=agents, execution_environments=[])
    return PersonalResourcesResponse.model_validate(
        await workspace_service.list_personal_resources(
            db, current_user.id, include_readiness=include_readiness
        )
    )


# @standalone_route(
#     router.post(
#         "", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED
#     )
# )
@trace_sync(span_name="workspaces.create", tracer_name="backend.workspaces")
def create_workspace(
    values: WorkspaceCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceResponse:
    started = perf_counter()
    user_id = current_user.id
    workspace = workspace_service.create(db, user_id, values)
    persisted = perf_counter()
    # Creation commits only the new workspace and its owner membership. Return
    # that transaction's snapshot without scanning unrelated resources.
    response = WorkspaceResponse.model_validate(
        {**workspace.__dict__, "access_role": BaseRole.Owner, "member_count": 1}
    )
    logger.info(
        "Workspace created: workspace_id=%s user_id=%s persist_ms=%.1f response_ms=%.1f",
        workspace.id,
        user_id,
        (persisted - started) * 1000,
        (perf_counter() - persisted) * 1000,
    )
    return response


# @standalone_route(router.get("/{workspace_id}", response_model=WorkspaceResponse))
def get_workspace(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceResponse:
    workspace = workspace_service.get(db, workspace_id, current_user.id)
    return _response(db, workspace, current_user)


# @router.get(
#     "/{workspace_id}/navigation-context",
#     response_model=WorkspaceNavigationContextResponse,
# )
def get_workspace_navigation_context(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceNavigationContextResponse:
    workspace = workspace_service.navigation_context(
        db,
        workspace_id,
        current_user.id,
    )
    return WorkspaceNavigationContextResponse.model_validate(workspace)


# @router.patch("/{workspace_id}", response_model=WorkspaceResponse)
def update_workspace(
    workspace_id: int,
    values: WorkspaceUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceResponse:
    workspace = workspace_service.update(db, workspace_id, current_user.id, values)
    return _response(db, workspace, current_user)


# @router.delete("/{workspace_id}", status_code=status.HTTP_204_NO_CONTENT)
def archive_workspace(
    workspace_id: int,
    version: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> None:
    workspace_service.archive(db, workspace_id, current_user.id, version)


# @standalone_route(
#     router.get(
#         "/{workspace_id}/members",
#         response_model=WorkspaceMemberListResponse,
#     )
# )
def list_workspace_members(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceMemberListResponse:
    return WorkspaceMemberListResponse(
        items=[
            WorkspaceMemberResponse.model_validate(member)
            for member in workspace_service.list_members(
                db, workspace_id, current_user.id
            )
        ]
    )


# @standalone_route(
#     router.post(
#         "/{workspace_id}/members",
#         response_model=WorkspaceMemberResponse,
#         status_code=status.HTTP_201_CREATED,
#     )
# )
def add_workspace_member(
    workspace_id: int,
    values: WorkspaceMemberCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceMemberResponse:
    return WorkspaceMemberResponse.model_validate(
        workspace_service.add_member(db, workspace_id, current_user.id, values)
    )


# @router.patch(
#     "/{workspace_id}/members/{member_user_id}",
#     response_model=WorkspaceMemberResponse,
# )
def update_workspace_member(
    workspace_id: int,
    member_user_id: int,
    values: WorkspaceMemberUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceMemberResponse:
    return WorkspaceMemberResponse.model_validate(
        workspace_service.update_member(
            db,
            workspace_id,
            member_user_id,
            current_user.id,
            values,
        )
    )


# @router.delete(
#     "/{workspace_id}/members/{member_user_id}",
#     status_code=status.HTTP_204_NO_CONTENT,
# )
def remove_workspace_member(
    workspace_id: int,
    member_user_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> None:
    workspace_service.remove_member(db, workspace_id, member_user_id, current_user.id)


# @standalone_route(
#     router.get(
#         "/{workspace_id}/agents",
#         response_model=WorkspaceAgentListResponse,
#     )
# )
def list_workspace_agents(
    workspace_id: int,
    include_readiness: bool = Query(default=True),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceAgentListResponse:
    return WorkspaceAgentListResponse(
        items=[
            WorkspaceAgentResponse.model_validate(agent)
            for agent in workspace_service.list_agents(
                db, workspace_id, current_user.id, include_readiness=include_readiness
            )
        ]
    )


# @standalone_route(
#     router.post(
#         "/{workspace_id}/agents",
#         response_model=WorkspaceAgentResponse,
#         status_code=status.HTTP_201_CREATED,
#     )
# )
def add_workspace_agent(
    workspace_id: int,
    values: WorkspaceAgentCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceAgentResponse:
    return WorkspaceAgentResponse.model_validate(
        workspace_service.add_agent(db, workspace_id, current_user.id, values)
    )


# @standalone_route(
#     router.delete(
#         "/{workspace_id}/agents/{team_id}",
#         status_code=status.HTTP_204_NO_CONTENT,
#     )
# )
def remove_workspace_agent(
    workspace_id: int,
    team_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> None:
    workspace_service.remove_agent(db, workspace_id, team_id, current_user.id)


# @standalone_route(
#     router.get(
#         "/{workspace_id}/collaboration-groups",
#         response_model=CollaborationGroupListResponse,
#     )
# )
def list_workspace_collaboration_groups(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CollaborationGroupListResponse:
    return CollaborationGroupListResponse(
        items=[
            CollaborationGroupResponse.model_validate(group)
            for group in workspace_service.list_collaboration_groups(
                db, workspace_id, current_user.id
            )
        ]
    )


# @router.post(
#     "/{workspace_id}/collaboration-groups",
#     response_model=CollaborationGroupResponse,
#     status_code=status.HTTP_201_CREATED,
# )
def create_workspace_collaboration_group(
    workspace_id: int,
    values: CollaborationGroupCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CollaborationGroupResponse:
    return CollaborationGroupResponse.model_validate(
        workspace_service.create_collaboration_group(
            db, workspace_id, current_user.id, values
        )
    )


# @router.patch(
#     "/{workspace_id}/collaboration-groups/{group_id}",
#     response_model=CollaborationGroupResponse,
# )
def update_workspace_collaboration_group(
    workspace_id: int,
    group_id: int,
    values: CollaborationGroupUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CollaborationGroupResponse:
    return CollaborationGroupResponse.model_validate(
        workspace_service.update_collaboration_group(
            db, workspace_id, group_id, current_user.id, values
        )
    )


# @router.delete(
#     "/{workspace_id}/collaboration-groups/{group_id}",
#     status_code=status.HTTP_204_NO_CONTENT,
# )
def remove_workspace_collaboration_group(
    workspace_id: int,
    group_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> None:
    workspace_service.remove_collaboration_group(
        db, workspace_id, group_id, current_user.id
    )


# @standalone_route(
#     router.get(
#         "/{workspace_id}/execution-environments",
#         response_model=WorkspaceExecutionEnvironmentListResponse,
#     )
# )
async def list_workspace_execution_environments(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceExecutionEnvironmentListResponse:
    return WorkspaceExecutionEnvironmentListResponse(
        items=[
            WorkspaceExecutionEnvironmentResponse.model_validate(environment)
            for environment in await workspace_service.list_execution_environments(
                db, workspace_id, current_user.id
            )
        ]
    )


# @router.post(
#     "/{workspace_id}/execution-environments",
#     response_model=WorkspaceExecutionEnvironmentResponse,
#     status_code=status.HTTP_201_CREATED,
# )
async def add_workspace_execution_environment(
    workspace_id: int,
    values: WorkspaceExecutionEnvironmentCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceExecutionEnvironmentResponse:
    return WorkspaceExecutionEnvironmentResponse.model_validate(
        await workspace_service.add_execution_environment(
            db, workspace_id, current_user.id, values
        )
    )


# @router.delete(
#     "/{workspace_id}/execution-environments/{device_id}",
#     status_code=status.HTTP_204_NO_CONTENT,
# )
def remove_workspace_execution_environment(
    workspace_id: int,
    device_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> None:
    workspace_service.remove_execution_environment(
        db, workspace_id, device_id, current_user.id
    )


# @router.post(
#     "/{workspace_id}/execution-environment/initialize",
#     response_model=WorkspaceResponse,
# )
async def initialize_workspace_execution_environment(
    workspace_id: int,
    values: ExecutionEnvironmentInitialize,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> WorkspaceResponse:
    workspace = await workspace_service.initialize_execution_environment(
        db,
        workspace_id,
        values.device_id,
        current_user.id,
        values.version,
    )
    return _response(db, workspace, current_user)


# @router.get(
#     "/{workspace_id}/projects",
#     response_model=CloudProjectListResponse,
# )
def list_workspace_projects(
    workspace_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CloudProjectListResponse:
    return CloudProjectListResponse(
        items=list_project_responses(db, current_user, workspace_id)
    )


# @router.post(
#     "/{workspace_id}/projects",
#     response_model=CloudProjectResponse,
#     status_code=status.HTTP_201_CREATED,
# )
def create_workspace_project(
    workspace_id: int,
    values: CloudProjectCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> CloudProjectResponse:
    project = cloud_project_service.create(
        db,
        current_user.id,
        values.model_copy(update={"workspace_id": str(workspace_id)}),
    )
    return _project_response(db, project, current_user)


# @standalone_route(resources_router.get("/execution-environments"))
async def list_runner_catalog(
    project_id: str | None = None,
    device_id: str | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
):
    from app.services.runner_catalog import environment_catalog

    return await environment_catalog(db, current_user.id, project_id, device_id)


# @router.post("/{workspace_id}/runners", status_code=201)
def create_workspace_runner(
    workspace_id: int,
    values: WorkspaceRunnerCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
):
    from app.services.workspaces.runner_registration import register_runner

    return register_runner(db, workspace_id, current_user.id, values.name)


# @router.delete("/{workspace_id}/runners/{environment_id}", status_code=204)
async def revoke_workspace_runner(
    workspace_id: int,
    environment_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user_jwt_apikey_tasktoken),
):
    from app.core.socketio import get_sio
    from app.services.device_service import device_service
    from app.services.workspaces.runner_registration import revoke_runner

    device = revoke_runner(db, workspace_id, current_user.id, environment_id)
    online = await device_service.get_device_online_info(device.user_id, device.name)
    if online and online.get("socket_id"):
        await get_sio().disconnect(online["socket_id"], namespace="/local-executor")

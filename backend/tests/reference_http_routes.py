# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Test-only HTTP contracts for retired handlers. Never modify production routers."""

from copy import copy

from fastapi import APIRouter, Depends

from app.api.endpoints import (
    attachments_open,
    cloud_projects,
    connector_app_projection,
    connector_apps,
    deliveries,
    devices,
    groups,
    plugin_connections,
    project_automations,
    project_incoming_hooks,
    runtime_profiles,
    runtime_work,
    share,
    wework_transcripts,
    workspaces,
)
from app.api.endpoints.adapter import attachments, bots, models, teams
from app.api.endpoints.admin import connector_apps as admin_connector_apps
from app.api.endpoints.internal import workspace_archives
from app.api.endpoints.kind import skills


def reference_router(source: APIRouter) -> APIRouter:
    """Keep the original dependencies and prefix on an isolated copy."""
    r = copy(source)
    r.routes = []
    if source is connector_apps.router:
        r.delete(
            "/{slug}/connection", status_code=connector_apps.status.HTTP_204_NO_CONTENT
        )(connector_apps.disconnect_connector)
        return r
    if source is plugin_connections.router:
        r.get(
            "", response_model=list[plugin_connections.PluginAccountConnectionResponse]
        )(plugin_connections.list_connections)
        return r
    if source is connector_app_projection.router:
        r.get(
            "/list", response_model=connector_app_projection.ConnectorAppListResponse
        )(connector_app_projection.list_apps)
        r.post(
            "/read", response_model=connector_app_projection.ConnectorAppReadResponse
        )(connector_app_projection.read_apps)
        return r
    if source is admin_connector_apps.router:
        r.post(
            "",
            response_model=admin_connector_apps.ConnectorAppAdminResponse,
            status_code=201,
        )(admin_connector_apps.create_connector_app)
        r.post(
            "/{app_id}/tools/discover",
            response_model=admin_connector_apps.ConnectorToolListResponse,
        )(admin_connector_apps.discover_connector_tools)
        r.post(
            "/{app_id}/tools/test",
            response_model=admin_connector_apps.ConnectorToolCallResponse,
        )(admin_connector_apps.test_connector_tool)
        r.patch(
            "/{app_id}", response_model=admin_connector_apps.ConnectorAppAdminResponse
        )(admin_connector_apps.update_connector_app)
        r.delete(
            "/{app_id}", status_code=admin_connector_apps.status.HTTP_204_NO_CONTENT
        )(admin_connector_apps.delete_connector_app)
        return r
    if source is groups.router:
        r.get("/search", response_model=groups.GroupListResponse)(
            groups.search_groups_endpoint
        )
        r.post(
            "",
            response_model=groups.GroupResponse,
            status_code=groups.status.HTTP_201_CREATED,
        )(groups.create_group_endpoint)
        r.get(
            "/{group_name:path}/members",
            response_model=list[groups.GroupMemberResponse],
        )(groups.list_members)
        r.post(
            "/{group_name:path}/members",
            response_model=groups.GroupMemberResponse,
            status_code=groups.status.HTTP_201_CREATED,
        )(groups.add_member_endpoint)
        r.post(
            "/{group_name:path}/transfer-ownership", response_model=groups.GroupResponse
        )(groups.transfer_ownership_endpoint)
        r.get("/{group_name:path}", response_model=groups.GroupResponse)(
            groups.get_group_endpoint
        )
        r.put("/{group_name:path}", response_model=groups.GroupResponse)(
            groups.update_group_endpoint
        )
        r.delete("/{group_name:path}", status_code=groups.status.HTTP_204_NO_CONTENT)(
            groups.delete_group_endpoint
        )
        return r
    if source is cloud_projects.cloud_only_router:
        r.post(
            "",
            response_model=cloud_projects.CloudProjectResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.create_cloud_project)
        r.patch("/{project_id}", response_model=cloud_projects.CloudProjectResponse)(
            cloud_projects.update_cloud_project
        )
        r.get(
            "/files/{file_id}/access",
            response_model=cloud_projects.CloudFileAccessResponse,
        )(cloud_projects.access_cloud_file)
        return r
    if source is cloud_projects.reference_router:
        r.post(
            "",
            response_model=cloud_projects.CloudProjectResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.create_cloud_project)
        r.patch("/{project_id}", response_model=cloud_projects.CloudProjectResponse)(
            cloud_projects.update_cloud_project
        )
        r.get(
            "/files/{file_id}/access",
            response_model=cloud_projects.CloudFileAccessResponse,
        )(cloud_projects.access_cloud_file)
        r.post(
            "/{project_id}/execution-environments",
            response_model=cloud_projects.WorkspaceExecutionEnvironmentResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.add_project_execution_environment)
        r.get(
            "/{project_id}/chat-agents",
            response_model=list[cloud_projects.ProjectChatAgentView],
        )(cloud_projects.list_project_chat_agents)
        r.get(
            "/{project_id}/board-snapshot",
            response_model=cloud_projects.ProjectBoardSnapshotResponse,
        )(cloud_projects.get_project_board_snapshot)
        r.post(
            "/{project_id}/chat-agents",
            response_model=cloud_projects.ProjectChatAgentView,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.create_project_chat_agent)
        r.patch(
            "/{project_id}/chat-agents/{agent_id}",
            response_model=cloud_projects.ProjectChatAgentView,
        )(cloud_projects.update_project_chat_agent)
        r.post(
            "/{project_id}/loop-items/{item_id}/assign",
            response_model=cloud_projects.LoopItemResponse,
        )(cloud_projects.assign_loop_item)
        r.post(
            "/{project_id}/members",
            response_model=cloud_projects.CloudProjectMemberResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.add_cloud_project_member)
        r.get(
            "/{project_id}/files", response_model=cloud_projects.CloudFileListResponse
        )(cloud_projects.list_cloud_files)
        r.get(
            "/{project_id}/delivery-files",
            response_model=cloud_projects.ProjectDeliveryFileListResponse,
        )(cloud_projects.list_project_delivery_files)
        return r
    if source is cloud_projects.router:
        r.post(
            "/{project_id}/message-imports",
            response_model=cloud_projects.CollaborationMessageImportResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.import_chat_messages)
        r.post(
            "/{project_id}/execution-environment/initialize",
            response_model=cloud_projects.CloudProjectResponse,
        )(cloud_projects.initialize_project_execution_environment)
        r.delete(
            "/{project_id}", status_code=cloud_projects.status.HTTP_204_NO_CONTENT
        )(cloud_projects.archive_cloud_project)
        r.patch(
            "/{project_id}/members/{member_user_id}",
            response_model=cloud_projects.CloudProjectMemberResponse,
        )(cloud_projects.update_cloud_project_member)
        r.delete(
            "/{project_id}/members/{member_user_id}",
            status_code=cloud_projects.status.HTTP_204_NO_CONTENT,
        )(cloud_projects.remove_cloud_project_member)
        r.post(
            "/{project_id}/folders",
            response_model=cloud_projects.CloudFileResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.create_cloud_folder)
        r.post(
            "/{project_id}/files",
            response_model=cloud_projects.CloudFileResponse,
            status_code=cloud_projects.status.HTTP_201_CREATED,
        )(cloud_projects.upload_cloud_file)
        r.get("/files/{file_id}/content")(cloud_projects.read_cloud_file)
        r.patch("/files/{file_id}", response_model=cloud_projects.CloudFileResponse)(
            cloud_projects.move_cloud_file
        )
        r.delete(
            "/files/{file_id}", status_code=cloud_projects.status.HTTP_204_NO_CONTENT
        )(cloud_projects.delete_cloud_file)
        return r
    if source is cloud_projects.legacy_router:
        r.get("/{project_id}", response_model=cloud_projects.CloudProjectResponse)(
            cloud_projects.get_cloud_project
        )
        return r
    if source is workspaces.router:
        r.post(
            "/{workspace_id}/transfer-ownership",
            response_model=workspaces.WorkspaceResponse,
        )(workspaces.transfer_workspace_ownership)
        r.post(
            "",
            response_model=workspaces.WorkspaceResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.create_workspace)
        r.get("/{workspace_id}", response_model=workspaces.WorkspaceResponse)(
            workspaces.get_workspace
        )
        r.get(
            "/{workspace_id}/navigation-context",
            response_model=workspaces.WorkspaceNavigationContextResponse,
        )(workspaces.get_workspace_navigation_context)
        r.patch("/{workspace_id}", response_model=workspaces.WorkspaceResponse)(
            workspaces.update_workspace
        )
        r.delete("/{workspace_id}", status_code=workspaces.status.HTTP_204_NO_CONTENT)(
            workspaces.archive_workspace
        )
        r.get(
            "/{workspace_id}/members",
            response_model=workspaces.WorkspaceMemberListResponse,
        )(workspaces.list_workspace_members)
        r.post(
            "/{workspace_id}/members",
            response_model=workspaces.WorkspaceMemberResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.add_workspace_member)
        r.delete(
            "/{workspace_id}/members/{member_user_id}",
            status_code=workspaces.status.HTTP_204_NO_CONTENT,
        )(workspaces.remove_workspace_member)
        r.get(
            "/{workspace_id}/agents",
            response_model=workspaces.WorkspaceAgentListResponse,
        )(workspaces.list_workspace_agents)
        r.post(
            "/{workspace_id}/agents",
            response_model=workspaces.WorkspaceAgentResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.add_workspace_agent)
        r.delete(
            "/{workspace_id}/agents/{team_id}",
            status_code=workspaces.status.HTTP_204_NO_CONTENT,
        )(workspaces.remove_workspace_agent)
        r.get(
            "/{workspace_id}/collaboration-groups",
            response_model=workspaces.CollaborationGroupListResponse,
        )(workspaces.list_workspace_collaboration_groups)
        r.post(
            "/{workspace_id}/collaboration-groups",
            response_model=workspaces.CollaborationGroupResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.create_workspace_collaboration_group)
        r.patch(
            "/{workspace_id}/collaboration-groups/{group_id}",
            response_model=workspaces.CollaborationGroupResponse,
        )(workspaces.update_workspace_collaboration_group)
        r.delete(
            "/{workspace_id}/collaboration-groups/{group_id}",
            status_code=workspaces.status.HTTP_204_NO_CONTENT,
        )(workspaces.remove_workspace_collaboration_group)
        r.get(
            "/{workspace_id}/execution-environments",
            response_model=workspaces.WorkspaceExecutionEnvironmentListResponse,
        )(workspaces.list_workspace_execution_environments)
        r.post(
            "/{workspace_id}/execution-environments",
            response_model=workspaces.WorkspaceExecutionEnvironmentResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.add_workspace_execution_environment)
        r.post(
            "/{workspace_id}/execution-environment/initialize",
            response_model=workspaces.WorkspaceResponse,
        )(workspaces.initialize_workspace_execution_environment)
        r.post(
            "/{workspace_id}/projects",
            response_model=workspaces.CloudProjectResponse,
            status_code=workspaces.status.HTTP_201_CREATED,
        )(workspaces.create_workspace_project)
        return r
    if source is workspaces.resources_router:
        r.get(
            "",
            response_model=workspaces.PersonalResourcesResponse,
            response_model_exclude_unset=True,
        )(workspaces.list_personal_resources)
        return r
    if source is project_automations.router:
        r.post(
            "/{project_id}/collaboration-groups/{group_id}",
            response_model=project_automations.CollaborationGroupResponse,
            status_code=project_automations.status.HTTP_201_CREATED,
        )(project_automations.add_project_collaboration_group)
        r.delete(
            "/{project_id}/collaboration-groups/{group_id}",
            status_code=project_automations.status.HTTP_204_NO_CONTENT,
        )(project_automations.remove_project_collaboration_group)
        r.post(
            "/{project_id}/automations/{automation_id}/run",
            response_model=project_automations.ProjectAutomationRunView,
        )(project_automations.run_automation)
        r.get(
            "/{project_id}/automations/{automation_id}/runs",
            response_model=list[project_automations.ProjectAutomationRunView],
        )(project_automations.list_runs)
        return r
    if source is runtime_profiles.router:
        r.post(
            "",
            response_model=runtime_profiles.RuntimeProfileView,
            status_code=runtime_profiles.status.HTTP_201_CREATED,
        )(runtime_profiles.create_runtime_profile)
        return r
    if source is project_incoming_hooks.router:
        r.get(
            "/{project_id}/incoming-hooks",
            response_model=list[project_incoming_hooks.ProjectIncomingHookView],
        )(project_incoming_hooks.list_incoming_hooks)
        r.post(
            "/{project_id}/incoming-hooks",
            response_model=project_incoming_hooks.ProjectIncomingHookView,
            status_code=project_incoming_hooks.status.HTTP_201_CREATED,
        )(project_incoming_hooks.create_incoming_hook)
        r.patch(
            "/{project_id}/incoming-hooks/{hook_id}",
            response_model=project_incoming_hooks.ProjectIncomingHookView,
        )(project_incoming_hooks.update_incoming_hook)
        r.post(
            "/{project_id}/incoming-hooks/{hook_id}/rotate",
            response_model=project_incoming_hooks.ProjectIncomingHookView,
        )(project_incoming_hooks.rotate_incoming_hook)
        r.delete(
            "/{project_id}/incoming-hooks/{hook_id}",
            status_code=project_incoming_hooks.status.HTTP_204_NO_CONTENT,
        )(project_incoming_hooks.delete_incoming_hook)
        r.get(
            "/{project_id}/incoming-hooks/{hook_id}/events",
            response_model=list[project_incoming_hooks.ProjectIncomingEventView],
        )(project_incoming_hooks.list_incoming_events)
        return r
    if source is project_incoming_hooks.public_router:
        r.post(
            "/{token}",
            response_model=project_incoming_hooks.ProjectIncomingReceipt,
            status_code=project_incoming_hooks.status.HTTP_202_ACCEPTED,
        )(project_incoming_hooks.receive_project_incoming_hook)
        return r
    if source is deliveries.router:
        r.get(
            "/cloud-work-items/my-work", response_model=deliveries.MyWorkListResponse
        )(deliveries.list_my_work)
        r.get(
            "/loop-items/{item_id}/collaborators",
            response_model=list[deliveries.LoopItemCollaboratorResponse],
        )(deliveries.list_loop_item_collaborators)
        r.post(
            "/loop-items/{item_id}/collaborators",
            response_model=deliveries.LoopItemCollaboratorResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.add_loop_item_collaborator)
        r.get("/runtime-tasks/loop-item", response_model=deliveries.LoopItemResponse)(
            deliveries.find_runtime_task_loop_item
        )
        r.post(
            "/cloud-projects/{project_id}/tasks",
            response_model=deliveries.LoopItemTaskBindingResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.bind_cloud_project_task)
        r.delete(
            "/runtime-tasks/cloud-context",
            status_code=deliveries.status.HTTP_204_NO_CONTENT,
        )(deliveries.unbind_runtime_task_cloud_context)
        r.post(
            "/cloud-projects/{project_id}/loop-items/reorder",
            response_model=deliveries.LoopItemListResponse,
        )(deliveries.reorder_loop_items)
        r.get(
            "/loop-items/{item_id}", response_model=deliveries.LoopItemDetailResponse
        )(deliveries.get_loop_item)
        r.post(
            "/loop-items/{item_id}/read", response_model=deliveries.LoopItemReadResponse
        )(deliveries.mark_loop_item_read)
        r.patch(
            "/loop-items/{item_id}",
            response_model=deliveries.LoopItemResponse
            | deliveries.LoopItemDetailResponse,
        )(deliveries.update_loop_item)
        r.delete(
            "/loop-items/{item_id}", status_code=deliveries.status.HTTP_204_NO_CONTENT
        )(deliveries.archive_loop_item)
        r.post(
            "/loop-items/{item_id}/restore",
            response_model=deliveries.LoopItemRestoreResponse,
        )(deliveries.restore_loop_item)
        r.post(
            "/loop-items/{item_id}/comments",
            response_model=deliveries.LoopItemCommentResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.add_loop_item_comment)
        r.get(
            "/loop-items/{item_id}/comments",
            response_model=list[deliveries.LoopItemCommentResponse],
        )(deliveries.list_loop_item_comments)
        r.post(
            "/loop-items/{item_id}/assignments",
            response_model=deliveries.IssueAssignmentCreateResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.create_issue_assignment)
        r.delete(
            "/loop-items/{item_id}/assignments/{assignment_id}",
            status_code=deliveries.status.HTTP_204_NO_CONTENT,
        )(deliveries.remove_issue_assignment)
        r.get(
            "/loop-items/{item_id}/attachments",
            response_model=list[deliveries.LoopItemAttachmentResponse],
        )(deliveries.list_loop_item_attachments)
        r.post(
            "/loop-items/{item_id}/attachments",
            response_model=deliveries.LoopItemAttachmentResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.add_loop_item_attachment)
        r.get(
            "/loop-item-attachments/{attachment_id}/access",
            response_model=deliveries.LoopItemAttachmentAccessResponse,
        )(deliveries.access_loop_item_attachment)
        r.get("/loop-item-attachments/{attachment_id}/content")(
            deliveries.read_loop_item_attachment
        )
        r.delete(
            "/loop-item-attachments/{attachment_id}",
            status_code=deliveries.status.HTTP_204_NO_CONTENT,
        )(deliveries.delete_loop_item_attachment)
        r.delete(
            "/loop-items/{item_id}/tasks",
            status_code=deliveries.status.HTTP_204_NO_CONTENT,
        )(deliveries.unbind_loop_item_task)
        r.post(
            "/loop-items/{item_id}/tasks",
            response_model=deliveries.LoopItemTaskBindingResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.bind_loop_item_task)
        r.post(
            "/loop-items/{item_id}/deliveries",
            response_model=deliveries.DeliveryResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.create_delivery)
        r.post(
            "/deliveries/{delivery_id}/assets",
            response_model=deliveries.DeliveryAssetResponse,
            status_code=deliveries.status.HTTP_201_CREATED,
        )(deliveries.add_delivery_asset)
        r.get(
            "/delivery-assets/{asset_id}/access",
            response_model=deliveries.DeliveryAssetAccessResponse,
        )(deliveries.access_delivery_asset)
        r.get("/delivery-assets/{asset_id}/content")(deliveries.read_delivery_asset)
        r.delete(
            "/deliveries/{delivery_id}",
            status_code=deliveries.status.HTTP_204_NO_CONTENT,
        )(deliveries.discard_delivery_draft)
        r.post(
            "/deliveries/{delivery_id}/finalize",
            response_model=deliveries.DeliveryResponse,
        )(deliveries.finalize_delivery)
        r.get(
            "/loop-items/{item_id}/deliveries",
            response_model=deliveries.DeliveryListResponse,
        )(deliveries.list_deliveries)
        r.get(
            "/deliveries/{delivery_id}",
            response_model=deliveries.DeliveryDetailResponse,
        )(deliveries.get_delivery)
        return r
    if source is devices.router:
        r.get("/online", response_model=devices.DeviceListResponse)(
            devices.get_online_devices
        )
        return r
    if source is bots.router:
        r.post(
            "", response_model=bots.BotInDB, status_code=bots.status.HTTP_201_CREATED
        )(bots.create_bot)
        return r
    if source is models.router:
        r.post("/test-connection")(models.test_model_connection)
        return r
    if source is teams.router:
        r.post(
            "", response_model=teams.TeamInDB, status_code=teams.status.HTTP_201_CREATED
        )(teams.create_team)
        r.get("/{team_id}", response_model=teams.TeamDetail)(teams.get_team)
        return r
    if source is attachments.router:
        r.get(
            "/{attachment_id}/playback",
            response_model=attachments.AttachmentPlaybackResponse,
        )(attachments.get_attachment_playback)
        r.post("/{attachment_id}/download-token")(
            attachments.create_attachment_download_token
        )
        r.post(
            "/{attachment_id}/public-share",
            response_model=attachments.PublicShareLinkResponse,
        )(attachments.create_public_share_link)
        r.get("/download/shared")(attachments.public_download_attachment)
        return r
    if source is attachments_open.router:
        r.get("/{attachment_id}/download")(attachments_open.download_attachment_open)
        return r
    if source is share.router:
        r.get(
            "/{resource_type}/{resource_id}/members",
            response_model=share.Union[
                share.KnowledgeBaseMemberListResponse, share.MemberListResponse
            ],
        )(share.get_members)
        r.post(
            "/{resource_type}/{resource_id}/members",
            response_model=share.ResourceMemberResponse,
        )(share.add_member)
        r.put(
            "/{resource_type}/{resource_id}/members/{member_id}",
            response_model=share.ResourceMemberResponse,
        )(share.update_member)
        r.delete("/{resource_type}/{resource_id}/members/{member_id}")(
            share.remove_member
        )
        r.get(
            "/{resource_type}/{resource_id}/requests",
            response_model=share.PendingRequestListResponse,
        )(share.get_pending_requests)
        r.post(
            "/{resource_type}/{resource_id}/requests/{request_id}/review",
            response_model=share.ReviewRequestResponse,
        )(share.review_request)
        return r
    if source is runtime_work.router:
        r.get(
            "",
            response_model=runtime_work.RuntimeWorkListResponse,
            response_model_by_alias=True,
        )(runtime_work.list_runtime_work_endpoint)
        r.post("/worktrees/capabilities")(
            runtime_work.get_runtime_worktree_capabilities_endpoint
        )
        r.post("/worktrees/preflight")(runtime_work.preflight_runtime_worktree_endpoint)
        r.post("/worktrees/settings")(
            runtime_work.get_runtime_worktree_settings_endpoint
        )
        r.put("/worktrees/settings")(
            runtime_work.update_runtime_worktree_settings_endpoint
        )
        r.post("/worktrees/list")(runtime_work.list_runtime_worktrees_endpoint)
        r.post("/worktrees/prepare")(runtime_work.prepare_runtime_worktree_endpoint)
        r.post("/worktrees/delete")(runtime_work.delete_runtime_worktree_endpoint)
        r.post("/worktrees/restore")(runtime_work.restore_runtime_worktree_endpoint)
        r.post(
            "/device-workspaces",
            response_model=runtime_work.DeviceWorkspaceResponse,
            response_model_by_alias=True,
        )(runtime_work.upsert_device_workspace_endpoint)
        r.post(
            "/device-workspaces/prepare",
            response_model=runtime_work.DeviceWorkspacePrepareResponse,
            response_model_by_alias=True,
        )(runtime_work.prepare_device_workspace_endpoint)
        r.delete("/device-workspaces")(runtime_work.delete_device_workspace_endpoint)
        r.post(
            "/search",
            response_model=runtime_work.RuntimeWorkSearchResponse,
            response_model_by_alias=True,
        )(runtime_work.search_runtime_work_endpoint)
        r.post(
            "/workspace/search",
            response_model=runtime_work.RuntimeWorkspaceSearchResponse,
            response_model_by_alias=True,
        )(runtime_work.search_runtime_workspace_endpoint)
        r.post(
            "/send",
            response_model=runtime_work.RuntimeSendResponse,
            response_model_by_alias=True,
        )(runtime_work.send_runtime_message_endpoint)
        r.post(
            "/interrupt-and-send",
            response_model=runtime_work.RuntimeSendResponse,
            response_model_by_alias=True,
        )(runtime_work.interrupt_and_send_runtime_message_endpoint)
        r.post(
            "/guidance",
            response_model=runtime_work.RuntimeGuidanceResponse,
            response_model_by_alias=True,
        )(runtime_work.send_runtime_guidance_endpoint)
        r.put(
            "/im-notifications/global",
            response_model=runtime_work.RuntimeIMNotificationSettingsResponse,
            response_model_by_alias=True,
        )(runtime_work.update_global_im_notification_endpoint)
        r.put(
            "/im-notifications/runtime-task",
            response_model=runtime_work.RuntimeTaskIMNotificationSubscriptionResponse,
            response_model_by_alias=True,
        )(runtime_work.subscribe_runtime_task_im_notification_endpoint)
        r.post(
            "/im-notifications/runtime-task/unsubscribe",
            response_model=runtime_work.RuntimeTaskIMNotificationSubscriptionResponse,
            response_model_by_alias=True,
        )(runtime_work.unsubscribe_runtime_task_im_notification_endpoint)
        r.post(
            "/archive",
            response_model=runtime_work.RuntimeTaskArchiveResponse,
            response_model_by_alias=True,
        )(runtime_work.archive_runtime_task_endpoint)
        r.post(
            "/cancel",
            response_model=runtime_work.RuntimeTaskCancelResponse,
            response_model_by_alias=True,
        )(runtime_work.cancel_runtime_task_endpoint)
        r.post(
            "/force-start",
            response_model=runtime_work.RuntimeTaskCancelResponse,
            response_model_by_alias=True,
        )(runtime_work.force_start_runtime_task_endpoint)
        r.post(
            "/queue/reorder",
            response_model=runtime_work.RuntimeTaskQueueReorderResponse,
            response_model_by_alias=True,
        )(runtime_work.reorder_runtime_task_queue_endpoint)
        r.post(
            "/rename",
            response_model=runtime_work.RuntimeTaskArchiveResponse,
            response_model_by_alias=True,
        )(runtime_work.rename_runtime_task_endpoint)
        r.post(
            "/archived-conversations/list",
            response_model=runtime_work.ArchivedConversationsListResponse,
            response_model_by_alias=True,
        )(runtime_work.list_archived_conversations_endpoint)
        r.post(
            "/archived-conversations/archive",
            response_model=runtime_work.RuntimeTaskArchiveResponse,
            response_model_by_alias=True,
        )(runtime_work.archive_conversation_endpoint)
        r.post(
            "/archived-conversations/delete-bulk",
            response_model=runtime_work.RuntimeArchivedConversationBulkResponse,
            response_model_by_alias=True,
        )(runtime_work.delete_archived_conversations_bulk_endpoint)
        r.post(
            "/create",
            response_model=runtime_work.RuntimeTaskCreateResponse,
            response_model_by_alias=True,
        )(runtime_work.create_runtime_task_endpoint)
        r.post(
            "/materialize",
            response_model=runtime_work.RuntimeTaskMaterializeResponse,
            response_model_by_alias=True,
            response_model_exclude_none=True,
        )(runtime_work.materialize_runtime_task_endpoint)
        r.post("/llm-responses-proxy/v1/messages")(
            runtime_work.llm_responses_proxy_endpoint
        )
        r.post(
            "/workspaces/open",
            response_model=runtime_work.RuntimeWorkspaceOpenResponse,
            response_model_by_alias=True,
        )(runtime_work.open_runtime_workspace_endpoint)
        r.post(
            "/workspaces/rename",
            response_model=runtime_work.RuntimeWorkspaceOpenResponse,
            response_model_by_alias=True,
        )(runtime_work.rename_runtime_workspace_endpoint)
        r.post(
            "/workspaces/remove",
            response_model=runtime_work.RuntimeWorkspaceOpenResponse,
            response_model_by_alias=True,
        )(runtime_work.remove_runtime_workspace_endpoint)
        return r
    if source is wework_transcripts.router:
        r.get(
            "/{transcript_id}",
            response_model=wework_transcripts.TranscriptResponse,
            response_model_by_alias=True,
        )(wework_transcripts.get_transcript_endpoint)
        r.put(
            "/{transcript_id}/lease/{fencing_token}",
            response_model=wework_transcripts.TranscriptLeaseResponse,
            response_model_by_alias=True,
        )(wework_transcripts.renew_lease_endpoint)
        r.get("/{transcript_id}/archives/{archive_id}/download")(
            wework_transcripts.get_archive_download_endpoint
        )
        return r
    if source is skills.router:
        r.post("/upload", response_model=skills.Skill, status_code=201)(
            skills.upload_skill
        )
        return r
    if source is workspace_archives.router:
        r.post(
            "/{task_id}/archive",
            response_model=workspace_archives.ManualArchiveResponse,
            dependencies=[Depends(workspace_archives.verify_internal_service_token)],
        )(workspace_archives.archive_task_workspace)
        return r
    return r


def install_reference_routes(app):
    app.include_router(
        reference_router(connector_apps.router), prefix="/api/connector-apps"
    )
    app.include_router(
        reference_router(plugin_connections.router), prefix="/api/plugin-connections"
    )
    app.include_router(
        reference_router(connector_app_projection.router), prefix="/api/apps"
    )
    app.include_router(
        reference_router(admin_connector_apps.router), prefix="/api/admin"
    )
    app.include_router(reference_router(groups.router), prefix="/api/groups")
    app.include_router(
        reference_router(cloud_projects.cloud_only_router),
        prefix="/api/v1/cloud-projects",
    )
    app.include_router(
        reference_router(cloud_projects.reference_router),
        prefix="/api/v1/cloud-projects",
    )
    app.include_router(
        reference_router(cloud_projects.router), prefix="/api/v1/cloud-projects"
    )
    app.include_router(
        reference_router(cloud_projects.router), prefix="/api/v1/projects"
    )
    app.include_router(
        reference_router(cloud_projects.cloud_only_router), prefix="/api/v1/projects"
    )
    app.include_router(
        reference_router(cloud_projects.reference_router), prefix="/api/v1/projects"
    )
    app.include_router(
        reference_router(cloud_projects.legacy_router), prefix="/api/v1/projects"
    )
    app.include_router(reference_router(workspaces.router), prefix="/api/v1/workspaces")
    app.include_router(
        reference_router(workspaces.resources_router), prefix="/api/v1/resources"
    )
    app.include_router(
        reference_router(project_automations.router), prefix="/api/v1/cloud-projects"
    )
    app.include_router(
        reference_router(runtime_profiles.router), prefix="/api/v1/runtime-profiles"
    )
    app.include_router(
        reference_router(project_incoming_hooks.router), prefix="/api/v1/cloud-projects"
    )
    app.include_router(
        reference_router(project_incoming_hooks.public_router),
        prefix="/api/v1/incoming-hooks",
    )
    app.include_router(reference_router(deliveries.router), prefix="/api/v1")
    app.include_router(reference_router(devices.router), prefix="/api/devices")
    app.include_router(reference_router(bots.router), prefix="/api/bots")
    app.include_router(reference_router(models.router), prefix="/api/models")
    app.include_router(reference_router(teams.router), prefix="/api/teams")
    app.include_router(reference_router(attachments.router), prefix="/api/attachments")
    app.include_router(
        reference_router(attachments_open.router), prefix="/api/v1/attachments"
    )
    app.include_router(reference_router(share.router), prefix="/api/share")
    app.include_router(
        reference_router(runtime_work.router), prefix="/api/runtime-work"
    )
    app.include_router(
        reference_router(wework_transcripts.router), prefix="/api/wework-transcripts"
    )
    app.include_router(reference_router(skills.router), prefix="/api/v1")
    app.include_router(
        reference_router(workspace_archives.router), prefix="/api/internal"
    )

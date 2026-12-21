// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::{AppState, http_compat::FastApiError};
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::cloud_projects::{
    CollaborationGroupListResponse, workspace_groups,
};

#[brz_http_server::get("/api/v1/workspaces/:workspace_id/collaboration-groups")]
async fn list_workspace_collaboration_groups(
    #[inject(state)] state: &AppState,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
) -> Result<CollaborationGroupListResponse, FastApiError> {
    wegent_workspaces::require_workspace_viewer(&state.mysql, workspace_id, &user.0).await?;
    workspace_groups(&state.mysql, workspace_id).await
}

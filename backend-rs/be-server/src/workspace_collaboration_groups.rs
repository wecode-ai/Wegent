// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use wegent_identity::flexible_auth::FlexibleUser;
use wegent_project_coordination::cloud_projects::{
    CollaborationGroupListResponse, workspace_groups,
};

#[brz_http_server::get("/api/v1/workspaces/:workspace_id/collaboration-groups")]
async fn list_workspace_collaboration_groups(
    #[inject(mysql)] mysql: &MysqlService,
    workspace_id: i64,
    #[auth] user: FlexibleUser,
) -> Result<CollaborationGroupListResponse, FastApiError> {
    wegent_workspaces::require_workspace_viewer(mysql, workspace_id, &user.0).await?;
    workspace_groups(mysql, workspace_id).await
}

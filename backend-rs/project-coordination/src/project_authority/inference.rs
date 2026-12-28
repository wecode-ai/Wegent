// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Revalidate just the claimed resource. Preserve the legacy installation
/// check only for an Agent that can actually rely on it.
pub async fn execution_device_on(
    query: &mut impl MysqlExecutor,
    access: &ProjectAccess,
    agent_id: &str,
    agent: Option<&AuthorizedAgent>,
    device: i64,
) -> Result<bool> {
    let project_id = &access.project.id;
    let shared: Option<(i64,)> = query
        .fetch_optional(
            DEVICE_GRANT_QUERY,
            (device, access.workspace_id.to_string(), project_id.as_str()),
        )
        .await?;
    if shared.is_some() {
        return Ok(true);
    }
    if !agent.is_some_and(|a| {
        a.metadata["device_id"].is_string() && !truthy(&a.metadata["authorization_version"])
    }) {
        return Ok(false);
    }
    let project = load_project_record_on(query, project_id).await?;
    Ok(project.status == "active"
        && legacy_project_environment_ids_on(
            query,
            project_id,
            agent_id,
            access.workspace_id,
            &project,
        )
        .await?
        .contains(&device))
}

/// A running inference only needs the visibility and dispatch metadata, never
/// the body, title, attachments or runtime profile of its Issue.
pub async fn execution_issue_metadata_on(
    query: &mut impl MysqlExecutor,
    access: &ProjectAccess,
    id: &str,
    actor: i64,
    owner: Option<i64>,
) -> Result<serde_json::Value> {
    let (metadata, created_by, assigned_to): (
        brz_mysql::Json<serde_json::Value>,
        Option<i64>,
        Option<i64>,
    ) = query
        .fetch_optional(
            format!(
                "SELECT JSON_OBJECT(
            'security_level',metadata->'$.security_level',
            'collaboration_group',JSON_OBJECT('id',metadata->'$.collaboration_group.id'),
            'collaboration_group_assignment_key',metadata->'$.collaboration_group_assignment_key'
        ),created_by_user_id,assignee_user_id
        FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' AND {LIVE}"
            ),
            (id, access.project.id.as_str()),
        )
        .await?
        .context("Issue unavailable")?;
    let owner = if let Some(id) = owner {
        let (priority, workspace) = permission_check_on(query, &access.project.id, id)
            .await?
            .context("Device owner lost project access")?;
        anyhow::ensure!(priority <= 2 && workspace == Some(access.workspace_id));
        Some((id, priority))
    } else {
        None
    };
    for (user, priority) in std::iter::once((actor, access.priority)).chain(owner) {
        require_issue_reader_on(
            query,
            &access.project,
            id,
            &metadata.0,
            user,
            priority,
            created_by == Some(user) || assigned_to == Some(user),
        )
        .await?;
    }
    Ok(metadata.0)
}

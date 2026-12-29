// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A hierarchy is a set of references. Only rows in the authorized project
//! can reuse the detail's role, security defaults and execution context.

use super::*;
use crate::loop_tasks::{
    issue_invitation::invited_issue_ids_on,
    item_access::{NativeIssueProject, native_issue_projects_on},
};
use brz_mysql::Mysql;

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum RelatedIssue {
    Detail(Box<LoopItemResponse>),
    Summary(IssueSummary),
}

/// Shared reference shape for the picker and independently authorized neighbors.
#[derive(Debug, Serialize, brz_mysql::FromMysqlRow)]
pub struct IssueSummary {
    id: String,
    cloud_project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_name: Option<String>,
    sequence_number: i64,
    parent_id: Option<String>,
    title: String,
    status: String,
    version: i64,
    can_edit: bool,
    can_view_detail: bool,
    detail_loaded: bool,
}

impl From<LoopItemResponse> for RelatedIssue {
    fn from(value: LoopItemResponse) -> Self {
        Self::Detail(Box::new(value))
    }
}

pub async fn detail_values(
    state: &LoopItemReads<'_>,
    item: TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    role: Option<&str>,
    session: bool,
) -> Result<LoopItemDetailResponse, HttpError> {
    let cross_project = session && project.provider_is_local;
    let neighbors = LoopItemRepository::new(state.mysql)
        .related_task_items(&item, cross_project)
        .await
        .map_err(HttpError::internal)?;
    let (mut same, others): (Vec<_>, Vec<_>) = neighbors
        .into_iter()
        .partition(|row| row.cloud_project_id == item.cloud_project_id);

    let mut related_issues = Vec::new();
    let base = if let Some(role) = role {
        same.insert(0, item);
        let mut responses =
            response_values_many_with_role(state, &same, current_user, project, role)
                .await?
                .into_iter();
        let base = responses.next().ok_or_else(HttpError::internal_detail)?;
        if base.can_view_detail {
            related_issues.extend(
                responses
                    .filter(|issue| issue.can_view_detail)
                    .map(RelatedIssue::from),
            );
        }
        base
    } else {
        // An invitation grants only the current Issue. Never apply its
        // effective Developer role to other rows.
        response_values_for_invited_item(state, &item, current_user, project).await?
    };
    if cross_project && base.can_view_detail && !others.is_empty() {
        related_issues.extend(
            summaries(state.mysql, current_user.id, &base.id, others)
                .await
                .map_err(HttpError::internal)?,
        );
    }
    Ok(LoopItemDetailResponse {
        item: base,
        edit_context: None,
        related_issues,
    })
}

pub(super) async fn summaries(
    mysql: &impl Mysql,
    user: i32,
    source_id: &str,
    rows: Vec<TaskItemFullRow>,
) -> brz_mysql::MysqlResult<Vec<RelatedIssue>> {
    let ids = rows
        .iter()
        .map(|row| row.cloud_project_id.clone())
        .collect();
    let projects = native_issue_projects_on(&mut &*mysql, user, &ids).await?;
    let mut invitations = Vec::new();
    let mut restricted = Vec::new();
    for row in &rows {
        let project = projects.get(&row.cloud_project_id);
        if !project.is_some_and(NativeIssueProject::can_edit) {
            invitations.push(row.id.clone());
        }
        if project
            .is_some_and(|p| !p.can_read(row.metadata().and_then(metadata_security_level), false))
        {
            restricted.push(row.id.clone());
        }
    }
    let invited = invited_issue_ids_on(&mut &*mysql, user, &invitations).await?;
    let related = LoopItemRepository::new(mysql)
        .related_item_ids(&restricted, user)
        .await?;
    let mut summaries = Vec::new();
    for row in rows {
        let project = projects.get(&row.cloud_project_id);
        let invitation = invited.contains(&row.id);
        if !invitation
            && !project.is_some_and(|p| {
                p.can_read(
                    row.metadata().and_then(metadata_security_level),
                    related.contains(&row.id),
                )
            })
        {
            continue;
        }
        summaries.push(RelatedIssue::Summary(IssueSummary {
            id: row.id,
            cloud_project_id: row.cloud_project_id,
            project_name: project.and_then(|p| p.name.clone()),
            sequence_number: row.sequence_number.unwrap_or_default(),
            parent_id: row.parent_id.filter(|id| id == source_id),
            title: row.title.unwrap_or_default(),
            status: row.status.unwrap_or_default(),
            version: row.version,
            can_edit: invitation || project.is_some_and(NativeIssueProject::can_edit),
            can_view_detail: true,
            detail_loaded: false,
        }));
    }
    Ok(summaries)
}

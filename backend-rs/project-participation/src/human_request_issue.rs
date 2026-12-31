// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Current Issue reads and participation checks for human requests.

use super::{
    FastApiError, Issue, ParticipationState, StatusCode, capabilities, error, internal, requests,
    require_cloud_project_role,
};
use brz_mysql::MysqlTransaction as _;
use serde_json::{Value, json};
use wegent_project_coordination::loop_tasks::loop_repository::has_permission;

pub(super) async fn read_issue(
    state: &ParticipationState,
    item: &str,
    user: i32,
) -> Result<Issue, FastApiError> {
    crate::issue_access::require_project_issue_read(
        state.issues(),
        &state.attachment_http,
        item,
        user,
    )
    .await?;
    state
        .mysql
        .with_transaction(async |transaction| {
            transaction
                .fetch_optional(
                    "SELECT id,cloud_project_id,title,status,assignee_user_id,created_by_user_id,metadata \
                     FROM loop_items WHERE id=? AND resource_type='task' \
                     AND (deleted_at IS NULL OR deleted_at IN \
                     ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
                    (item,),
                )
                .await
        })
        .await
        .map_err(internal)?
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "Issue not found"))
}

pub(super) fn list_response(issue: &Issue, user: i32, role: &str) -> Value {
    let status = issue.status.as_deref().unwrap_or_default();
    // Only the latest transition can establish when the current status began.
    let changed_at = issue.metadata.as_ref().and_then(|metadata| {
        let event = metadata.0["status_history"].as_array()?.last()?;
        if status.is_empty() || event["to_status"] != status || event["from_status"] == status {
            return None;
        }
        let at = event["at"].as_str()?;
        chrono::DateTime::parse_from_rfc3339(at).ok()?;
        Some(at)
    });
    json!({
        "issue": {
            "project_id": issue.cloud_project_id,
            "issue_id": issue.id,
            "status": status,
            "status_changed_at": changed_at,
        },
        "items": requests(issue).into_iter().map(|request| capabilities(issue, request, user, role)).collect::<Vec<_>>(),
    })
}

pub(super) fn require_participation(issue: &Issue, role: &str) -> Result<(), FastApiError> {
    if !has_permission(role, "Developer") {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Issue participation requires Developer access",
        ));
    }
    if matches!(
        issue.status.as_deref(),
        Some("completed" | "cancelled" | "archived")
    ) {
        return Err(error(StatusCode::CONFLICT, "Issue has ended"));
    }
    Ok(())
}

pub(super) async fn require_write(
    state: &ParticipationState,
    issue: &Issue,
    user: i32,
) -> Result<(), FastApiError> {
    let access = require_cloud_project_role(&state.mysql, &issue.cloud_project_id, user).await?;
    require_participation(issue, &access.role)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_mysql::Json;

    #[test]
    fn list_reports_only_a_verified_current_transition_even_without_shared_questions() {
        let mut issue = Issue {
            cloud_project_id: "project".into(),
            id: "issue".into(),
            title: None,
            status: Some("completed".into()),
            assignee_user_id: None,
            created_by_user_id: None,
            metadata: Some(Json(json!({"status_history": [
                {"to_status": "completed", "at": "2026-12-29T01:00:00Z"},
                {"to_status": "in_progress", "at": "2026-12-29T01:05:00Z"},
                {"to_status": "completed", "at": "2026-12-29T01:10:00Z"},
            ]}))),
        };
        assert_eq!(
            list_response(&issue, 1, "Developer"),
            json!({
                "items": [],
                "issue": {
                    "project_id": "project",
                    "issue_id": "issue",
                    "status": "completed",
                    "status_changed_at": "2026-12-29T01:10:00Z",
                },
            })
        );
        issue.status = Some("in_progress".into());
        assert_eq!(
            list_response(&issue, 1, "Developer")["issue"]["status_changed_at"],
            Value::Null
        );
        issue.metadata = Some(Json(json!({"status_history": [
            {"to_status": "in_progress", "at": "invalid"},
        ]})));
        assert_eq!(
            list_response(&issue, 1, "Developer")["issue"]["status_changed_at"],
            Value::Null
        );
    }
}

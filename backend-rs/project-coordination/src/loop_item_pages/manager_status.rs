// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    ASSIGNEE_PREFIX, FastApiError, PageIssue, ProjectRow, STATUS_PREFIX, has_permission,
    projection::{ReadScope, issue_audience},
};
use crate::{
    board_snapshot::external_provider as provider,
    loop_tasks::loop_repository::split_external_item_id,
};
use brz_http_server::StatusCode;

/// A GitLab board reads status from a label, independently of the local shadow.
pub struct GitLabManagerStatus<'a> {
    pub item: &'a str,
    pub group: &'a str,
    pub previous: &'a str,
    pub target: &'a str,
}

fn conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "GitLab Issue assignment or status changed",
    )
}

impl GitLabManagerStatus<'_> {
    fn at_target(
        &self,
        issue: &PageIssue,
        number: i64,
        labels: &[String],
    ) -> Result<bool, FastApiError> {
        let mut owners = labels
            .iter()
            .filter_map(|label| label.strip_prefix(ASSIGNEE_PREFIX));
        let mut statuses = labels
            .iter()
            .filter_map(|label| label.strip_prefix(STATUS_PREFIX));
        let status = statuses.next().ok_or_else(conflict)?;
        if issue.number() != number
            || (issue._state.as_deref() == Some("closed") && self.target != "completed")
            || owners
                .next()
                .and_then(|owner| owner.strip_prefix("group:"))
                .and_then(|id| id.split(':').next())
                != Some(self.group)
            || owners.next().is_some()
            || statuses.next().is_some()
            || (status != self.previous && status != self.target)
        {
            return Err(conflict());
        }
        Ok(status == self.target)
    }

    pub async fn sync(
        &self,
        http: &brz_http::RequestHttp<'_>,
        key: &str,
        mysql: &impl brz_mysql::Mysql,
        project: &ProjectRow,
        role: &str,
        user_id: i32,
    ) -> Result<(), FastApiError> {
        if project.task_provider() != "gitlab"
            || self.group.is_empty()
            || !has_permission(role, "Developer")
            || !matches!(
                self.previous,
                "pending" | "inbox" | "in_progress" | "in_review" | "completed"
            )
            || !matches!(
                self.target,
                "pending" | "inbox" | "in_progress" | "in_review" | "completed"
            )
        {
            return Err(conflict());
        }
        let (_, number) = split_external_item_id(self.item)
            .filter(|(k, n)| Some(*k) == project.project_key.as_deref() && *n > 0)
            .ok_or_else(conflict)?;
        let config_error = |msg| FastApiError::detail(StatusCode::CONFLICT, msg);
        let (config, token) =
            provider::resolve_provider_config(key, project).map_err(config_error)?;
        let repo = provider::provider_repository(&config).map_err(config_error)?;
        let url = provider::issue_get_url("gitlab", &config, &repo, number);
        let raw = provider::request_json(http, &token, "gitlab", &url)
            .await
            .map_err(provider::RequestError::into_fastapi)?;
        let issue: PageIssue = serde_json::from_value(raw).map_err(|_| conflict())?;
        let labels = issue.labels();
        let visible = issue_audience(
            &mut &*mysql,
            project,
            &labels,
            self.item,
            role,
            user_id,
            ReadScope::Participant,
        )
        .await
        .map_err(|_| FastApiError::internal())?;
        if !visible.can_view {
            return Err(conflict());
        }
        if self.at_target(&issue, number, &labels)? {
            return Ok(());
        }
        // Edit only the status labels, preserving concurrent unrelated edits.
        let request = http
            .request(brz_http::Method::PUT, &url)
            .map_err(|_| FastApiError::internal())?;
        let receipt = provider::send_json(provider::authorize(request, &token, "gitlab").json(
            &serde_json::json!({
                "remove_labels": format!("{STATUS_PREFIX}{}", self.previous),
                "add_labels": format!("{STATUS_PREFIX}{}", self.target)
            }),
        ))
        .await
        .map_err(provider::RequestError::into_fastapi)?;
        let updated: PageIssue = serde_json::from_value(receipt).map_err(|_| conflict())?;
        if !self.at_target(&updated, number, &updated.labels())? {
            return Err(conflict());
        }
        Ok(())
    }
}

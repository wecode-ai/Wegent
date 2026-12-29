// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve the board destination only for two active project members.
use crate::{
    http_compat::FastApiError, issue_assignment::active_assignee,
    project_activity_comments::project_access_details_on,
};
use brz_http::RequestHttp;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlRow, MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_project_coordination::{
    cloud_projects::{
        members::{self, ProjectEntityRow},
        metadata_board_statuses, role_for_priority,
    },
    loop_item_pages::{get_issue, projection::issue_response_with_on},
    loop_tasks::{
        http_error::HttpError,
        item_access::require_project_item_access_on,
        loop_columns::CLOUD_CONTEXT_COLUMNS,
        loop_repository::{
            TaskItemFullRow, datetime_is_unset, find_external_project_on, split_external_item_id,
        },
    },
};

fn missing_issue() -> FastApiError {
    FastApiError::detail(StatusCode::NOT_FOUND, "Issue not found in project")
}

fn require_member(
    role: Option<&'static str>,
    active: bool,
    message: &'static str,
) -> Result<&'static str, FastApiError> {
    role.filter(|role| active && members::has_permission(role, "Developer"))
        .ok_or_else(|| FastApiError::forbidden(message))
}

fn display_key<'a>(name: Option<&'a str>, id: &'a str) -> Option<&'a str> {
    if let Some(key) = name.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(key);
    }
    let id = id.trim();
    let (key, number) = id.split_once('-')?;
    (!key.is_empty()
        && !number.is_empty()
        && key.bytes().all(|c| c.is_ascii_alphanumeric())
        && number.bytes().all(|c| c.is_ascii_digit()))
    .then_some(id)
}

struct Board {
    id: i64,
    project: ProjectEntityRow,
    actor: i32,
    role: &'static str,
}

impl Board {
    fn label(&self, status: &str) -> String {
        let metadata = json!({"board_config":self.project.metadata.as_ref().and_then(|m|m.0.value.as_ref()).and_then(|m|m.board_config.as_ref()).map(brz_json::OpaqueJson::to_value)});
        metadata_board_statuses(metadata.as_object().expect("board metadata"))
            .into_iter()
            .find(|(id, _)| id == status)
            .map(|(_, name)| name)
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| status.to_owned())
    }

    async fn native(&self, tx: &mut Tx, id: &str) -> Result<Value, FastApiError> {
        let row: MysqlRow = tx
            .fetch_optional(
                format!(
                    "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} \
             AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             AND loop_items.resource_type IN ('task') LIMIT 1",
                    quote_sql_literal(id)
                ),
                (),
            )
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(HttpError::todo_not_found)?;
        let name: Option<String> = row.get("loop_items_name").map_err(HttpError::internal)?;
        let item = TaskItemFullRow::from_mysql_row(row).map_err(HttpError::internal)?;
        if item.cloud_project_id != self.project.id {
            return Err(missing_issue());
        }
        let security = item
            .metadata
            .as_ref()
            .and_then(|m| m.0.value.as_ref())
            .and_then(|v| v.security_level.as_ref())
            .and_then(Value::as_str);
        require_project_item_access_on(
            &mut &mut *tx,
            id,
            self.id,
            security,
            self.actor,
            Some(self.role),
            Some(&self.project),
        )
        .await?;
        let assignee = if let Some(user) = item.assignee_user_id.filter(|i| *i > 0) {
            let user: Option<wegent_identity::auth::UserRow> = tx
                .fetch_optional(
                    format!(
                        "SELECT {} FROM users WHERE users.id = {user}",
                        wegent_identity::user_reader::users_projection()
                    ),
                    (),
                )
                .await
                .map_err(HttpError::internal)?;
            user.map(|u| u.user_name)
        } else {
            None
        };
        let due = item
            .due_at
            .filter(|_| !datetime_is_unset(item.due_at))
            .map(|v| {
                v.format(if v.and_utc().timestamp_subsec_micros() == 0 {
                    "%Y-%m-%dT%H:%M:%S"
                } else {
                    "%Y-%m-%dT%H:%M:%S%.6f"
                })
                .to_string()
            });
        Ok(json!({
            "itemId":item.id, "itemKey":display_key(name.as_deref(),&item.id),
            "itemTitle":item.title, "itemStatus":self.label(item.status.as_deref().unwrap_or_default()),
            "itemPriority":item.priority, "itemDueAt":due,"assigneeName":assignee
        }))
    }

    async fn external(
        &self,
        tx: &mut Tx,
        id: &str,
        http: &RequestHttp<'_>,
        key: &str,
    ) -> Result<Value, FastApiError> {
        let project = find_external_project_on(&mut &mut *tx, id)
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(missing_issue)?;
        if project.id != self.project.id {
            return Err(missing_issue());
        }
        let (_, number) = split_external_item_id(id).ok_or_else(missing_issue)?;
        let issue = get_issue(http, key, &project, number).await?;
        let view = issue_response_with_on(
            &mut &mut *tx,
            &project,
            self.role,
            self.actor,
            &issue,
            true,
            true,
            None,
        )
        .await
        .map_err(HttpError::internal)?
        .into_loop_items();
        if !view.can_view_detail {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        Ok(
            json!({"itemId":id,"itemKey":id,"itemTitle":if view.title.is_empty(){id}else{&view.title},
            "itemStatus":self.label(&view.status),"assigneeName":view.assignee_name}),
        )
    }
}

pub(super) async fn validate(
    tx: &mut Tx,
    actor: i32,
    recipient: i32,
    project: i64,
    item: Option<&str>,
    http: &RequestHttp<'_>,
    zinfo_key: &str,
) -> Result<(Value, String), FastApiError> {
    let access = project_access_details_on(&mut &mut *tx, project, actor)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    let role = role_for_priority(access.priority);
    let entity = access.into_entity();
    let config = entity.metadata.as_ref().and_then(|m| m.0.value.as_ref());
    let mode = config.map_or("inherit", |v| v.membership_mode());
    let external = matches!(
        config.and_then(|v| v.task_provider.as_deref()),
        Some("github" | "gitlab")
    );
    let members = members::active_project_participant_ids_on(
        &mut &mut *tx,
        project,
        entity.workspace_id,
        mode,
        "Developer",
    )
    .await
    .map_err(HttpError::internal)?;
    let role = require_member(
        role,
        members.contains(&actor),
        "Project membership required",
    )?;
    let access = project_access_details_on(&mut &mut *tx, project, recipient)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    require_member(
        role_for_priority(access.priority),
        members.contains(&recipient),
        "Recipient must be a project member",
    )?;
    let mut payload =
        json!({"projectId":entity.id,"projectName":entity.name.as_deref().unwrap_or_default()});
    if let Some(id) = item {
        let board = Board {
            id: project,
            project: entity,
            actor,
            role,
        };
        let fields = if external {
            board.external(tx, id, http, zinfo_key).await?
        } else {
            board.native(tx, id).await?
        };
        for (key, value) in fields.as_object().expect("notification fields") {
            if value.as_str().is_some_and(|text| !text.is_empty()) {
                payload[key] = value.clone();
            }
        }
    }
    let user = active_assignee(tx, recipient)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(|| FastApiError::forbidden("Recipient must be a project member"))?;
    Ok((payload, user.preferences.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn membership_requires_active_developer_and_role() {
        for (role, active) in [
            (None, true),
            (Some("Viewer"), true),
            (Some("Developer"), false),
            (Some("Reporter"), true),
        ] {
            assert!(require_member(role, active, "denied").is_err());
        }
        assert!(require_member(Some("Developer"), true, "denied").is_ok());
        assert!(require_member(Some("Owner"), true, "denied").is_ok());
    }
    #[test]
    fn display_key_omits_opaque_ids() {
        assert_eq!(display_key(Some(" A-1 "), "123"), Some("A-1"));
        assert_eq!(display_key(None, "P2-3"), Some("P2-3"));
        assert_eq!(display_key(None, "opaque-id-1"), None);
    }
}

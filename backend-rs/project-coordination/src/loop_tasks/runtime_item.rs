// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve the latest active execution for an owned device and task.
use brz_mysql::FromMysqlRow;
use serde_json::json;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_device_identity::owned_device_identity_ids;

use super::http_error::HttpError;
use super::item_access::{project_visibility, require_item_access};
use super::item_response::{
    LoopItemResponse, response_values_for_invited_item, response_values_many_with_role,
};
use super::loop_columns::CLOUD_CONTEXT_COLUMNS;
use super::loop_repository::LoopItemRepository;
use crate::{ProjectState, auth::SessionUser, http_compat::FastApiError};

#[derive(FromMysqlRow)]
struct Binding {
    #[mysql(rename = "loop_items_loop_item_id")]
    item_id: Option<String>,
}

fn binding_query(user_id: i32, devices: &[String], task_id: &str) -> String {
    let devices = devices
        .iter()
        .map(|id| quote_sql_literal(id))
        .collect::<Vec<_>>()
        .join(", ");
    let task_id = quote_sql_literal(task_id);
    let linked = super::task_binding::LINKED;
    let selected = super::task_binding::SELECTED;
    let access = super::task_binding::project_access(user_id);
    // Prefer the same project as cloud-context. Issue-only invitations have
    // no project grant, so retain their independent item authorization below.
    let candidate = |filter: &str| {
        format!(
        "SELECT loop_items.id FROM loop_items
        WHERE loop_items.task_id = {task_id} AND {linked} AND {selected} AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN
        ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.task_user_id = {user_id} AND loop_items.device_id IN ({devices})
        AND loop_items.resource_type IN ('execution') {filter}
        ORDER BY loop_items.sort_order DESC, loop_items.linked_at DESC, loop_items.id DESC LIMIT 1"
    )
    };
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = COALESCE(({}), ({}))",
        candidate(&format!("AND {access}")),
        candidate("")
    )
}

fn validate<'a>(
    device_id: Option<&'a str>,
    task_id: Option<&'a str>,
) -> Result<(&'a str, &'a str), FastApiError> {
    let mut errors = Vec::new();
    for (name, value) in [("device_id", device_id), ("task_id", task_id)] {
        match value {
            None => errors.push(json!({"type":"missing","loc":["query",name],"msg":"Field required","input":null})),
            Some("") => errors.push(json!({"type":"string_too_short","loc":["query",name],"msg":"String should have at least 1 character","input":"","ctx":{"min_length":1}})),
            Some(_) => {}
        }
    }
    if !errors.is_empty() {
        return Err(FastApiError::validation(errors));
    }
    Ok((device_id.unwrap_or_default(), task_id.unwrap_or_default()))
}

#[brz_http_server::get("/api/v1/runtime-tasks/loop-item", group = project_coordination)]
async fn find_runtime_task_loop_item(
    #[inject(state)] state: &ProjectState,
    device_id: Option<&str>,
    task_id: Option<&str>,
    #[auth] user: SessionUser,
) -> Result<LoopItemResponse, FastApiError> {
    let (device_id, task_id) = validate(device_id, task_id)?;
    let mysql = &state.mysql;
    let devices = owned_device_identity_ids(mysql, i64::from(user.id), device_id)
        .await
        .map_err(HttpError::internal)?;
    let binding: Binding = mysql
        .fetch_optional(binding_query(user.id, &devices, task_id), ())
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::linked_todo_not_found)?;
    let item_id = binding.item_id.ok_or_else(HttpError::todo_not_found)?;
    let item = LoopItemRepository::new(mysql)
        .get_task_item_entity(&item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    async {
        // find_for_runtime_task calls get(), then response_values independently resolves access.
        require_item_access(mysql, &item, user.id).await?;
        let access = require_item_access(mysql, &item, user.id).await?;
        let visibility = project_visibility(&access.project);
        let facts = access.project_facts(
            item.cloud_project_id
                .parse()
                .map_err(|_| HttpError::cloud_project_not_found())?,
            &visibility,
        );
        let reads = state.loop_item_reads();
        if access.invited_only {
            return Ok(response_values_for_invited_item(&reads, &item, &user.0, &facts).await?);
        }
        let role = access
            .role
            .as_deref()
            .ok_or_else(HttpError::cloud_project_not_found)?;
        Ok(
            response_values_many_with_role(&reads, &[item], &user.0, &facts, role)
                .await?
                .pop()
                .ok_or_else(HttpError::internal_detail)?,
        )
    }
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn binding_query_scopes_aliases_and_breaks_ties() {
        let sql = binding_query(3, &["a".into(), "b".into()], "task");
        assert!(sql.contains("task_user_id = 3 AND loop_items.device_id IN ('a', 'b')"));
        assert!(sql.contains("sort_order DESC, loop_items.linked_at DESC, loop_items.id DESC"));
        assert!(sql.contains("loop_items.unlinked_at IS NULL"));
        assert!(sql.contains("loop_items.deleted_at IS NULL"));
    }
    #[test]
    fn both_query_parameters_are_required_and_nonempty() {
        assert!(validate(None, Some("")).is_err());
        assert!(validate(Some("a"), Some("t")).is_ok());
    }
}

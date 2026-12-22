// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authenticated subtask detail and filtering of referenced conversations.

use std::collections::BTreeSet;
use std::sync::Arc;

use serde_json::json;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;

use crate::TaskViewsState;
use crate::task_detail_api::repository::ContextRow;
use crate::task_detail_api::views::conversation_task_id;
use brz_mysql::MysqlRow;
use wegent_task_store::task_store::subtask_projection;

use super::handler::{dependency_error, is_member};
use super::item::{SubtaskInDb, decode_subtask};

#[brz_http_server::get("/api/subtasks/:subtask_id")]
async fn get_subtask(
    #[inject(state)] state: &Arc<TaskViewsState>,
    #[auth] user: SessionUser,
    subtask_id: &str,
) -> Result<SubtaskInDb, FastApiError> {
    let subtask_id = subtask_id.trim().parse::<i64>().map_err(|_| {
        FastApiError::validation(json!([{
            "type": "int_parsing",
            "loc": ["path", "subtask_id"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": subtask_id,
        }]))
    })?;
    let missing = || FastApiError::not_found("Subtask not found");
    // An encoded subtask id selects its own shard. Legacy subtask ids
    // address the base table directly, without resolving a parent task.
    let table = if state.task_store.task_lookup(subtask_id).is_some() {
        "subtasks".to_owned()
    } else {
        state
            .task_store
            .message_edit_tables(subtask_id)
            .await
            .map_err(dependency_error)?
            .subtasks
    };
    let owned: Option<MysqlRow> = state
        .mysql
        .fetch_optional(detail_sql(&table, true), (subtask_id, user.id))
        .await
        .map_err(dependency_error)?;
    let check_membership = owned.is_none();
    let row = match owned {
        Some(row) => row,
        None => state
            .mysql
            .fetch_optional(detail_sql(&table, false), (subtask_id,))
            .await
            .map_err(dependency_error)?
            .ok_or_else(missing)?,
    };
    let doc = decode_subtask(&row).map_err(dependency_error)?;
    let mut contexts = super::item::attached_contexts(state, &[subtask_id])
        .await
        .map_err(dependency_error)?;
    if check_membership && !is_member(state, doc.task_id, user.id).await? {
        return Err(missing());
    }
    filter_conversations(state, &mut contexts, user.id).await?;
    Ok(SubtaskInDb::render(&doc, &contexts, None, false))
}

fn detail_sql(table: &str, owned: bool) -> String {
    let filter = if owned {
        format!(" AND {table}.user_id = ?")
    } else {
        String::new()
    };
    format!(
        "SELECT {} FROM {table} WHERE {table}.id = ?{filter} LIMIT 1",
        subtask_projection(table)
    )
}

pub(super) async fn filter_conversations(
    state: &TaskViewsState,
    contexts: &mut Vec<ContextRow>,
    user_id: i32,
) -> Result<(), FastApiError> {
    let references: BTreeSet<i64> = contexts.iter().filter_map(conversation_task_id).collect();
    if !references.is_empty() {
        let mut accessible = BTreeSet::new();
        for task_id in references {
            if is_member(state, task_id, user_id).await? {
                accessible.insert(task_id);
            }
        }
        contexts.retain(|context| {
            context.subtask_contexts_context_type != "conversation"
                || conversation_task_id(context)
                    .is_some_and(|task_id| accessible.contains(&task_id))
        });
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn owner_read_precedes_an_unscoped_membership_fallback() {
        assert!(
            super::detail_sql("subtasks_001", true)
                .ends_with("WHERE subtasks_001.id = ? AND subtasks_001.user_id = ? LIMIT 1")
        );
        assert!(super::detail_sql("subtasks", false).ends_with("WHERE subtasks.id = ? LIMIT 1"));
    }

    #[test]
    fn subtask_detail_is_registered_as_get() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| *path == "/api/subtasks/:subtask_id" && methods & 2 != 0)
        );
    }
}

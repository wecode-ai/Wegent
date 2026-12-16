// SPDX-License-Identifier: Apache-2.0

//! Verify an assistant's publication against the caller's current Issue binding.

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::loop_tasks::{
    loop_columns::CLOUD_CONTEXT_COLUMNS, task_binding::owned_device_aliases_on,
};
use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use super::{AssistantPublicationSource, repository::mysql_literal};
use crate::http_compat::FastApiError;

#[derive(FromMysqlRow)]
struct PublicationBinding {
    #[mysql(rename = "loop_items_id")]
    id: String,
    #[mysql(rename = "loop_items_device_id")]
    device_id: String,
    #[mysql(rename = "loop_items_task_id")]
    task_id: String,
}

impl PublicationBinding {
    fn publication(self, requires_confirmation: bool) -> Value {
        let mut result = json!({"verified": !requires_confirmation});
        if requires_confirmation {
            result["source_verified"] = json!(true);
        }
        result["published_by"] = json!(if requires_confirmation { "ai" } else { "human" });
        result["binding_id"] = json!(self.id);
        result["device_id"] = json!(self.device_id);
        result["task_id"] = json!(self.task_id);
        result
    }
}

fn lock_issue_sql(project_id: &str, item_id: &str) -> String {
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
         AND loop_items.resource_type IN ('task') FOR UPDATE",
        mysql_literal(item_id),
        mysql_literal(project_id)
    )
}

fn binding_sql(
    project_id: &str,
    item_id: &str,
    user_id: i32,
    task_id: &str,
    aliases: Vec<String>,
) -> String {
    // owned_device_aliases starts with the submitted address, then adds
    // aliases that unambiguously resolve to that same device.
    let devices = PyStrSetOrder::from_values(aliases)
        .order()
        .iter()
        .map(|device| mysql_literal(device))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.task_id = {} \
         AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
         ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.cloud_project_id = {} AND loop_items.loop_item_id = {} \
         AND loop_items.task_user_id = {user_id} AND loop_items.device_id IN ({devices}) \
         AND loop_items.resource_type IN ('execution') \
         ORDER BY loop_items.linked_at DESC, loop_items.id DESC \n LIMIT 1 FOR UPDATE",
        mysql_literal(task_id),
        mysql_literal(project_id),
        mysql_literal(item_id)
    )
}

pub(super) async fn verified<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    project_id: &str,
    item_id: &str,
    source: &AssistantPublicationSource,
) -> MysqlResult<Result<Value, FastApiError>> {
    let issue: Option<MysqlRow> = transaction
        .fetch_optional(lock_issue_sql(project_id, item_id), ())
        .await?;
    if issue.is_none() {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Project task not found",
        )));
    }
    let aliases = owned_device_aliases_on(transaction, user_id, &source.device_id).await?;
    let sql = binding_sql(project_id, item_id, user_id, &source.task_id, aliases);
    let binding: Option<PublicationBinding> = transaction.fetch_optional(sql, ()).await?;
    Ok(binding
        .map(|binding| binding.publication(source.requires_confirmation))
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::FORBIDDEN,
                "Assistant publication source is unavailable",
            )
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmation_verifies_only_the_source_until_a_human_publishes() {
        let binding = || PublicationBinding {
            id: "binding".into(),
            device_id: "canonical".into(),
            task_id: "task".into(),
        };
        assert_eq!(
            binding().publication(true),
            json!({
                "verified": false, "source_verified": true, "published_by": "ai",
                "binding_id": "binding", "device_id": "canonical", "task_id": "task"
            })
        );
        assert_eq!(
            binding().publication(false),
            json!({
                "verified": true, "published_by": "human",
                "binding_id": "binding", "device_id": "canonical", "task_id": "task"
            })
        );
    }

    #[test]
    fn locks_only_the_latest_active_binding_for_this_owner_and_issue() {
        let sql = binding_sql(
            "10",
            "item",
            42,
            "task",
            vec!["device".into(), "device".into()],
        );
        assert!(sql.contains("loop_items.unlinked_at IS NULL"));
        assert!(sql.contains("loop_items.deleted_at IS NULL"));
        assert!(
            sql.contains("loop_items.cloud_project_id = '10' AND loop_items.loop_item_id = 'item'")
        );
        assert!(
            sql.contains("loop_items.task_user_id = 42 AND loop_items.device_id IN ('device')")
        );
        assert!(sql.ends_with(
            "ORDER BY loop_items.linked_at DESC, loop_items.id DESC \n LIMIT 1 FOR UPDATE"
        ));
    }
}

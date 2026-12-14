// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Prepare a personal subscription preview without creating a subscription.
mod plan;
mod storage;

use brz_mysql::{Json, MysqlResult, MysqlRow};
use serde_json::{Map, Value, json};
use wegent_python_compat::py_json::python_dumps_utf8;
use wegent_task_store::sql_support::{StatementArg, render_source_text};
use wegent_task_store::task_store::task_column_index;
use wegent_task_store::task_store_statements::{
    task_by_id_labeled_refresh_statement, task_by_id_owned_labeled_statement,
};

use crate::{SubscriptionState, subscriptions_list::KindRow};

fn task_document(row: &MysqlRow) -> MysqlResult<Value> {
    row.get_at::<Option<Json<Value>>>(task_column_index("json").expect("mapped task JSON"))
        .map(|v| v.map_or(Value::Null, |v| v.0))
}

fn group_task(doc: &Value) -> bool {
    let labels = &doc["metadata"]["labels"];
    labels["source"] == "project_automation"
        && labels.get("projectGroupExecution").map_or_else(
            || {
                labels["dispatchRole"] == "executor"
                    || !labels["projectAutomationManagerSubtaskId"].is_null()
            },
            |v| v == true,
        )
}

async fn load_task(
    state: &SubscriptionState,
    task_id: i64,
    owner: Option<i64>,
) -> MysqlResult<Option<MysqlRow>> {
    let table = state.task_store.message_edit_tables(task_id).await?.tasks;
    let mut args = vec![StatementArg::Int(task_id)];
    let template = if let Some(user) = owner {
        args.push(StatementArg::Int(user));
        task_by_id_owned_labeled_statement(&table)
    } else {
        format!(
            "{} \n LIMIT 1",
            task_by_id_labeled_refresh_statement(&table)
        )
    };
    state
        .mysql
        .fetch_optional(render_source_text(&template, &args)?, ())
        .await
}

pub(super) async fn personal(
    state: &SubscriptionState,
    token: &Value,
    task: i64,
    user: i64,
) -> MysqlResult<bool> {
    if !token["device_manager_execution_id"].is_null()
        || token["dispatch_id"]
            .as_str()
            .is_some_and(|s| s.starts_with("collaboration-group:"))
    {
        return Ok(false);
    }
    if let Some(group) = token["project_group_execution"].as_bool() {
        return Ok(!group);
    }
    if task <= 0 {
        return Ok(true);
    }
    let row = load_task(state, task, Some(user)).await?;
    Ok(!row
        .as_ref()
        .map(task_document)
        .transpose()?
        .is_some_and(|doc| group_task(&doc)))
}

async fn task_info(state: &SubscriptionState, task_id: i64) -> MysqlResult<Value> {
    let Some(row) = load_task(state, task_id, None).await? else {
        return Ok(Value::Null);
    };
    let task = task_document(&row)?;
    let team = &task["spec"]["teamRef"];
    let namespace = team["namespace"].as_str().unwrap_or("default");
    let mut info = json!({"team_namespace":namespace,"model_namespace":"default"});
    if let Some(name) = team["name"].as_str().filter(|v| !v.is_empty()) {
        let template = format!(
            "SELECT {} \nFROM kinds \nWHERE kinds.kind = ? AND kinds.name = ? AND kinds.namespace = ? \n LIMIT 1",
            KindRow::COLUMNS
        );
        let args = ["Team", name, namespace].map(|v| StatementArg::Str(v.into()));
        let sql = render_source_text(&template, &args)?;
        if let Some(team) = state.mysql.fetch_optional::<_, _, KindRow>(sql, ()).await? {
            let model = &team.json.0["spec"]["modelRef"];
            info["team_id"] = json!(team.id);
            info["model_name"] = model["name"].clone();
            info["model_namespace"] = json!(model["namespace"].as_str().unwrap_or("default"));
        }
    }
    Ok(info)
}

pub(super) async fn call(
    state: &SubscriptionState,
    args: &Map<String, Value>,
    token: &Value,
    task: i64,
    subtask: i64,
) -> Result<String, String> {
    let context = task_info(state, task).await.unwrap_or_else(|_| {
        tracing::warn!(task, "subscription preview task lookup failed");
        Value::Null
    });
    let preview = match plan::plan(args, token, &context) {
        Ok(data) => data,
        Err(message) => return Ok(message),
    };
    let failed =
        || python_dumps_utf8(&json!({"success":false,"error":"Failed to store preview data"}));
    let Some(redis) = &state.redis else {
        return Ok(failed());
    };
    if !storage::store(redis, &preview).await {
        return Ok(failed());
    }
    let block = plan::block(&preview, token, storage::tool_id(redis, subtask).await);
    storage::publish(
        redis,
        state.socketio_redis.as_ref().unwrap_or(redis),
        &block,
        token,
    )
    .await;
    Ok(python_dumps_utf8(&plan::response(&block)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_group_scope_respects_explicit_false() {
        let mut task = json!({"metadata":{"labels":{"source":"project_automation","dispatchRole":"executor"}}});
        assert!(group_task(&task));
        task["metadata"]["labels"]["projectGroupExecution"] = json!(false);
        assert!(!group_task(&task));
        assert!(!group_task(&Value::Null));
    }
}

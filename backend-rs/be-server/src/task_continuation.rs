// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json};
use serde_json::{Value, json};
use std::sync::Arc;

use crate::device_identity::resolve_runtime_route_identity;
use crate::task_pipeline_stage_info_repo::get_active_task;
use crate::{http_compat::FastApiError, task_routing::ByTaskId};
use wegent_identity::runtime_model_auth::RuntimeModelUser;
use wegent_task_views::task_detail_api::SubtaskMessage;

#[derive(FromMysqlRow)]
struct SessionEvidence {
    team_id: i64,
    session: Json<Value>,
    bot_ids: Json<Vec<i64>>,
}

impl SessionEvidence {
    fn native_thread(&self) -> Option<(&'static str, &str)> {
        let session = &self.session.0;
        let bot = session.get("botId").or_else(|| session.get("bot_id"))?;
        let bot = bot.as_i64().or_else(|| bot.as_str()?.parse().ok())?;
        if bot <= 0 || !self.bot_ids.0.contains(&bot) {
            return None;
        }
        let (shell, key, alias) = match session["agent"].as_str()? {
            "Codex" => ("Codex", "threadId", "thread_id"),
            "ClaudeCode" => ("ClaudeCode", "sessionId", "session_id"),
            _ => return None,
        };
        let id = session.get(key).or_else(|| session.get(alias))?.as_str()?;
        (!id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
        .then_some((shell, id))
    }
}

#[derive(Default, serde::Deserialize)]
struct ContinuationQuery {
    #[serde(default)]
    include_history: bool,
}

#[brz_http_server::get("/api/tasks/:task_id/wework-continuation")]
async fn task_continuation(
    #[inject(task_views)] views: &wegent_task_views::TaskViewsState,
    task_id: i64,
    #[auth] owner: RuntimeModelUser,
    query: brz_http_server::Query<ContinuationQuery>,
) -> Result<Value, FastApiError> {
    let owner = i64::from(owner.0.id);
    let mut context = continuation_for(&views.mysql, &views.task_store, task_id, owner).await?;
    // Platform turns may use a named Bot Home outside the standalone workbench.
    if query.include_history {
        let detail = wegent_task_views::task_detail_api::assembly::build_task_detail(
            views, task_id, owner, None, false,
        )
        .await
        .map_err(|_| FastApiError::internal())?
        .body;
        context["messages"] = continuation_messages(detail.into_subtask_messages())?;
    }
    Ok(context)
}

fn continuation_messages(
    rows: impl Iterator<Item = SubtaskMessage>,
) -> Result<Value, FastApiError> {
    let mut rows = rows.filter(|row| row.status != "DELETE").peekable();
    let mut messages = Vec::new();
    while let Some(row) = rows.next() {
        let (role, content) = match row.role.as_str() {
            "USER" => ("user", row.prompt.unwrap_or_default()),
            "ASSISTANT" => {
                let result =
                    serde_json::from_str(row.result.get()).map_err(|_| FastApiError::internal())?;
                (
                    "assistant",
                    crate::socketio::chat_references::assistant_text(&result),
                )
            }
            _ => continue,
        };
        let mut message = json!({"role": role, "content": content, "id": format!("platform-{role}-{}", row.id),
            "subtaskId": row.id.to_string(), "status": row.status.to_ascii_lowercase(), "createdAt": row.created_at});
        if role == "user" && row.result.get() != "null" {
            let result: Value =
                serde_json::from_str(row.result.get()).map_err(|_| FastApiError::internal())?;
            if result["source"]["source"] == "wework_control" {
                message["source"] = json!({"source":"wework_control"});
            }
        }
        // A platform reply points to the user's message sequence number.
        // Keep both subtask IDs, but restore the same turn as the live executor.
        if role == "user"
            && let Some(reply) = rows.peek().filter(|reply| {
                reply.role == "ASSISTANT"
                    && reply.task_id == row.task_id
                    && reply.parent_id == Some(row.message_id)
            })
        {
            message["turnId"] = json!(reply.id.to_string());
        }
        messages.push(message);
    }
    Ok(Value::Array(messages))
}

pub(crate) async fn continuation_for(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    user_id: i64,
) -> Result<Value, FastApiError> {
    let missing = || FastApiError::not_found("Task continuation unavailable");
    let task = get_active_task(task_store.as_ref(), task_id)
        .await
        .map_err(dependency)?
        .filter(|task| task.user_id == user_id)
        .ok_or_else(missing)?;
    let document = task.json.to_value();
    let spec = &document["spec"];
    let bound = spec["device_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(missing)?;
    let device = resolve_runtime_route_identity(mysql, user_id, bound)
        .await
        .map_err(dependency)?
        .ok_or_else(missing)?;
    let table = task_store.table_templates().subtasks;
    // Only this owner's device-dispatched assistant turns carry native session evidence.
    let row: SessionEvidence = mysql
        .route(ByTaskId(task_id as u64))
        .fetch_optional(
            format!(
                "SELECT team_id, JSON_EXTRACT(result, '$.executor_session') AS session, bot_ids \
            FROM {table} WHERE task_id = ? AND user_id = ? AND `role` = 'ASSISTANT' \
            AND BINARY executor_namespace = ? AND BINARY executor_name IN (?, ?) \
            AND status <> 'DELETE' AND executor_deleted_at = 0 \
            AND JSON_TYPE(JSON_EXTRACT(result, '$.executor_session')) = 'OBJECT' \
            ORDER BY message_id DESC, id DESC LIMIT 1"
            ),
            (
                task_id,
                user_id,
                format!("user-{user_id}"),
                format!("device-{}", device.runtime_device_id),
                format!("device-{bound}"),
            ),
        )
        .await
        .map_err(dependency)?
        .ok_or_else(missing)?;
    let (shell, thread) = row.native_thread().ok_or_else(missing)?;
    let labels = &document["metadata"]["labels"];
    let model_options = labels["modelOptions"]
        .as_str()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    Ok(json!({
        "team_id": row.team_id, "model_id": labels["modelId"], "model_type": labels["forceOverrideBotModelType"], "model_options": model_options,
        "task_id": task_id, "user_id": user_id, "device_id": device.runtime_device_id,
        "thread_id": thread, "shell_type": shell, "title": spec["title"].as_str().unwrap_or_default(),
        "workspace_path": spec.pointer("/execution/workspace/path").and_then(Value::as_str).unwrap_or_default(),
    }))
}

fn dependency(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "Could not load task continuation");
    FastApiError::internal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_pairs_only_the_declared_reply_and_preserves_message_ids() {
        let row = |task_id, id, role: &str, message_id, parent_id| SubtaskMessage {
            task_id,
            id,
            message_id,
            parent_id,
            role: role.into(),
            status: "COMPLETED".into(),
            prompt: Some("Summary".into()),
            result: brz_json::raw_json(&if id == 101 {
                json!({"source":{"source":"wework_control","extra":"ignored"}})
            } else {
                json!({"value":"Reply"})
            }),
            created_at: None,
        };
        let history = continuation_messages(
            [
                row(1, 101, "USER", 5, None),
                row(1, 220, "ASSISTANT", 6, Some(5)),
                row(1, 311, "USER", 7, None),
                row(1, 425, "ASSISTANT", 8, Some(5)),
                row(1, 513, "USER", 9, None),
                row(2, 632, "ASSISTANT", 10, Some(9)),
            ]
            .into_iter(),
        )
        .unwrap();
        assert_eq!(history[0]["id"], "platform-user-101");
        assert_eq!(history[0]["subtaskId"], "101");
        assert_eq!(history[0]["turnId"], "220");
        assert_eq!(history[0]["source"], json!({"source":"wework_control"}));
        assert!(history[2].get("source").is_none());
        assert_eq!(history[1]["subtaskId"], "220");
        assert_eq!(history[1]["content"], "Reply");
        assert!(history[2].get("turnId").is_none());
        assert!(history[4].get("turnId").is_none());
    }

    #[test]
    fn native_thread_requires_dispatch_bot_and_matching_native_identifier() {
        let evidence = |session| SessionEvidence {
            team_id: 4,
            session: Json(session),
            bot_ids: Json(vec![7]),
        };
        assert_eq!(
            evidence(json!({"agent":"Codex","threadId":"abc","botId":"7"})).native_thread(),
            Some(("Codex", "abc"))
        );
        assert_eq!(
            evidence(json!({"agent":"ClaudeCode","session_id":"b-1","bot_id":7})).native_thread(),
            Some(("ClaudeCode", "b-1"))
        );
        for session in [
            json!({"agent":"Codex","threadId":"abc","botId":"8"}),
            json!({"agent":"ClaudeCode","threadId":"abc","botId":"7"}),
            json!({"agent":"Codex","threadId":"../abc","botId":"7"}),
            json!({"agent":"Codex","threadId":"abc"}),
        ] {
            assert!(evidence(session).native_thread().is_none());
        }
    }
}

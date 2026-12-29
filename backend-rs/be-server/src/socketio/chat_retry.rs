// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/chat` `chat:retry`.
//!
//! Source: `app/api/ws/chat_namespace.py::on_chat_retry` and
//! `_prepare_chat_retry_dispatch`, `app/services/chat/operations/retry.py`
//! (`fetch_retry_context`, `reset_subtask_for_retry`,
//! `extract_model_override_info`), then `trigger_ai_response_unified`.
//!
//! The Same-ID retry reuses the failed assistant subtask, resets it to
//! PENDING, applies the model override labels, and dispatches the same
//! execution request as `chat:send` (built by [`super::chat_trigger`]).

use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

use brz_json::OpaqueJson;
use brz_mysql::{Json, MysqlTransaction as _};
use brz_redis::Redis as _;
use brz_socket_io::{ClientError, Reply};
use serde_json::{Map, Value, json};

use crate::json_compat::python_json_value;
use crate::request_sql::{RouteKey, fetch_optional_as};
use crate::responses::dispatch::DispatchResources;
use crate::socketio::chat_session::ChatSession;
use crate::socketio::chat_trigger::ChatTurn;
use crate::sql_support::StatementArg;
use crate::task_store::task_update_timestamp;
use wegent_execution_request::normalize_executor_session;
use wegent_task_views::task_detail_api::assembly::extract_display_prompt;

use super::chat_support::{access_denied, error_ack, expired, internal_error};

/// The terminal statuses a failed assistant subtask may be retried from.
const RETRYABLE_STATUSES: [&str; 2] = ["FAILED", "CANCELLED"];
/// `_is_code_wiki_task`'s generation-bound label.
const CODE_WIKI_SOURCE: &str = "code_wiki";

/// `on_chat_retry`.
pub(crate) async fn retry(
    state: &Arc<DispatchResources>,
    runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
    session: &ChatSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let entrypoint = if session.is_wework()
        || data.get("client_origin").and_then(Value::as_str) == Some("wework")
    {
        "wework"
    } else {
        "web"
    };
    let mut observation =
        wegent_execution_completion::chat_metrics::RequestObservation::new(entrypoint);
    let Some(payload) = RetryPayload::parse(&data) else {
        return Ok(Reply::payload(error_ack("Invalid payload")));
    };
    if let Some(pending) = expired(session, state.requests.redis.as_ref(), runtime, socket_id) {
        return Ok(Reply::payload(pending.await));
    }
    let user_id = session.user_id();
    if user_id == 0 {
        return Ok(Reply::payload(error_ack("Not authenticated")));
    }
    if let Some(ack) = access_denied(
        &state.requests.mysql,
        &state.requests.task_store,
        session,
        payload.task_id,
        "chat:retry",
    )
    .await?
    {
        return Ok(Reply::payload(ack));
    }
    let prepared = match prepare_retry(
        state.requests.resource_lookup(),
        &state.requests.task_store,
        &state.requests.erp,
        user_id,
        &payload,
    )
    .await
    {
        Ok(prepared) => prepared,
        Err(RetryFailure::Ack(ack)) => return Ok(Reply::payload(ack)),
        Err(RetryFailure::Internal) => return Err(internal_error()),
    };
    observation.accept();
    let attempt_id =
        super::chat_trigger::device_attempt_id(&prepared.turn.task_json, payload.subtask_id);
    tracing::info!(
        task_id = payload.task_id,
        subtask_id = payload.subtask_id,
        execution_attempt_id = %attempt_id,
        current_stage = prepared.turn.task_json["spec"]["currentStage"].as_u64(),
        original_bot_id = prepared.original_bot_id,
        candidate_bot_id = prepared.turn.bot_ids.first().copied(),
        has_model_override = prepared.turn.task_json["metadata"]["labels"]
            ["forceOverrideBotModel"] == "true",
        "chat:retry prepared"
    );
    let triggered = async {
        if state.requests.redis.is_some() {
            crate::chat_guidance::reopen_guidance(
                state.requests.redis.as_ref(),
                payload.task_id,
                payload.subtask_id,
                prepared.was_cancelled,
            )
            .await
            .inspect_err(|error| {
                tracing::warn!(
                    task_id = payload.task_id,
                    subtask_id = payload.subtask_id,
                    execution_attempt_id = %attempt_id,
                    step = "reopen_guidance",
                    status = error.status().as_u16(),
                    "chat:retry step failed"
                );
            })?;
        }
        super::chat_trigger::trigger_existing(state, &prepared.turn, user_id, &attempt_id).await
    }
    .await;
    match triggered {
        Ok(()) => {
            tracing::info!(
                task_id = payload.task_id,
                subtask_id = payload.subtask_id,
                execution_attempt_id = %attempt_id,
                "chat:retry execution trigger accepted"
            );
            Ok(Reply::payload(json!({
                "success": true,
                "execution_attempt_id": attempt_id
            })))
        }
        Err(error) => {
            tracing::error!(
                task_id = payload.task_id,
                subtask_id = payload.subtask_id,
                execution_attempt_id = %attempt_id,
                status = error.status().as_u16(),
                "chat:retry trigger failed"
            );
            finalize_retry_failure(
                state,
                payload.task_id,
                payload.subtask_id,
                user_id,
                prepared.turn.assistant_message_id,
                &error,
            )
            .await;
            Ok(Reply::payload(error_ack("Internal server error")))
        }
    }
}

async fn finalize_retry_failure(
    state: &Arc<DispatchResources>,
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
    message_id: i64,
    error: &crate::http_compat::FastApiError,
) {
    let message = error
        .detail_message()
        .unwrap_or("Execution could not start");
    crate::responses::dispatch::finalize_executor_failure(
        &crate::responses::dispatch::ConsumerState::from_dispatch(state),
        task_id,
        subtask_id,
        user_id,
        Some(message_id),
        (message, "EXECUTOR_DISPATCH_FAILED"),
    )
    .await;
}

/// `ChatRetryPayload`.
struct RetryPayload {
    task_id: i64,
    subtask_id: i64,
    force_override_bot_model: Option<String>,
    force_override_bot_model_type: Option<String>,
    use_model_override: bool,
}

impl RetryPayload {
    fn parse(data: &Value) -> Option<Self> {
        Some(Self {
            task_id: data.get("task_id").and_then(Value::as_i64)?,
            subtask_id: data.get("subtask_id").and_then(Value::as_i64)?,
            force_override_bot_model: data
                .get("force_override_bot_model")
                .and_then(Value::as_str)
                .map(str::to_string),
            force_override_bot_model_type: data
                .get("force_override_bot_model_type")
                .and_then(Value::as_str)
                .map(str::to_string),
            use_model_override: data
                .get("use_model_override")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }
}

/// Why retry preparation stopped.
enum RetryFailure {
    /// The source returns this error dict to the client.
    Ack(Value),
    /// A dependency read or write failed.
    Internal,
}

/// The trigger input after the reset.
struct PreparedRetry {
    turn: ChatTurn,
    was_cancelled: bool,
    original_bot_id: Option<i64>,
}

/// One failed assistant subtask (`fetch_retry_context`).
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct FailedSubtask {
    #[mysql(rename = "id")]
    id: i64,
    #[mysql(rename = "team_id")]
    team_id: i64,
    #[mysql(rename = "parent_id")]
    parent_id: Option<i64>,
    #[mysql(rename = "status")]
    status: String,
    #[mysql(rename = "message_id")]
    message_id: i64,
    #[mysql(rename = "bot_ids")]
    bot_ids: Option<Json<Option<Vec<i64>>>>,
    #[mysql(rename = "executor_name")]
    executor_name: Option<String>,
    #[mysql(rename = "executor_namespace")]
    executor_namespace: Option<String>,
    #[mysql(rename = "result")]
    result: Option<Json<OpaqueJson>>,
    #[mysql(rename = "created_at")]
    created_at: Option<chrono::NaiveDateTime>,
}

/// One user subtask (`get_user_by_task_message_id`).
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct UserSubtask {
    #[mysql(rename = "id")]
    id: i64,
    #[mysql(rename = "prompt")]
    prompt: Option<String>,
    #[mysql(rename = "result")]
    result: Option<Json<OpaqueJson>>,
}

/// One task row (`get_non_deleted_task`).
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct TaskRow {
    #[mysql(rename = "user_id")]
    user_id: i32,
    #[mysql(rename = "json")]
    json: Json<OpaqueJson>,
    #[mysql(rename = "is_active")]
    is_active: i64,
}

/// `_prepare_chat_retry_dispatch`.
async fn prepare_retry(
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    user_id: i64,
    payload: &RetryPayload,
) -> Result<PreparedRetry, RetryFailure> {
    let tables = task_store
        .message_edit_tables(payload.task_id)
        .await
        .map_err(|_| RetryFailure::Internal)?;
    let failed = fetch_failed_subtask(lookup.mysql, &tables.subtasks, payload).await?;
    let Some(failed) = failed else {
        return Err(RetryFailure::Ack(error_ack("AI subtask not found")));
    };
    let task = fetch_task(lookup.mysql, &tables.tasks, payload.task_id).await?;
    let Some(task) = task else {
        return Err(RetryFailure::Ack(error_ack("Task not found")));
    };
    let task_owner = i64::from(task.user_id);
    let team = crate::responses::create::resolution::team_by_id(lookup.mysql, failed.team_id)
        .await
        .map_err(|_| RetryFailure::Internal)?;
    let Some(team) = team else {
        return Err(RetryFailure::Ack(error_ack("Team not found")));
    };
    let user_subtask = match failed.parent_id {
        Some(parent_id) => {
            fetch_user_subtask(lookup.mysql, &tables.subtasks, payload.task_id, parent_id).await?
        }
        None => None,
    };
    let Some(user_subtask) = user_subtask else {
        return Err(RetryFailure::Ack(error_ack("User message not found")));
    };
    let mut task_json = task.json.0.to_value();
    if is_code_wiki_task(&task_json) {
        tracing::info!(
            task_id = payload.task_id,
            "chat:retry rejected for Code Wiki task"
        );
        return Err(RetryFailure::Ack(error_ack(
            "Code Wiki task retry is not supported. Start a new Code Wiki generation.",
        )));
    }
    if !RETRYABLE_STATUSES.contains(&failed.status.as_str()) {
        return Err(RetryFailure::Ack(error_ack(&format!(
            "Cannot retry subtask in {} state",
            failed.status
        ))));
    }
    let user = crate::user_reader::user_entity_by_id(lookup.mysql, user_id)
        .await
        .map_err(|_| RetryFailure::Internal)?;
    if user.is_none() {
        return Err(RetryFailure::Ack(error_ack("User not found")));
    }
    let stored_bot_ids = failed.bot_ids.and_then(|ids| ids.0).unwrap_or_default();
    let original_bot_id = stored_bot_ids.first().copied();
    let bot_ids = retry_bot_ids(lookup, erp, &team, &task_json, stored_bot_ids).await?;
    let retry_result = failed
        .result
        .as_ref()
        .map(|result| result.0.to_value())
        .unwrap_or_else(|| json!({}));
    let retry_session = normalize_executor_session(retry_result.get("executor_session"));
    let reset = reset_subtask_for_retry(
        lookup.mysql,
        lookup.redis,
        task_store,
        &tables,
        payload,
        &failed.status,
        task_owner,
        &mut task_json,
        retry_session.as_ref(),
    );
    if let Some(redis) = lookup.redis {
        use wegent_execution_completion::delivery::{device_delivery_lock_key, with_owned_lease};
        with_owned_lease(
            redis,
            &device_delivery_lock_key(payload.subtask_id),
            || RetryFailure::Internal,
            None,
            |_| reset,
        )
        .await?;
    } else {
        reset.await?;
    }
    let message = extract_display_prompt(user_subtask.prompt.as_deref()).unwrap_or_default();
    // Follow-ups reuse the device bound to the Task (`extract_task_device_id`).
    let device_id = task_json
        .pointer("/spec/device_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(PreparedRetry {
        was_cancelled: failed.status == "CANCELLED",
        original_bot_id,
        turn: ChatTurn {
            device_bot: None,
            task_id: payload.task_id,
            task_owner_user_id: task_owner,
            is_subscription: task.is_active == 2,
            user_subtask_id: user_subtask.id,
            assistant_subtask_id: failed.id,
            user_message_id: failed.parent_id.unwrap_or_default(),
            assistant_message_id: failed.message_id,
            team_id: team.id,
            bot_ids,
            new_session: false,
            allow_new_session_fallback: task_owner == user_id,
            message,
            interactive_form_answer: None,
            additional_skills: Vec::new(),
            options: super::chat_trigger::ChatTurnOptions {
                generation: user_subtask
                    .result
                    .as_ref()
                    .and_then(|result| retry_image_generation(&result.0.to_value())),
                ..Default::default()
            },
            is_group_chat: task_json
                .pointer("/spec/is_group_chat")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            project_id: 0,
            client_origin: "frontend".to_string(),
            device_id,
            task_json,
            created_git_repository: None,
            executor_name: failed.executor_name.unwrap_or_default(),
            executor_namespace: failed.executor_namespace.unwrap_or_default(),
            assistant_created_at: failed.created_at,
            user_created_at: String::new(),
            existing_history: Vec::new(),
            existing_subtask_ids: Vec::new(),
            has_conversation_references: true,
        },
    })
}

/// `subtask_store.get_retry_assistant`.
async fn fetch_failed_subtask(
    mysql: &MysqlService,
    table: &str,
    payload: &RetryPayload,
) -> Result<Option<FailedSubtask>, RetryFailure> {
    let statement = format!(
        "SELECT id, task_id, team_id, parent_id, status, message_id, bot_ids, executor_name, \
         executor_namespace, result, created_at FROM `{table}` WHERE id = ? AND task_id = ? \
         AND `role` = 'ASSISTANT' LIMIT 1"
    );
    let mut handle = mysql;
    fetch_optional_as(
        &mut handle,
        RouteKey::None,
        &statement,
        vec![
            StatementArg::Int(payload.subtask_id),
            StatementArg::Int(payload.task_id),
        ],
    )
    .await
    .map_err(|_| RetryFailure::Internal)
}

/// `task_store.get_non_deleted_task`.
async fn fetch_task(
    mysql: &MysqlService,
    table: &str,
    task_id: i64,
) -> Result<Option<TaskRow>, RetryFailure> {
    let statement = format!(
        "SELECT user_id, json, is_active FROM `{table}` WHERE id = ? AND kind = 'Task' \
         AND is_active != 0 LIMIT 1"
    );
    let mut handle = mysql;
    fetch_optional_as(
        &mut handle,
        RouteKey::None,
        &statement,
        vec![StatementArg::Int(task_id)],
    )
    .await
    .map_err(|_| RetryFailure::Internal)
}

/// `subtask_store.get_user_by_task_message_id`.
async fn fetch_user_subtask(
    mysql: &MysqlService,
    table: &str,
    task_id: i64,
    message_id: i64,
) -> Result<Option<UserSubtask>, RetryFailure> {
    let statement = format!(
        "SELECT id, prompt, result FROM `{table}` WHERE task_id = ? AND message_id = ? \
         AND `role` = 'USER' LIMIT 1"
    );
    let mut handle = mysql;
    fetch_optional_as(
        &mut handle,
        RouteKey::None,
        &statement,
        vec![StatementArg::Int(task_id), StatementArg::Int(message_id)],
    )
    .await
    .map_err(|_| RetryFailure::Internal)
}

fn retry_image_generation(result: &Value) -> Option<Value> {
    let size = result.pointer("/image_config/size")?.as_str()?;
    Some(json!({ "size": size }))
}

/// `_is_code_wiki_task`.
fn is_code_wiki_task(task_json: &Value) -> bool {
    task_json
        .pointer("/metadata/labels/source")
        .and_then(Value::as_str)
        == Some(CODE_WIKI_SOURCE)
}

/// `reset_subtask_for_retry`: reset the subtask and mark the task PENDING on
/// one transaction, then refresh both rows.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn reset_subtask_for_retry(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    tables: &crate::task_store::MessageEditTables,
    payload: &RetryPayload,
    previous_status: &str,
    task_owner: i64,
    task_json: &mut Value,
    executor_session: Option<&Value>,
) -> Result<(), RetryFailure> {
    let subtasks = tables.subtasks.clone();
    let task_table = tables.tasks.clone();
    let now = local_isoformat();
    let row_now = task_update_timestamp();
    let previous_attempt = super::chat_trigger::device_attempt_id(task_json, payload.subtask_id);
    let mut nonce = [0u8; 16];
    getrandom::getrandom(&mut nonce).map_err(|_| RetryFailure::Internal)?;
    let attempt: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    let reset_result =
        executor_session.map(|session| python_json_value(&json!({"executor_session": session})));
    let pending = mysql
        .with_transaction(async |transaction| {
            let row: Option<(Json<Value>,)> = transaction.fetch_optional(
                format!("SELECT json FROM {task_table} WHERE id=? AND user_id=? AND kind='Task' AND is_active!=0 FOR UPDATE"),
                (payload.task_id, task_owner)
            ).await?;
            let Some((Json(mut pending),)) = row else { return Ok(None) };
            if super::chat_trigger::device_attempt_id(&pending, payload.subtask_id) != previous_attempt {
                return Ok(None);
            }
            apply_model_override(payload, &mut pending);
            crate::responses::create::continuation::mark_pending(&mut pending, &now);
            pending["status"]["executionAttempts"][payload.subtask_id.to_string()] = json!(attempt);
            let updated = transaction
                .execute(
                    &format!(
                        "UPDATE {subtasks} SET status=?, progress=?, result=?, \
                         error_message=?, updated_at=? WHERE {subtasks}.id = ? AND status = ?"
                    ),
                    (
                        "PENDING".to_string(),
                        0_i64,
                        reset_result,
                        String::new(),
                        now.clone(),
                        payload.subtask_id,
                        previous_status,
                    ),
                )
                .await?;
            if updated.rows_affected == 0 {
                return Ok(None);
            }
            // Clear stale cancellation while the reset is still private to this
            // transaction. A cancel for the new attempt can only see PENDING
            // after commit, and a concurrent retry cannot clear its flag.
            if let Some(redis) = optional_redis {
                let key = wegent_execution_runtime::stream_state::cancel_key(payload.subtask_id);
                redis.del(key.as_str()).await.map_err(|error| {
                    tracing::warn!(%error, subtask_id = payload.subtask_id, "retry cancel cleanup failed");
                    brz_mysql::MysqlError::InvalidQuery {
                        reason: "could not clear previous cancellation".to_string(),
                    }
                })?;
            }
            transaction
                .execute(
                    &format!(
                        "UPDATE {task_table} SET json=?, updated_at=? WHERE {task_table}.id = ?"
                    ),
                    (python_json_value(&pending), row_now.clone(), payload.task_id),
                )
                .await?;
            Ok(Some(pending))
        })
        .await
        .map_err(|_| RetryFailure::Internal)?;
    let Some(pending) = pending else {
        return Err(RetryFailure::Ack(error_ack(
            "Subtask state changed before retry",
        )));
    };
    *task_json = pending;
    let _ = task_store
        .refresh_subtask(payload.task_id, payload.subtask_id)
        .await;
    let _ = task_store.refresh_task(payload.task_id, task_owner).await;
    Ok(())
}

/// `extract_model_override_info` + the label rewrite.
fn apply_model_override(payload: &RetryPayload, task_json: &mut Value) {
    let (model_id, model_type) = if payload.use_model_override {
        (
            payload.force_override_bot_model.clone(),
            payload.force_override_bot_model_type.clone(),
        )
    } else {
        extract_model_override_info(task_json)
    };
    if let Some(model_id) = model_id {
        let labels = labels_mut(task_json);
        labels.insert("modelId".into(), Value::String(model_id));
        labels.insert("forceOverrideBotModel".into(), Value::String("true".into()));
        match model_type {
            Some(model_type) => {
                labels.insert(
                    "forceOverrideBotModelType".into(),
                    Value::String(model_type),
                );
            }
            None => {
                labels.remove("forceOverrideBotModelType");
            }
        }
    } else if payload.use_model_override {
        let labels = labels_mut(task_json);
        for key in [
            "modelId",
            "forceOverrideBotModel",
            "forceOverrideBotModelType",
        ] {
            labels.remove(key);
        }
    }
}

/// `Task.metadata.labels` (`setdefault` chains).
fn labels_mut(task_json: &mut Value) -> &mut Map<String, Value> {
    let root = task_json.as_object_mut().expect("task JSON is an object");
    let metadata = root
        .entry("metadata".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let metadata = metadata.as_object_mut().expect("metadata is an object");
    metadata
        .entry("labels".to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .expect("labels is an object")
}

/// `extract_model_override_info`: `(model_id, force_override)`.
fn extract_model_override_info(task_json: &Value) -> (Option<String>, Option<String>) {
    let labels = task_json.pointer("/metadata/labels");
    let spec = task_json.get("spec");
    let model_id = labels
        .and_then(|labels| labels.get("modelId"))
        .and_then(Value::as_str)
        .or_else(|| {
            spec.and_then(|spec| spec.get("modelId"))
                .and_then(Value::as_str)
        })
        .map(str::to_string);
    let force = labels
        .and_then(|labels| labels.get("forceOverrideBotModel"))
        .and_then(Value::as_str)
        == Some("true")
        || spec
            .and_then(|spec| spec.get("forceOverrideBotModel"))
            .and_then(Value::as_str)
            == Some("true");
    let model_type = labels
        .and_then(|labels| labels.get("forceOverrideBotModelType"))
        .and_then(Value::as_str)
        .map(str::to_string);
    (if force { model_id } else { None }, model_type)
}

/// Python validates a pipeline's current stage against the original subtask
/// binding. Historical rows without that binding use the current stage Bot.
async fn retry_bot_ids(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    team: &crate::responses::create::resolution::KindRow,
    task: &Value,
    stored_bot_ids: Vec<i64>,
) -> Result<Vec<i64>, RetryFailure> {
    use crate::responses::create::resolution::resolve_team_bots;

    let team_json = &team.json.0;
    let spec = &task["spec"];
    let pipeline = team_json["spec"]["collaborationModel"] == "pipeline";
    if pipeline {
        let reference = &spec["teamRef"];
        let owner = &reference["user_id"];
        if reference["name"] != team.name
            || reference["namespace"].as_str().unwrap_or("default") != team.namespace
            || !owner.is_null()
                && owner.as_i64().or_else(|| owner.as_str()?.parse().ok()) != Some(team.user_id)
        {
            return Err(RetryFailure::Ack(error_ack(
                "Pipeline Team binding changed",
            )));
        }
        if !stored_bot_ids.is_empty() {
            return Ok(stored_bot_ids);
        }
    }
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        lookup.mysql,
        lookup.redis,
        erp.as_ref(),
        lookup.entity_resolvers,
    );
    if pipeline {
        let stage = match &spec["currentStage"] {
            Value::Null => Some(0),
            index => index.as_u64().and_then(|value| usize::try_from(value).ok()),
        };
        let member = stage
            .and_then(|index| team_json["spec"]["members"].get(index))
            .ok_or_else(|| RetryFailure::Ack(error_ack("Pipeline stage is out of range")))?;
        let reference = &member["botRef"];
        let unavailable = || RetryFailure::Ack(error_ack("Pipeline stage Bot is unavailable"));
        let name = reference["name"].as_str().ok_or_else(unavailable)?;
        let namespace = reference["namespace"].as_str().unwrap_or("default");
        let bot = cache
            .get_by_name_and_namespace_row(team.user_id, "Bot", namespace, name)
            .await
            .map_err(|error| {
                tracing::warn!(
                    team_id = team.id,
                    mysql_code = error.database_code(),
                    step = "resolve_legacy_pipeline_stage_bot",
                    "chat:retry preparation failed"
                );
                RetryFailure::Internal
            })?
            .ok_or_else(unavailable)?;
        return Ok(vec![bot.kinds_id]);
    }
    resolve_team_bots(&cache, team.user_id, team_json)
        .await
        .map(|bots| bots.bot_ids)
        .map_err(|_| RetryFailure::Internal)
}

/// `datetime.now().isoformat()`.
fn local_isoformat() -> String {
    chrono::Local::now()
        .naive_local()
        .format("%Y-%m-%dT%H:%M:%S%.6f")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn failed_subtask_retry_preserves_stage_bot_and_session_proof() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as SqlValue};

        let result = json!({
            "value": "failed answer",
            "executor_session": {
                "agent": "Claude Code",
                "bot_id": 23,
                "session_id": "session-1",
                "extra": "ignored"
            }
        });
        let fixture = MysqlRows::start_results(move |sql| {
            if !sql.starts_with("SELECT id, task_id, team_id") {
                return (vec![], vec![]);
            }
            let columns = sql
                .strip_prefix("SELECT ")
                .unwrap()
                .split(" FROM ")
                .next()
                .unwrap();
            let row = vec![
                ("id", SqlValue::I64(20)),
                ("task_id", SqlValue::I64(10)),
                ("team_id", SqlValue::I64(5)),
                ("parent_id", SqlValue::I64(19)),
                ("status", SqlValue::Text("FAILED".into())),
                ("message_id", SqlValue::I64(2)),
                ("bot_ids", SqlValue::Text("[23]".into())),
                ("executor_name", SqlValue::Text("executor-1".into())),
                ("executor_namespace", SqlValue::Text("default".into())),
                ("result", SqlValue::Text(result.to_string())),
                ("created_at", SqlValue::DateTime),
            ]
            .into_iter()
            .filter(|(name, _)| columns.split(',').any(|column| column.trim() == *name))
            .collect::<Vec<_>>();
            (row.clone(), vec![row])
        })
        .await;
        let state = crate::app_test_support::app(fixture.mysql.clone());
        let payload = RetryPayload::parse(&json!({"task_id": 10, "subtask_id": 20})).unwrap();
        let failed = fetch_failed_subtask(&state.mysql, "subtasks", &payload)
            .await
            .unwrap_or_else(|_| panic!("failed subtask must decode"))
            .expect("failed subtask");
        let result = failed.result.expect("persisted result").0.to_value();
        let team = crate::responses::create::resolution::KindRow {
            id: 5,
            user_id: 0,
            name: "pipeline".into(),
            namespace: "default".into(),
            kind: "Team".into(),
            json: Json(json!({"spec": {
                "collaborationModel": "pipeline",
                "members": [
                    {"botRef": {"name": "first"}},
                    {"botRef": {"name": "second"}}
                ]
            }})),
            is_active: 1,
            created_at: None,
            updated_at: None,
        };
        let stored = failed
            .bot_ids
            .and_then(|ids| ids.0)
            .expect("persisted Bot IDs");
        for (owner, valid) in [
            (Value::Null, true),
            (json!(0), true),
            (json!("0"), true),
            (json!("1"), false),
            (json!("unknown"), false),
        ] {
            let task = json!({"spec": {"currentStage": 1, "teamRef": {
                "name": "pipeline", "user_id": owner
            }}});
            let result = retry_bot_ids(
                state.resource_lookup(),
                &state.erp,
                &team,
                &task,
                stored.clone(),
            )
            .await;
            if valid {
                assert_eq!(
                    result.unwrap_or_else(|_| panic!("expected binding to match owner {owner}")),
                    vec![23]
                );
            } else {
                assert!(matches!(result, Err(RetryFailure::Ack(_))), "owner {owner}");
            }
        }

        assert_eq!(
            normalize_executor_session(result.get("executor_session")),
            Some(json!({
                "agent": "Claude Code",
                "sessionId": "session-1",
                "botId": 23
            }))
        );
    }

    #[tokio::test]
    async fn offline_device_retry_finalizes_pending_subtask_and_task() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};
        use crate::task_store_statements::{subtask_column_index, task_column_index};

        let fixture = MysqlRows::start_results(|sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![]);
            }
            if sql.contains("ORDER BY message_id DESC, id DESC LIMIT 1") {
                let row = vec![("id", SqlValue::I64(20))];
                return (row.clone(), vec![row]);
            }
            let mut row: Row;
            if sql.contains("FROM subtasks") || sql.contains("FROM `subtasks`") {
                row = vec![("unused", SqlValue::Null); 23];
                for (column, value) in [
                    ("id", SqlValue::I64(20)),
                    ("task_id", SqlValue::I64(10)),
                    ("user_id", SqlValue::I32(7)),
                    (
                        "status",
                        SqlValue::Text(
                            if sql.ends_with("FOR UPDATE") {
                                "PENDING"
                            } else {
                                "FAILED"
                            }
                            .into(),
                        ),
                    ),
                ] {
                    row[subtask_column_index(column).unwrap()] = (column, value);
                }
            } else if sql.contains("FROM tasks") || sql.contains("FROM `tasks`") {
                row = vec![("unused", SqlValue::Null); 12];
                for (column, value) in [
                    ("id", SqlValue::I64(10)),
                    ("user_id", SqlValue::I32(7)),
                    (
                        "json",
                        SqlValue::Text(json!({"status": {"status": "PENDING"}}).to_string()),
                    ),
                ] {
                    row[task_column_index(column).unwrap()] = (column, value);
                }
            } else {
                return (vec![("id", SqlValue::I64(0))], vec![]);
            }
            (row.clone(), vec![row])
        })
        .await;
        let state = crate::app_test_support::app(fixture.mysql.clone());
        let error = crate::http_compat::FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "Selected device is offline",
        );

        finalize_retry_failure(state.dispatch_resources(), 10, 20, 7, 2, &error).await;

        let queries = fixture.queries();
        let subtask_lock = queries.iter().position(|sql| {
            sql.contains("FROM subtasks") && sql.trim_end().ends_with("FOR UPDATE")
        });
        let subtask_write = queries
            .iter()
            .position(|sql| sql.starts_with("UPDATE subtasks"));
        let task_write = queries
            .iter()
            .position(|sql| sql.starts_with("UPDATE tasks"));
        assert!(
            matches!((subtask_lock, subtask_write, task_write), (Some(lock), Some(subtask), Some(task)) if lock < subtask && subtask < task),
            "{queries:?}"
        );
    }

    #[test]
    fn retry_restores_image_size_from_the_user_turn() {
        assert_eq!(
            retry_image_generation(&json!({
                "image_config": {"model": "gpt-image-e2e", "size": "1536x1024"}
            })),
            Some(json!({ "size": "1536x1024" }))
        );
        assert_eq!(retry_image_generation(&Value::Null), None);
        assert_eq!(
            retry_image_generation(&json!({"image_config": {"size": null}})),
            None
        );
    }

    #[test]
    fn retry_preserves_only_a_structurally_valid_executor_session() {
        assert_eq!(
            normalize_executor_session(Some(&json!({
                "agent": "Claude Code",
                "bot_id": 23,
                "session_id": "session-1",
                "extra": "ignored"
            }))),
            Some(json!({
                "agent": "Claude Code",
                "sessionId": "session-1",
                "botId": 23
            }))
        );
        assert_eq!(
            normalize_executor_session(Some(&json!({"agent": "Codex"}))),
            None
        );
        assert_eq!(normalize_executor_session(None), None);
    }
}

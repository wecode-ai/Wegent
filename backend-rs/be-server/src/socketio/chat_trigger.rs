// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/chat` `chat:send`'s post-commit trigger.
//!
//! Source: `app/api/ws/chat_namespace.py::on_chat_send` broadcasts the user
//! message (`_broadcast_user_message`, `:1344`) and schedules
//! `asyncio.create_task(_trigger_ai())` (`:1226`), which calls
//! `trigger_ai_response_unified` (`app/services/chat/trigger/unified.py:92`):
//! refresh the ORM rows, build the execution request and hand it to
//! `ExecutionDispatcher.dispatch`, whose default emitter is the
//! `WebSocketResultEmitter` for this namespace.
//!
//! The ACK has already been returned by the time this module runs; both halves
//! are asynchronous with respect to it.

use crate::task_store::TaskStore;
use crate::task_view_state::CompletionHooks;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::http_compat::FastApiError;
use crate::internal_callback::emitter::CreatedTask;
use crate::internal_callback::publish_emit_in_room_skipping;
use crate::request_sql::{RouteKey, fetch_optional_as};
use crate::responses::create::contexts;
use crate::responses::create::request::{BuildExecutionRequestInput, build_chat_for_caller};
use crate::responses::create::team_member_context;
use crate::responses::create::{resolution, seam, subtask_bot};
use crate::responses::dispatch::DispatchResources;
use crate::sql_support::StatementArg;
use wegent_task_views::task_detail_api::views::context_brief_fields;

/// `CLIENT_ORIGIN_FRONTEND`.
const CLIENT_ORIGIN_FRONTEND: &str = "frontend";
/// `ContextType.CONVERSATION.value`: conversation references may point at
/// tasks the recipient cannot access, so the broadcast omits them.
const CONVERSATION_CONTEXT: &str = "conversation";

/// The persisted turn the trigger consumes, captured inside the `chat:send`
/// transaction (`prepare_execution_session`'s result).
#[derive(Debug, Clone)]
pub(crate) struct ChatTurn {
    pub task_id: i64,
    pub task_owner_user_id: i64,
    pub is_subscription: bool,
    pub user_subtask_id: i64,
    pub assistant_subtask_id: i64,
    pub user_message_id: i64,
    pub assistant_message_id: i64,
    pub team_id: i64,
    pub bot_ids: Vec<i64>,
    pub device_bot: Option<Arc<resolution::KindRow>>,
    pub new_session: bool,
    /// Continuations may start a fresh native session when no authenticated
    /// prior session evidence exists.
    pub allow_new_session_fallback: bool,
    pub message: String,
    pub interactive_form_answer: Option<Value>,
    pub additional_skills: Vec<Value>,
    pub options: ChatTurnOptions,
    pub is_group_chat: bool,
    pub project_id: i64,
    pub client_origin: String,
    /// The validated device target (`resolve_chat_task_device_id`); routing
    /// selects the device WebSocket dispatch whenever it is present.
    pub device_id: Option<String>,
    pub task_json: Value,
    /// Repository written with a newly created Git task. The trigger runs only
    /// after that transaction commits, when the replica can still lag.
    pub created_git_repository: Option<Value>,
    pub executor_name: String,
    pub executor_namespace: String,
    /// The inserted assistant subtask's `created_at` captured inside the
    /// setup savepoint (`TaskRunMetricHooks._after_flush_postexec`).
    pub assistant_created_at: Option<chrono::NaiveDateTime>,
    /// The user subtask's persisted `created_at` (`isoformat()` shape), read by
    /// the post-commit refresh on the handler's admitted path and reused by
    /// `_broadcast_user_message` instead of a second read.
    pub user_created_at: String,
    /// `create_task_and_subtasks`' `existing_subtasks`: the task's rows from
    /// before this turn, used to rebuild an empty `chat:history` cache.
    pub existing_history: Vec<(i64, String, String, String, Value)>,
    /// The same rows' primary keys in the same (message) order. The memory
    /// block reloads each row by `subtask.id` (`f084b6fc` qs173-175), never by
    /// the `message_id` carried in `existing_history`.
    pub existing_subtask_ids: Vec<i64>,
    pub has_conversation_references: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct ChatTurnOptions {
    pub enable_deep_thinking: bool,
    pub enable_web_search: bool,
    pub enable_clarification: bool,
    pub model_options: Option<Value>,
    pub generation: Option<Value>,
}

impl Default for ChatTurnOptions {
    fn default() -> Self {
        Self {
            enable_deep_thinking: true,
            enable_web_search: false,
            enable_clarification: false,
            model_options: None,
            generation: None,
        }
    }
}

/// Run `_broadcast_user_message` and then the asynchronous `_trigger_ai`.
///
/// The broadcast is awaited like the Source's `self.emit` (its failure ends
/// the handler with the Source's error dict), while the trigger runs in its
/// own task so the ACK is never delayed by the request build or the stream.
pub(crate) async fn after_commit(
    state: &Arc<DispatchResources>,
    turn: &ChatTurn,
    user_id: i64,
    user_name: &str,
    socket_id: &str,
) -> Result<(), FastApiError> {
    broadcast_user_message(
        &state.requests.mysql,
        state.requests.redis.as_ref(),
        &state.requests.task_store,
        turn,
        user_id,
        user_name,
        socket_id,
    )
    .await?;
    schedule(state, turn, user_id, None);
    Ok(())
}

struct TriggerContext {
    team: resolution::KindRow,
    user: crate::user_reader::UserRecord,
    echo_user_message: bool,
}

/// REST schedules a detached turn only after loading all four ORM entities.
pub(crate) async fn schedule_device(
    state: &Arc<DispatchResources>,
    turn: &ChatTurn,
    user_id: i64,
    echo_user_message: bool,
) -> Result<(), FastApiError> {
    let mut context = refresh_trigger_context(
        &state.requests.mysql,
        &state.requests.task_store,
        turn,
        user_id,
        true,
    )
    .await?;
    context.echo_user_message = echo_user_message;
    schedule(state, turn, user_id, Some(context));
    Ok(())
}

fn schedule(
    state: &Arc<DispatchResources>,
    turn: &ChatTurn,
    user_id: i64,
    context: Option<TriggerContext>,
) {
    if turn.assistant_subtask_id == 0 {
        return;
    }
    let state = Arc::clone(state);
    let turn = turn.clone();
    tokio::spawn(async move {
        if let Err(error) = trigger_ai(&state, &turn, user_id, context, None).await {
            tracing::error!(
                ?error,
                task_id = turn.task_id,
                subtask_id = turn.assistant_subtask_id,
                "chat:send AI trigger failed"
            );
            // A concurrent cancellation can make the subtask undispatchable.
            // Preserve that terminal state instead of marking the turn failed.
            if !wegent_responses_streaming::streaming_bridge::is_subtask_not_dispatchable(&error) {
                finalize_trigger_failure(&state.hooks, &turn, user_id, &error).await;
            }
        }
    });
}

async fn finalize_trigger_failure(
    hooks: &CompletionHooks,
    turn: &ChatTurn,
    user_id: i64,
    error: &FastApiError,
) {
    use crate::internal_callback::{
        completion, emitter,
        event::{EventType, ExecutionEvent},
    };

    let Some(redis) = hooks.mutations.views.redis.as_ref() else {
        tracing::error!(
            task_id = turn.task_id,
            "chat:send failure cannot be finalized without Redis"
        );
        return;
    };
    let message = if error.status().is_server_error() {
        "Internal server error"
    } else {
        error
            .detail_message()
            .unwrap_or("Execution could not start")
    };
    let code = if error.status().is_server_error() {
        "INTERNAL_ERROR"
    } else {
        "VALIDATION_ERROR"
    };
    let ctx = hooks.completion(redis);
    let Ok(Some(committed)) = completion::complete_terminal_event(
        &ctx,
        turn.task_id,
        turn.assistant_subtask_id,
        "FAILED",
        None,
        Some(message),
        Some(code),
        None,
        None,
    )
    .await
    else {
        return;
    };
    let result = committed.result;
    let mut event = ExecutionEvent::new(EventType::Error, turn.task_id, turn.assistant_subtask_id);
    event.message_id = Some(turn.assistant_message_id);
    event.error = Some(message.to_owned());
    event.error_code = Some(code.to_owned());
    if let Err(error) = emitter::emit_terminal_frames(
        redis,
        &event,
        Some(user_id),
        result.as_ref().unwrap_or(&Value::Null),
        None,
    )
    .await
    {
        tracing::warn!(%error, task_id = turn.task_id, "chat:send failure notification failed");
    }
}

/// `_broadcast_user_message` (`chat_namespace.py:1344-1430`): publish the
/// user subtask's `chat:message` into the task room, excluding the sender.
async fn broadcast_user_message(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    turn: &ChatTurn,
    user_id: i64,
    user_name: &str,
    socket_id: &str,
) -> Result<(), FastApiError> {
    let Some(redis) = optional_redis else {
        return Ok(());
    };
    // `link_contexts_to_subtask` (`preprocessing/contexts.py:697-838`) reads
    // its arguments from the session the setup commit expired: the user
    // Subtask before its own transaction commits (`chat_namespace.py:1174`),
    // then — after that commit — the Task and the user Subtask again for the
    // broadcast stage (`chat_namespace.py:1344`, between the Task and the
    // contexts read). Both Subtask reads render the same labeled projection
    // and row, so replay consumes them in this order.
    let link_tables = task_store
        .message_edit_tables(turn.task_id)
        .await
        .map_err(dependency)?;
    let mut handle = mysql;
    // `#180`: `link_contexts_to_subtask`'s `subtask_id=user_subtask.id`.
    fetch_optional_as::<brz_mysql::MysqlRow>(
        &mut handle,
        RouteKey::None,
        &crate::task_store_statements::subtask_by_id_labeled_refresh_statement(
            &link_tables.subtasks,
        ),
        vec![StatementArg::Int(turn.user_subtask_id)],
    )
    .await
    .map_err(dependency)?;
    // `#184`: the broadcast stage's Task reload.
    fetch_optional_as::<brz_mysql::MysqlRow>(
        &mut handle,
        RouteKey::None,
        &crate::task_store_statements::task_by_id_labeled_refresh_statement(&link_tables.tasks),
        vec![StatementArg::Int(turn.task_id)],
    )
    .await
    .map_err(dependency)?;
    // `#185`: the broadcast stage's user Subtask reload
    // (`user_subtask.result` / `created_at` after the commit expired them).
    fetch_optional_as::<brz_mysql::MysqlRow>(
        &mut handle,
        RouteKey::None,
        &crate::task_store_statements::subtask_by_id_labeled_refresh_statement(
            &link_tables.subtasks,
        ),
        vec![StatementArg::Int(turn.user_subtask_id)],
    )
    .await
    .map_err(dependency)?;
    // `user_subtask.created_at` is the persisted DATETIME column, decoded by
    // the subtask mapper position (`created_at` is not in the task mapper
    // order). The post-commit refresh on the handler's admitted path already
    // read it, so the broadcast reuses that value instead of a second read.
    let created_at = turn.user_created_at.clone();
    // `context_service.get_briefs_by_subtask`: every context in creation
    // order, minus conversation references.
    let rows = contexts::contexts_by_subtask(mysql, turn.user_subtask_id)
        .await
        .map_err(dependency)?;
    let context_rows = rows
        .into_iter()
        .filter(|row| row.context_type != CONVERSATION_CONTEXT)
        .map(
            |row| wegent_task_views::task_detail_api::repository::ContextRow {
                subtask_contexts_id: row.id,
                subtask_contexts_subtask_id: row.subtask_id,
                subtask_contexts_context_type: row.context_type,
                subtask_contexts_name: Some(row.name),
                subtask_contexts_status: Some(row.status),
                subtask_contexts_type_data: Some(brz_mysql::Json(
                    brz_json::OpaqueJson::from_serializable(&row.type_data.0),
                )),
            },
        )
        .collect::<Vec<_>>();
    let contexts_list = context_rows
        .iter()
        .map(|row| serde_json::to_value(context_brief_fields(row)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            tracing::error!(%error, "chat:message context serialization failed");
            FastApiError::internal()
        })?;
    let payload = json!({
        "subtask_id": turn.user_subtask_id,
        "task_id": turn.task_id,
        "message_id": turn.user_message_id,
        "role": "user",
        "content": turn.message,
        "sender": {
            "user_id": user_id,
            "user_name": user_name,
        },
        "created_at": created_at,
        "attachment": Value::Null,
        "attachments": [],
        "contexts": contexts_list,
        "source": Value::Null,
    });
    if let Err(error) = publish_emit_in_room_skipping(
        redis,
        "chat:message",
        &format!("task:{}", turn.task_id),
        payload,
        Some(socket_id),
    )
    .await
    {
        tracing::error!(%error, task_id = turn.task_id, "chat:message broadcast failed");
        return Err(FastApiError::internal());
    }
    Ok(())
}

/// The `chat:retry` trigger: the Source awaits `trigger_ai_response_unified` on
/// the already reset subtask, so the same request build and dispatch run
/// without the send path's user-message broadcast.
pub(crate) async fn trigger_existing(
    state: &Arc<DispatchResources>,
    turn: &ChatTurn,
    user_id: i64,
    attempt_id: &str,
) -> Result<(), FastApiError> {
    trigger_ai(state, turn, user_id, None, Some(attempt_id)).await
}

async fn refresh_trigger_context(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    turn: &ChatTurn,
    user_id: i64,
    device_rest: bool,
) -> Result<TriggerContext, FastApiError> {
    // `chat_namespace.py:1237-1240`: `_trigger_ai` refreshes the Task and the
    // Team before the assistant/user reloads; both are custom-mapped
    // resources, so the refresh emits the flat projection
    // (`e06fe28f` qs115/qs116).
    super::chat_send::refresh_task_from_writer(mysql, task_store, turn.task_id, user_id)
        .await
        .map_err(dependency)?;
    let mut handle = mysql;
    // `db.refresh(team)` reads the row once (`make_transient` afterwards only
    // detaches it), so the flat projection's row is decoded and reused instead
    // of re-selecting the same Team.
    let team: Option<wegent_execution_preparation::kind_reload::KindEntityRow> = fetch_optional_as(
        &mut handle,
        RouteKey::None,
        &crate::task_store_statements::kind_by_id_flat_statement(),
        vec![StatementArg::Int(turn.team_id)],
    )
    .await
    .map_err(dependency)?;
    let Some(team) = team else {
        tracing::error!(
            team_id = turn.team_id,
            "chat:send trigger team row is missing"
        );
        return Err(FastApiError::internal());
    };
    let team: resolution::KindRow = team.into();
    if device_rest {
        super::chat_send::refresh_subtask_from_writer(
            mysql,
            task_store,
            turn.task_id,
            turn.assistant_subtask_id,
        )
        .await
        .map_err(dependency)?
        .ok_or_else(FastApiError::internal)?;
    }
    // `_trigger_ai`'s `db.refresh(user)` (`chat_namespace.py:1237-1240`); the
    // Task and assistant subtask refreshes already ran in the handler. The
    // recording renders this refresh with the bare entity projection
    // (`SELECT users.id, users.user_name, ...`, no LIMIT), distinct from the
    // labeled `Session.get` read the memory-preference step issues.
    let Some(user) = crate::user_reader::user_entity_by_id(mysql, user_id)
        .await
        .map_err(dependency)?
    else {
        tracing::error!(user_id, "chat:send trigger user row is missing");
        return Err(FastApiError::internal());
    };
    Ok(TriggerContext {
        team,
        user,
        echo_user_message: false,
    })
}

async fn trigger_ai(
    state: &Arc<DispatchResources>,
    turn: &ChatTurn,
    user_id: i64,
    context: Option<TriggerContext>,
    retry_attempt: Option<&str>,
) -> Result<(), FastApiError> {
    let request_id = request_id();
    let retry_error = |step: &'static str, error: &FastApiError| {
        if let Some(attempt_id) = retry_attempt {
            tracing::warn!(
                task_id = turn.task_id,
                subtask_id = turn.assistant_subtask_id,
                execution_attempt_id = attempt_id,
                request_id = %request_id,
                step,
                status = error.status().as_u16(),
                "chat:retry step failed"
            );
        }
    };
    let device_rest = context.is_some();
    let TriggerContext {
        team,
        user,
        echo_user_message,
    } = match context {
        Some(context) => context,
        None => refresh_trigger_context(
            &state.requests.mysql,
            &state.requests.task_store,
            turn,
            user_id,
            false,
        )
        .await
        .inspect_err(|error| retry_error("refresh_trigger_context", error))?,
    };
    // Device REST already resolved the team's first available member.
    // Leave the fresh subtask Bot lookup to the builder after its attachment reads.
    let fallback = turn.device_bot.as_deref().filter(|bot| {
        device_rest && bot.is_active == 1 && turn.bot_ids.first().copied() == Some(bot.id)
    });
    let resolved;
    let bot = if let Some(bot) = fallback {
        bot
    } else {
        resolved = subtask_bot::bot_by_id(&state.requests.mysql, turn.bot_ids.first().copied())
            .await
            .map_err(dependency)
            .and_then(|bot| {
                bot.ok_or_else(|| {
                    tracing::error!(
                        task_id = turn.task_id,
                        "chat:send trigger bot row is missing"
                    );
                    FastApiError::internal()
                })
            })
            .inspect_err(|error| retry_error("resolve_trigger_bot", error))?;
        &resolved
    };
    let (bot_role, team_member_prompt) =
        team_member_context(&team.json.0, &turn.task_json, &bot.name, &bot.namespace);
    let persisted_options = turn
        .task_json
        .pointer("/metadata/labels/modelOptions")
        .and_then(Value::as_str)
        .and_then(|encoded| serde_json::from_str::<Value>(encoded).ok());
    let model_options = turn
        .options
        .model_options
        .as_ref()
        .or(persisted_options.as_ref());
    let mut request = build_chat_for_caller(
        &state.requests,
        &BuildExecutionRequestInput {
            user_id,
            task_owner_user_id: turn.task_owner_user_id,
            user_name: &user.user_name,
            user_git_info: &user.git_info,
            user_preferences: Some(&user.preferences),
            task_id: turn.task_id,
            assistant_subtask_id: turn.assistant_subtask_id,
            user_subtask_id: turn.user_subtask_id,
            team: &team,
            bot,
            bot_role: &bot_role,
            team_member_prompt: team_member_prompt.as_deref(),
            bot_ids: &turn.bot_ids,
            message: &turn.message,
            reasoning: None,
            enable_tools: !device_rest || turn.options.enable_deep_thinking,
            enable_web_search: turn.options.enable_web_search,
            enable_deep_thinking: turn.options.enable_deep_thinking,
            task_json: &turn.task_json,
            request_id: &request_id,
            message_id: turn.assistant_message_id,
            is_group_chat: turn.is_group_chat,
            task_project_id: turn.project_id,
            executor_name: &turn.executor_name,
            executor_namespace: &turn.executor_namespace,
            executor_deleted: false,
            new_session: turn.new_session,
            allow_new_session_fallback: turn.allow_new_session_fallback,
            knowledge_base_refs: &[],
            knowledge_base_names: &[],
            // `request_preparation.py:751-755`: the frontend client origin
            // injects the web runtime guidance.
            web_runtime_guidance: turn.client_origin == CLIENT_ORIGIN_FRONTEND,
            subtask_bot_resolved: fallback.is_none(),
            attachment_ids: &[],
        },
        turn.is_subscription,
        &turn.additional_skills,
        turn.options.generation.as_ref(),
        model_options,
        turn.created_git_repository.as_ref(),
        device_rest.then_some(&user),
    )
    .await
    .inspect_err(|error| retry_error("build_execution_request", error))?;
    if let Some(attempt_id) = retry_attempt {
        tracing::info!(
            task_id = turn.task_id,
            subtask_id = turn.assistant_subtask_id,
            execution_attempt_id = attempt_id,
            request_id = %request_id,
            selected_bot_id = request.bot[0]["id"].as_i64(),
            selected_model = request.model_config["model_name"].as_str(),
            "chat:retry execution request built"
        );
    }
    if echo_user_message {
        // The compiled prompt may contain private model context.
        request.device_chat_user_message = Some(turn.message.clone());
    }
    // Initial device REST turns use the subtask ID implicitly. Retries have
    // an explicit attempt ID so late frames cannot settle a newer execution.
    let attempt = retry_attempt.map_or_else(
        || device_attempt_id(&turn.task_json, turn.assistant_subtask_id),
        str::to_owned,
    );
    if !device_rest || attempt != turn.assistant_subtask_id.to_string() {
        request.device_execution_attempt_id = Some(attempt);
    }
    request.enable_clarification = turn.options.enable_clarification;
    if let Some(options) = model_options.and_then(Value::as_object) {
        use crate::responses::create::wework::reasoning_from_model_options;

        if let Some(selected) = reasoning_from_model_options(options) {
            let mut reasoning = request.model_config["reasoning"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            reasoning.extend(selected);
            request.model_config["reasoning"] = Value::Object(reasoning);
        }
        let speed = options.get("speed").or_else(|| options.get("service_tier"));
        let speed = speed.and_then(|value| {
            value.as_str().or_else(|| {
                ["value", "speed", "service_tier"]
                    .into_iter()
                    .find_map(|key| value[key].as_str())
            })
        });
        let service_tier = match speed.map(|value| value.trim().to_lowercase()).as_deref() {
            Some("fast" | "priority" | "快速" | "运行快速") => Some("priority"),
            Some("standard" | "default" | "普通" | "标准" | "运行标准") => Some("default"),
            _ => None,
        };
        if let Some(service_tier) = service_tier {
            request.model_config["service_tier"] = json!(service_tier);
        }
    }
    request
        .interactive_form_answer
        .clone_from(&turn.interactive_form_answer);
    if turn.has_conversation_references {
        super::chat_references::prepend_prompt(
            &state.hooks.mutations.views,
            user_id,
            turn.user_subtask_id,
            &mut request.prompt,
        )
        .await
        .map_err(dependency)
        .inspect_err(|error| retry_error("load_conversation_references", error))?;
    }
    let created_task = created_task(&request, turn.is_group_chat, turn.project_id);
    seam::dispatch_chat_turn(
        state,
        request,
        &request_id,
        created_task,
        turn.device_id.as_deref(),
        turn.task_owner_user_id,
    )
    .await
    .inspect_err(|error| retry_error("dispatch_execution", error))
}

/// `WebSocketResultEmitter`'s constructor identity for the START branch's
/// `task:created` frame: it emits only when every value is set.
pub(crate) fn created_task(
    request: &crate::responses::create::dispatch::ExecutionRequest,
    is_group_chat: bool,
    project_id: i64,
) -> Option<CreatedTask> {
    let title = request
        .task_title
        .as_ref()
        .filter(|title| !title.is_empty())?;
    if request.user_id == 0 || request.team_id == 0 || request.team_name.is_empty() {
        return None;
    }
    Some(CreatedTask {
        user_id: request.user_id,
        team_id: request.team_id,
        team_name: request.team_name.clone(),
        title: title.clone(),
        is_group_chat,
        project_id,
    })
}

pub(super) use wegent_execution_completion::delivery::device_attempt_id;

/// `get_request_id()`'s 8-character request context (`uuid4().hex[:8]`).
fn request_id() -> String {
    let mut bytes = [0u8; 4];
    let _ = getrandom::getrandom(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `datetime.isoformat()`: microseconds only when the value has them.
pub(crate) fn iso_datetime(value: chrono::NaiveDateTime) -> String {
    use chrono::Timelike as _;
    if value.nanosecond() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

/// Decode `created_at` from `refresh_subtask`'s subtask projection by the
/// subtask mapper position. The completion helper's `task_column` maps the
/// *task* mapper order, where position 7 is `created_at` but in the subtask
/// projection it is `executor_deleted_at`; using it here broke the broadcast's
/// timestamp and silently fell back to the process clock.
pub(crate) fn subtask_created_at(row: &brz_mysql::MysqlRow) -> Option<chrono::NaiveDateTime> {
    let index = crate::task_store::subtask_column_index("created_at")?;
    row.get_at::<Option<chrono::NaiveDateTime>>(index)
        .ok()
        .flatten()
}

fn dependency(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(
        reason = wegent_execution_preparation::mysql_failure_kind(&error),
        mysql_code = error.database_code(),
        "chat trigger dependency failure"
    );
    FastApiError::internal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_id_is_eight_lowercase_hex_characters() {
        let id = request_id();
        assert_eq!(id.len(), 8);
        assert!(
            id.chars()
                .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase())
        );
    }

    #[test]
    fn a_second_precision_datetime_renders_without_a_fraction() {
        let value = chrono::NaiveDate::from_ymd_opt(2026, 11, 5)
            .unwrap()
            .and_hms_opt(17, 1, 57)
            .unwrap();
        assert_eq!(iso_datetime(value), "2026-11-05T17:01:57");
        use chrono::Timelike as _;
        let value = value.with_nanosecond(644_305_000).unwrap();
        assert_eq!(iso_datetime(value), "2026-11-05T17:01:57.644305");
    }

    #[test]
    fn created_at_decodes_by_the_subtask_mapper_position() {
        // `refresh_subtask` selects `SUBTASK_COLUMNS`, where `created_at` is
        // position 17. The completion helper's task mapper shares the name at
        // position 7, which is `executor_deleted_at` here — decoding there
        // failed and the broadcast fell back to the process clock.
        assert_eq!(
            crate::task_store::subtask_column_index("created_at"),
            Some(17)
        );
        assert_eq!(
            crate::task_store::subtask_column_index("executor_deleted_at"),
            Some(9)
        );
        assert_eq!(crate::task_store::task_column_index("created_at"), Some(7));
    }

    /// `db.refresh(team)` is the single Team read of the trigger
    /// (`chat_namespace.py:1237-1240`): the row it returns becomes the
    /// transient instance handed to the request builder, so the statement must
    /// stay the unaliased primary-key projection with no kind/active predicate
    /// and no `LIMIT`.
    #[test]
    fn the_team_refresh_is_the_single_recorded_projection() {
        let sql = crate::task_store_statements::kind_by_id_flat_statement();
        let normalized = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            normalized,
            "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
             kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \
             FROM kinds WHERE kinds.id = ?"
        );
    }

    /// `chat:send` reads the same user Subtask row twice: `#180` as
    /// `link_contexts_to_subtask`'s argument before its commit
    /// (`chat_namespace.py:1174`) and `#185` in the broadcast stage
    /// (`:1344`), between the Task read (`#184`) and the contexts read
    /// (`#186`). Both reads share the labeled projection, so they are consumed
    /// by order and must both stay.
    #[test]
    fn the_broadcast_reloads_the_subtask_at_both_recorded_stages() {
        let source = include_str!("chat_trigger.rs");
        let link_subtask = source.find("// `#180`").expect("link argument read");
        let task = source.find("// `#184`").expect("broadcast task read");
        let broadcast_subtask = source.find("// `#185`").expect("broadcast subtask read");
        let contexts = source
            .find("contexts::contexts_by_subtask(")
            .expect("contexts read");
        assert!(
            link_subtask < task && task < broadcast_subtask && broadcast_subtask < contexts,
            "the recorded read order is subtask, task, subtask, contexts"
        );
    }

    #[test]
    fn task_created_requires_the_source_gate() {
        let mut request = crate::responses::create::dispatch::ExecutionRequest {
            user_id: 6501,
            team_id: 110_467,
            team_name: "wegent-chat".into(),
            task_title: Some("title".into()),
            ..Default::default()
        };
        assert!(created_task(&request, false, 0).is_some());
        request.task_title = Some(String::new());
        assert!(created_task(&request, false, 0).is_none());
        request.task_title = Some("title".into());
        request.team_name = String::new();
        assert!(created_task(&request, false, 0).is_none());
    }
}

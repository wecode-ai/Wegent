// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Device chat REST transport. Only the persisted turn and AI dispatch are shared with Socket.IO.
use super::*;
use crate::task_store::TaskStore;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_task_views::ExecutorUser;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceChatResponse {
    task_id: i64,
    user_subtask_id: i64,
    assistant_subtask_id: Option<i64>,
    message_id: i64,
    ai_triggered: bool,
    device_id: Option<String>,
    chat_url: String,
}

#[brz_http_server::post("/api/device-chat/tasks")]
async fn create_device_chat_task(
    #[inject(dispatch)] dispatch: &Arc<DispatchResources>,
    #[auth] user: ExecutorUser,
    body: Value,
) -> Result<DeviceChatResponse, FastApiError> {
    let (mut payload, echo_task) = parse(&body)?;
    if payload.task_id.is_none() && payload.client_origin == CLIENT_ORIGIN_WEWORK {
        apply_model_defaults(&mut payload, &user.preferences);
    }
    let user_id = i64::from(user.id);
    let turn = handle::persist_turn(
        &dispatch.requests,
        &dispatch.hooks.mutations.views,
        &dispatch.hooks.responses_dispatch,
        user_id,
        &user.user_name,
        payload,
        true,
        echo_task,
    )
    .await
    .map_err(http_error)?;
    let ai_triggered = turn.assistant_subtask_id != 0;
    if ai_triggered {
        chat_trigger::schedule_device(dispatch, &turn, user_id, echo_task == Some(turn.task_id))
            .await?;
    }
    Ok(DeviceChatResponse {
        task_id: turn.task_id,
        user_subtask_id: turn.user_subtask_id,
        assistant_subtask_id: ai_triggered.then_some(turn.assistant_subtask_id),
        message_id: turn.user_message_id,
        ai_triggered,
        device_id: turn.device_id,
        chat_url: format!("/devices/chat?taskId={}", turn.task_id),
    })
}

fn http_error(ack: Value) -> FastApiError {
    let message = ack["error"].as_str().unwrap_or("Internal server error");
    if message == "Internal server error" {
        return FastApiError::internal();
    }
    if let Some(detail) = message.strip_prefix("409: ") {
        return FastApiError::detail(StatusCode::CONFLICT, detail);
    }
    if message.ends_with(" not found") {
        return FastApiError::not_found(message);
    }
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}

// Whitelist the REST fields so socket-only actions, workspace settings and
// group-chat flags cannot be injected through this endpoint.
fn parse(body: &Value) -> Result<(ChatSendPayload, Option<i64>), FastApiError> {
    let invalid = |field: &str, msg: &str| {
        FastApiError::request_validation(
            json!([{"loc":["body",field],"msg":msg,"type":"value_error"}]),
        )
    };
    let mut data = Map::new();
    for (alias, name) in [
        ("teamId", "team_id"),
        ("taskId", "task_id"),
        ("message", "message"),
        ("deviceId", "device_id"),
        ("title", "title"),
        ("modelId", "model_id"),
        ("modelType", "model_type"),
        ("modelOptions", "model_options"),
        ("projectId", "project_id"),
        ("taskType", "task_type"),
        ("attachmentIds", "attachment_ids"),
        ("contexts", "contexts"),
        ("additionalSkills", "additional_skills"),
        ("enableDeepThinking", "enable_deep_thinking"),
        ("enableWebSearch", "enable_web_search"),
        ("searchEngine", "search_engine"),
        ("enableClarification", "enable_clarification"),
        ("clientOrigin", "client_origin"),
        ("generateParams", "generate_params"),
    ] {
        let Some(value) = body.get(alias).or_else(|| body.get(name)) else {
            continue;
        };
        let mut value = value.clone();
        if matches!(name, "task_id" | "team_id" | "project_id")
            && let Some(id) = value.as_str().and_then(|s| s.trim().parse::<i64>().ok())
        {
            value = json!(id);
        }
        let key = match name {
            "model_id" => "force_override_bot_model",
            "model_type" => "force_override_bot_model_type",
            _ => name,
        };
        data.insert(key.to_owned(), value);
    }
    if !data.contains_key("team_id") {
        return Err(invalid("teamId", "Field required"));
    }
    if !data.contains_key("message") {
        return Err(invalid("message", "Field required"));
    }
    if data["message"] == "" {
        return Err(invalid(
            "message",
            "String should have at least 1 character",
        ));
    }
    if data.entry("task_type").or_insert(json!("task")) != "task" {
        return Err(invalid("taskType", "Input should be 'task'"));
    }
    for field in ["contexts", "additional_skills"] {
        if data
            .get(field)
            .is_some_and(|v| !v.is_null() && !v.is_array())
        {
            return Err(invalid(field, "Input should be a valid list"));
        }
    }
    for field in ["model_options", "generate_params"] {
        if data
            .get(field)
            .is_some_and(|v| !v.is_null() && !v.is_object())
        {
            return Err(invalid(field, "Input should be a valid dictionary"));
        }
    }
    let mut payload =
        ChatSendPayload::parse(&Value::Object(data)).map_err(|msg| invalid("payload", &msg))?;
    payload.task_id = payload.task_id.filter(|id| *id != 0);
    // Only REST continuations without a local draft need a user bubble.
    // Never take the display text from a second, caller-supplied field.
    let echo_task = match body
        .get("echoUserMessage")
        .or_else(|| body.get("echo_user_message"))
    {
        Some(Value::Bool(true)) => payload.task_id,
        None | Some(Value::Bool(false)) => None,
        _ => {
            return Err(invalid(
                "echoUserMessage",
                "Input should be a valid boolean",
            ));
        }
    };
    Ok((payload, echo_task))
}

fn apply_model_defaults(payload: &mut ChatSendPayload, preferences: &str) {
    if payload
        .force_override_bot_model
        .as_deref()
        .is_some_and(|s| !s.is_empty())
    {
        return;
    }
    let Ok(prefs) = serde_json::from_str::<Value>(preferences) else {
        return;
    };
    let model = &prefs["wework_new_chat_model_selection"];
    let field = |key: &str| {
        model[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let Some(name) = field("modelName") else {
        return;
    };
    payload.force_override_bot_model = Some(name);
    payload.force_override_bot_model_type = field("modelType");
    payload.model_options = model["options"]
        .as_object()
        .cloned()
        .and_then(|mut options| {
            options.retain(|_, v| !v.is_null());
            (!options.is_empty()).then_some(Value::Object(options))
        });
}

pub(super) async fn scope(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    sql: &mut dyn RequestSql,
    user_id: i64,
    payload: &mut ChatSendPayload,
) -> anyhow::Result<Result<ResolvedScope, Value>> {
    let statement = format!(
        "SELECT {} \nFROM kinds \nWHERE kinds.id = ? AND kinds.kind = 'Team' AND kinds.is_active = true \n LIMIT 1",
        resolution::KIND_COLUMNS
    );
    let Some(team) = fetch_optional_as::<KindRow>(
        sql,
        RouteKey::None,
        &statement,
        vec![StatementArg::Int(payload.team_id)],
    )
    .await?
    else {
        return Ok(Err(error_ack("Team not found")));
    };
    let mut scope = ResolvedScope {
        team,
        task_json: json!({}),
        task_owner_user_id: user_id,
        task_route: RouteKey::None,
        is_subscription: false,
    };
    if let Some(id) = payload.task_id {
        let tables = task_store.table_templates();
        let mut task = sql
            .fetch_optional_row(
                RouteKey::Task(id as u64),
                &crate::task_store_statements::active_task_owned_labeled_statement(tables.tasks),
                vec![StatementArg::Int(id), StatementArg::Int(user_id)],
            )
            .await?;
        if task.is_none()
            && crate::socketio::chat_task_join::can_access_task(mysql, task_store, user_id, id)
                .await?
        {
            task = sql
                .fetch_optional_row(
                    RouteKey::Task(id as u64),
                    &active_task_projection_statement(tables.tasks),
                    vec![StatementArg::Int(id)],
                )
                .await?;
        }
        let Some(task) = task else {
            return Ok(Err(error_ack(&format!("Task {id} not found"))));
        };
        scope.task_owner_user_id = task_column::<i64>(&task, "user_id")
            .ok_or_else(|| anyhow::anyhow!("missing task owner"))?;
        scope.task_json = task_column::<Json<Value>>(&task, "json").map_or(Value::Null, |j| j.0);
        if let Some(origin) =
            task_column::<String>(&task, "client_origin").filter(|s| !s.is_empty())
        {
            payload.client_origin = origin
        }
    }
    Ok(Ok(scope))
}

pub(super) async fn selected_device(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    user_id: i64,
) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Selection {
        device_type: String,
        device_id: Option<String>,
    }
    if let Some(selection) = crate::devices::cache_manager_get::<Selection>(
        redis,
        &format!("channel:user_device:{user_id}"),
    )
    .await
    {
        match selection.device_type.as_str() {
            "local" => return selection.device_id,
            "cloud" => return None,
            _ => {}
        }
    }
    let mut handle = mysql;
    let user = crate::user_reader::get_by_id_direct_on(&mut handle, user_id)
        .await
        .ok()??;
    let preferences = serde_json::from_str::<Value>(&user.preferences).ok()?;
    crate::socketio::chat_device_resolution::clean_string(
        preferences["default_execution_target"].as_str(),
    )
    .filter(|s| s != "cloud")
}

pub(super) async fn save_memory(
    mysql: &MysqlService,
    responses_dispatch: &Arc<crate::responses::dispatch::ResponsesDispatch>,
    turn: &ChatTurn,
    user_id: i64,
    user_name: &str,
    history: &[brz_mysql::MysqlRow],
) -> brz_mysql::MysqlResult<()> {
    use crate::responses::{create::memory_context, dispatch::DispatchJob};
    let messages = memory_context::build_loaded_context_messages(
        mysql,
        history,
        &turn.message,
        user_id,
        user_name,
        turn.is_group_chat,
    )
    .await?;
    let Some(team) = resolution::kind_by_id(mysql, turn.team_id).await? else {
        return Ok(());
    };
    responses_dispatch.submit(DispatchJob::MemorySave(memory_context::SaveRequest {
        messages,
        user_id: user_id.to_string(),
        team_id: team.id.to_string(),
        task_id: turn.task_id.to_string(),
        subtask_id: turn.user_subtask_id.to_string(),
        workspace_id: memory_context::workspace_id(&turn.task_json),
        project_id: memory_context::metadata_project_id(Some(turn.project_id)),
        is_group_chat: turn.is_group_chat,
    }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_rest_aliases_and_isolation() {
        let (parsed, echo) = parse(&json!({"teamId":"3","device_id":"local","message":"hello","modelId":"m","action":"pipeline:confirm","is_group_chat":true,"echoUserMessage":true})).unwrap();
        assert_eq!(echo, None);
        assert_eq!(parsed.effective_task_type(), "task");
        assert_eq!(parsed.force_override_bot_model.as_deref(), Some("m"));
        assert_eq!(parsed.device_id.as_deref(), Some("local"));
        assert!(parsed.action.is_none() && !parsed.is_group_chat && parsed.enable_deep_thinking);
    }
    #[test]
    fn device_rest_only_echoes_opted_in_continuations() {
        let mut body = json!({"teamId":3,"taskId":"42","message":"summary","device_chat_user_message":"ignored"});
        assert_eq!(parse(&body).unwrap().1, None);
        body["echoUserMessage"] = json!(true);
        let (payload, echo) = parse(&body).unwrap();
        assert_eq!(echo, Some(42));
        assert_eq!(payload.message, "summary");
        assert_eq!(
            payload.user_result(None, echo),
            Some(json!({"source":{"source":"wework_control"}}))
        );
        assert!(payload.user_result(None, None).is_none());
        assert!(payload.user_result(None, Some(43)).is_none());
        let group = json!({"spec":{"is_group_chat":true}});
        assert!(
            payload
                .trigger_reply(&json!({}), "agent", echo, false)
                .unwrap()
        );
        assert!(!payload.trigger_reply(&group, "agent", None, false).unwrap());
        assert!(payload.trigger_reply(&group, "agent", None, true).unwrap());
        let ack = payload
            .trigger_reply(&group, "agent", echo, false)
            .unwrap_err();
        assert_eq!(ack["error"], "Group handoff requires an @team mention");
        assert_eq!(http_error(ack).status(), StatusCode::BAD_REQUEST);
        body["message"] = json!("@agent summary");
        let (mentioned, echo) = parse(&body).unwrap();
        assert!(
            mentioned
                .trigger_reply(&group, "agent", echo, false)
                .unwrap()
        );
        body["echoUserMessage"] = json!("true");
        assert_eq!(
            parse(&body).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    #[test]
    fn device_rest_rejects_invalid_messages_and_surface() {
        for body in [
            json!({"teamId":1,"message":""}),
            json!({"team_id":1,"message":"hello","taskType":"chat"}),
        ] {
            assert_eq!(
                parse(&body).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            )
        }
    }
}

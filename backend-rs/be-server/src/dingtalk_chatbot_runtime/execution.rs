// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::permissions::EntityResolvers;
use crate::responses::dispatch::DispatchResources;
use crate::task_store::TaskStore;
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use brz_mysql::{FromMysqlCol, Json, MysqlRow, MysqlService};
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_execution_preparation::resolution::KindRow;
use wegent_task_store::projection::task_column;
use wegent_task_store::task_store_statements::subtask_column_index;

use crate::RuntimeResources;
use crate::responses::create::{
    dispatch::ExecutionRequest,
    executor_client,
    request::BuildExecutionRequestInput,
    resolution,
    routing::{self, CommunicationMode, RouteInputs},
    seam, subtask_bot, team_member_context,
};

use super::store::Plan;

/// Match execution request compilation: the Team owns the Shell lookup,
/// even when the sender has a private Shell with the same name.
pub(super) async fn executor_bot(
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    mysql: &MysqlService,
    team_owner_id: i64,
    bot_id: Option<i64>,
) -> Result<Option<KindRow>> {
    let bot = subtask_bot::bot_by_id(mysql, bot_id)
        .await?
        .context("DingTalk executor bot unavailable")?;
    let reference = &bot.json.0["spec"]["shellRef"];
    let shell = crate::responses::create::shell::resolve_shell(
        mysql,
        &resolvers.for_execution(),
        redis,
        team_owner_id,
        reference["name"].as_str().unwrap_or_default(),
        reference["namespace"].as_str().unwrap_or("default"),
    )
    .await?;
    let kind = shell
        .as_ref()
        .and_then(|row| wegent_execution_request::shell::shell_type(&row.json.0));
    Ok(matches!(
        kind,
        Some("Chat" | "ClaudeCode" | "Codex" | "Agno" | "Dify")
    )
    .then_some(bot))
}

pub(super) struct Prepared {
    request: ExecutionRequest,
    task_owner_user_id: i64,
    web_message: Option<Value>,
    device_id: Option<String>,
}

/// Reject permanent model configuration failures while keeping read failures retryable.
pub(super) async fn build(
    state: &RuntimeResources,
    mysql: &MysqlService,
    plan: &Plan,
) -> Result<Option<Prepared>> {
    let user_id = plan.user_id;
    let task_owner_user_id = plan.owner_user_id.unwrap_or(user_id);
    let user = crate::user_reader::user_entity_by_id(mysql, user_id)
        .await?
        .filter(|user| user.is_active)
        .context("DingTalk executor user unavailable")?;
    let team = resolution::team_by_id(mysql, plan.team_id)
        .await?
        .context("DingTalk executor team unavailable")?;
    let bot = executor_bot(
        state.requests.redis.as_ref(),
        &state.requests.entity_resolvers,
        mysql,
        team.user_id,
        plan.bot_ids.first().copied(),
    )
    .await?
    .context("DingTalk executor shell unavailable or unsupported")?;
    let mut turn = load_turn(&state.requests.task_store, mysql, plan, task_owner_user_id).await?;
    apply_device(&mut turn.task_json, plan.device_id.as_deref());
    let (bot_role, team_member_prompt) =
        team_member_context(&team.json.0, &turn.task_json, &bot.name, &bot.namespace);
    let input = BuildExecutionRequestInput {
        user_id,
        task_owner_user_id,
        user_name: &user.user_name,
        user_git_info: &user.git_info,
        user_preferences: Some(&user.preferences),
        task_id: plan.task_id,
        assistant_subtask_id: plan.assistant_id,
        user_subtask_id: plan.user_subtask_id,
        team: &team,
        bot: &bot,
        bot_role: &bot_role,
        team_member_prompt: team_member_prompt.as_deref(),
        bot_ids: &plan.bot_ids,
        message: &turn.prompt,
        reasoning: None,
        enable_tools: true,
        enable_web_search: false,
        enable_deep_thinking: false,
        task_json: &turn.task_json,
        request_id: &plan.request_id,
        message_id: turn.message_id,
        is_group_chat: turn.task_json["spec"]["is_group_chat"] == true,
        task_project_id: turn.project_id,
        executor_name: &turn.executor_name,
        executor_namespace: &turn.executor_namespace,
        executor_deleted: false,
        new_session: plan.new_session,
        allow_new_session_fallback: false,
        knowledge_base_refs: &[],
        knowledge_base_names: &[],
        web_runtime_guidance: false,
        subtask_bot_resolved: true,
        attachment_ids: &plan.attachment_ids,
    };
    let mut request = match crate::responses::create::request::build_chat_execution_request(
        &state.requests,
        &input,
        false,
        &[],
        None,
        None,
        None,
    )
    .await
    {
        Ok(request) => request,
        Err(error)
            if matches!(
                error.detail_reason(),
                Some(resolution::MODEL_NOT_FOUND | resolution::INVALID_MODEL_BINDING)
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(anyhow!("DingTalk executor request failed: {error:?}")),
    };
    let web_message = turn.created_at.map(|created_at| {
        json!({
            "subtask_id": plan.user_subtask_id,
            "task_id": plan.task_id,
            "message_id": turn.user_message_id,
            "role": "user",
            "content": if plan.image_turn && turn.prompt == "[图片]" {""} else {&turn.prompt},
            "sender": {"user_id": user_id, "user_name": user.user_name},
            "created_at": created_at,
            "attachment": null,
            "attachments": [],
            "source": turn.source,
        })
    });
    if plan.device_id.is_some() && !plan.attachment_ids.is_empty() {
        if plan.image_turn {
            request.prompt =
                device_images(&state.attachment_http, mysql, plan, &turn.prompt).await?;
            request.attachments.clear();
        } else {
            request.prompt = Value::String(turn.prompt);
            for attachment in &mut request.attachments {
                if let Some(fields) = attachment.as_object_mut() {
                    fields.retain(|name, _| matches!(name.as_str(), "id" | "original_filename"));
                }
            }
        }
    }
    Ok(Some(Prepared {
        request,
        task_owner_user_id,
        web_message,
        device_id: plan.device_id.clone(),
    }))
}

/// Device turns carry the original images inline. The durable plan stores only
/// the IDs so a recovery never needs a still-valid DingTalk download URL.
async fn device_images(
    attachment_http: &brz_http::Client,
    mysql: &MysqlService,
    plan: &Plan,
    prompt: &str,
) -> Result<Value> {
    let mut parts = Vec::new();
    if !prompt.is_empty() && prompt != "[图片]" {
        parts.push(json!({"type":"input_text","text":prompt}));
    }
    for &id in &plan.attachment_ids {
        let context = crate::get_context_optional_with_user(mysql, id, plan.user_id)
            .await?
            .context("DingTalk device image unavailable")?;
        let mime = context.mime_type();
        ensure!(
            context.subtask_id == plan.user_subtask_id
                && context.context_type == "attachment"
                && context.status == "ready"
                && mime.starts_with("image/"),
            "Unexpected DingTalk image context"
        );
        let data = crate::get_attachment_binary_data(
            mysql,
            attachment_http,
            crate::MinioConfig::from_env().as_ref(),
            &context,
        )
        .await
        .ok()
        .flatten()
        .context("DingTalk image storage read failed")?;
        let encoded = STANDARD.encode(data);
        parts.push(
            json!({"type":"input_image","image_url":format!("data:{mime};base64,{encoded}")}),
        );
    }
    Ok(Value::Array(parts))
}

fn apply_device(task: &mut Value, device_id: Option<&str>) {
    // A resumed conversation may still have a previous device in its CRD.
    // Dispatch only to the target resolved for this newly accepted turn.
    if let Some(spec) = task["spec"].as_object_mut() {
        if let Some(device) = device_id {
            spec.insert("device_id".into(), Value::String(device.to_owned()));
        } else {
            spec.remove("device_id");
        }
    }
}

struct Turn {
    task_json: Value,
    project_id: i64,
    prompt: String,
    created_at: Option<String>,
    user_message_id: i64,
    source: Option<Value>,
    message_id: i64,
    executor_name: String,
    executor_namespace: String,
}

async fn load_turn(
    task_store: &Arc<dyn TaskStore>,
    mysql: &MysqlService,
    plan: &Plan,
    owner_id: i64,
) -> Result<Turn> {
    let mut sql = mysql;
    let owner = owner_id.try_into()?;
    let task = task_store
        .get_active_task_owned_on(&mut sql, plan.task_id, owner)
        .await?
        .context("DingTalk executor task unavailable")?;
    let task_json = task_column::<Json<Value>>(&task, "json")
        .context("Missing DingTalk executor task document")?
        .0;
    ensure!(
        task_json["status"]["status"] == "PENDING",
        "DingTalk executor task is no longer pending"
    );
    let assistant = task_store
        .refresh_subtask_on(&mut sql, plan.task_id, plan.assistant_id)
        .await?
        .context("Missing DingTalk assistant subtask")?;
    let user = task_store
        .refresh_subtask_on(&mut sql, plan.task_id, plan.user_subtask_id)
        .await?
        .context("Missing DingTalk user subtask")?;
    ensure!(
        column::<i64>(&assistant, "task_id")? == plan.task_id
            && column::<String>(&assistant, "role")? == "ASSISTANT"
            && column::<String>(&assistant, "status")? == "PENDING"
            && column::<i64>(&assistant, "team_id")? == plan.team_id
            && column::<i64>(&user, "task_id")? == plan.task_id
            && column::<i64>(&user, "user_id")? == owner_id
            && column::<Option<i64>>(&user, "sender_user_id")?.unwrap_or(owner_id) == plan.user_id
            && column::<String>(&user, "role")? == "USER"
            && column::<i64>(&assistant, "parent_id")? == column::<i64>(&user, "message_id")?,
        "DingTalk task and subtask addresses changed before dispatch"
    );
    Ok(Turn {
        task_json,
        project_id: task_column::<i64>(&task, "project_id").unwrap_or_default(),
        prompt: column(&user, "prompt")?,
        user_message_id: column(&user, "message_id")?,
        created_at: crate::socketio::chat_trigger::subtask_created_at(&user)
            .map(crate::socketio::chat_trigger::iso_datetime),
        source: column::<Json<Value>>(&user, "result")
            .ok()
            .and_then(|result| result.0.get("source").filter(|v| v.is_object()).cloned()),
        message_id: column(&assistant, "message_id")?,
        executor_name: column::<Option<String>>(&assistant, "executor_name")?.unwrap_or_default(),
        executor_namespace: column::<Option<String>>(&assistant, "executor_namespace")?
            .unwrap_or_default(),
    })
}

pub(super) fn column<T: FromMysqlCol>(row: &MysqlRow, name: &str) -> Result<T> {
    let index = subtask_column_index(name).context("Missing expected subtask column")?;
    Ok(row.get_at(index)?)
}

async fn broadcast_user_message(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    request: &ExecutionRequest,
    mut payload: Value,
) -> Result<()> {
    let Some(redis) = optional_redis else {
        return Ok(());
    };
    let subtask = request.user_subtask_id.context("Missing user subtask")?;
    payload["contexts"] =
        wegent_execution_request::contexts::context_briefs(mysql, subtask).await?;
    crate::internal_callback::publish_emit_in_room(
        redis,
        "chat:message",
        &format!("task:{}", request.task_id),
        payload,
    )
    .await?;
    Ok(())
}

pub(super) async fn submit(
    state: &Arc<DispatchResources>,
    http: &brz_http::Client,
    executor_url: &str,
    prepared: Prepared,
) -> Result<()> {
    let Prepared {
        mut request,
        task_owner_user_id,
        web_message,
        device_id,
    } = prepared;
    if let Some(payload) = web_message
        && let Err(error) = broadcast_user_message(
            &state.requests.mysql,
            state.requests.redis.as_ref(),
            &request,
            payload,
        )
        .await
    {
        tracing::warn!(task_id=request.task_id, %error, "DingTalk Web message broadcast failed");
    }
    let shell = routing::shell_type(&request);
    let target = routing::route(&RouteInputs {
        shell_type: &shell,
        chat_shell_mode: &routing::chat_shell_mode(),
        chat_shell_url: &seam::chat_shell_url(),
        executor_manager_url: executor_url,
        device_id: device_id.as_deref(),
        model_is_video: request.model_config["modelType"] == "video",
        model_protocol: request.model_config["protocol"].as_str(),
    });
    if target.mode != CommunicationMode::HttpCallback {
        let request_id = request.request_id.clone();
        seam::dispatch_chat_turn(
            state,
            request,
            &request_id,
            None,
            device_id.as_deref(),
            task_owner_user_id,
        )
        .await
        .map_err(|error| anyhow!("DingTalk turn dispatch failed: {error:?}"))?;
        if let Some(device) = device_id.as_deref() {
            broadcast_slots(
                state.requests.redis.as_ref(),
                &state.requests.task_store,
                task_owner_user_id,
                device,
            )
            .await;
        }
        return Ok(());
    }
    // The durable delivery may only acknowledge an executor turn after the
    // manager accepts the HTTP request.
    let endpoint = executor_client::executor_responses_url(
        target
            .url
            .as_deref()
            .context("DingTalk executor endpoint unavailable")?,
    );
    let recovered = crate::responses::create::recover_executor_if_needed(
        &state.requests.mysql,
        &state.requests.task_store,
        &state.hooks.mutations.views.attachment_http,
        &state.hooks.mutations.executor_manager,
        &mut request,
        None,
        true,
    )
    .await
    .map_err(|error| anyhow!("DingTalk executor recovery failed: {error:?}"))?;
    if let Err(error) = seam::mark_subtask_running(&state.hooks, &request).await {
        if recovered {
            crate::responses::create::discard_recovered_executor(
                &state.requests.mysql,
                &state.requests.task_store,
                &state.hooks.mutations.executor_manager,
                &request,
            )
            .await;
        }
        return Err(anyhow!("DingTalk executor running state failed: {error:?}"));
    }
    let dispatch = crate::executor_binding::dispatch_request(&state.requests.auth, &request)
        .map_err(anyhow::Error::msg)?;
    crate::responses::dispatch::send_executor(http, &endpoint, &dispatch)
        .await
        .map_err(anyhow::Error::msg)
}

/// The actual device dispatch is complete before the UI capacity update.
/// An unavailable slot feed cannot cause a second task submission.
async fn broadcast_slots(
    optional_redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    user_id: i64,
    device_id: &str,
) {
    let redis = optional_redis;
    let payload = match wegent_device_lifecycle::device_heartbeat::slot_update_payload(
        redis,
        task_store.as_ref(),
        user_id,
        device_id,
    )
    .await
    {
        Ok(payload) => payload,
        Err(error) => {
            tracing::warn!(user_id, %error, "DingTalk device slot refresh failed");
            return;
        }
    };
    for room in [format!("user:{user_id}"), format!("wework:user:{user_id}")] {
        crate::socketio::runtime::deliver_local_emit(
            "/chat",
            "device:slot_update",
            &room,
            None,
            &payload,
        )
        .await;
        wegent_device_lifecycle::device_lifecycle::publish_room_event(
            redis,
            "device:slot_update",
            &payload,
            "/chat",
            &room,
        )
        .await;
    }
}

pub(super) async fn announce(
    mysql: &MysqlService,
    redis: &RedisService,
    plan: &Plan,
    card: &wegent_channel_streaming::dingtalk_card::DeliveredTemplateCard,
) {
    if !plan.task_mode {
        return;
    }
    let content = dispatch_notice(plan.task_id, plan.device_id.as_deref());
    let transport = crate::internal_callback::dingtalk_card::from_process(mysql);
    if !card
        .show_initial(redis, &transport, plan.task_id, &content)
        .await
    {
        tracing::warn!(
            task_id = plan.task_id,
            "DingTalk initial card progress unavailable"
        );
    }
}

/// The prefix shares the same compact progress field as other stream events.
/// Only the first eight characters of the runtime route are shown.
fn dispatch_notice(task: i64, device: Option<&str>) -> String {
    let text = if let Some(device) = device {
        let prefix: String = device
            .chars()
            .take(8)
            .filter(|c| !matches!(*c, '`' | '*' | '_' | '>' | '#') && !c.is_control())
            .collect();
        format!(
            "任务已发送到设备 {prefix} 任务 ID: {task} 状态: 正在执行 任务完成后将自动发送结果。"
        )
    } else {
        format!("⏳ 任务已提交到云端执行队列 任务 ID: {task} 状态: 等待执行 任务完成后将收到通知。")
    };
    if text.chars().count() <= 80 {
        return text;
    }
    format!("{}…", text.chars().take(79).collect::<String>().trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notice_only_exposes_the_device_prefix() {
        let notice = dispatch_notice(23, Some("abcdefgh-extra"));
        assert!(notice.contains("设备 abcdefgh 任务 ID: 23"));
        assert!(!notice.contains("extra"));
        assert!(dispatch_notice(23, None).contains("云端执行队列"));
    }

    #[test]
    fn dispatch_ignores_a_previous_device_after_switching_targets() {
        let mut task = json!({"spec":{"device_id":"device-old","title":"keep"}});
        apply_device(&mut task, Some("runtime-new"));
        assert_eq!(task["spec"]["device_id"], "runtime-new");
        apply_device(&mut task, None);
        assert_eq!(task["spec"], json!({"title":"keep"}));
    }
}

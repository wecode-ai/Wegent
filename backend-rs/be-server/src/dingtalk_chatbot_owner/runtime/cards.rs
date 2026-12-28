// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::internal_callback::dingtalk_card::{ChannelCredentials, from_process};
use wegent_channel_streaming::{
    channel::{
        self, Channel, ChannelDelivery, RuntimeChannelDelivery, runtime_local_task_callback_key,
    },
    dingtalk_card::{TemplateCardConfig, TemplateCardDelivery},
    messager_config::{active_dingtalk_channel_config, dingtalk_credentials},
};
use wegent_python_compat::json_compat::python_str;
use wegent_runtime_work::OwnedTranscript;

pub(super) async fn register(session: &Session<'_>, key: &str, address: Value) -> Result<()> {
    let mysql = &session.state.requests.mysql;
    let policy =
        active_dingtalk_channel_config(mysql, session.message.message().channel_id()).await?;
    let (client, _) = dingtalk_credentials(&policy).context("Missing DingTalk client")?;
    let prepared = match crate::dingtalk_chatbot_runtime::template_policy(&policy)? {
        Some(config) => TemplateCardDelivery::from_message(
            session.message,
            config,
            &TemplateCardConfig::new_track_id(),
        )?,
        None => TemplateCardDelivery::from_builtin_message(session.message)?,
    };
    if policy["use_ai_card"] == false {
        return prepared.register_text(session.redis, key, 0).await;
    }
    let card = from_process(mysql)
        .deliver_prepared_card(&prepared, Some(client))
        .await?;
    let Value::Object(address) = address else {
        anyhow::bail!("Invalid runtime callback target")
    };
    card.register_runtime(session.redis, key, address).await
}

async fn clear(session: &Session<'_>, key: &str) {
    // A newer turn may already be using the task-scoped callback address.
    let redis = session.redis;
    let full_key = format!("channel:task_callback:dingtalk:{key}");
    let script = "local raw=redis.call('get',KEYS[1]); if not raw then return 0 end
    local info=cjson.decode(raw); if type(info)=='string' then info=cjson.decode(info) end
    if info.card_instance_id==ARGV[1] then return redis.call('del',KEYS[1]) end return 0";
    if let Some(info) = channel::callback_info(redis, Channel::DingTalk, key).await
        && let Some(track) = info["card_instance_id"].as_str()
        && (info["delivered"] == true
            || info["incoming_message_data"]["msgId"].as_str()
                == session.message.message().message_id().as_deref())
    {
        let removed: Result<i64, _> = redis.eval(script, [full_key.as_str()], [track]).await;
        if let Err(error) = removed {
            tracing::warn!(%error,"DingTalk callback cleanup failed")
        }
    }
}

pub(super) async fn failure(session: &Session<'_>, key: &str, error: &str) -> String {
    let mysql = &session.state.requests.mysql;
    let delivery = RuntimeChannelDelivery {
        telegram: &ChannelCredentials(mysql),
        redis: session.redis,
        card: &from_process(mysql),
        source_message_id: session.message.message().message_id(),
    };
    let info = channel::callback_info(session.redis, Channel::DingTalk, key).await;
    let Some(info) = info.filter(|value| {
        value["channel_id"] == session.message.message().channel_id()
            && value["incoming_message_data"]["msgId"].as_str()
                == session.message.message().message_id().as_deref()
            && value["delivered"] != true
    }) else {
        return error.into();
    };
    let sent = delivery
        .send_task_result(
            Channel::DingTalk,
            key,
            0,
            Some(&info),
            "FAILED",
            None,
            Some(error),
        )
        .await;
    clear(session, key).await;
    if sent { String::new() } else { error.into() }
}

fn resolved_address(request: &Value, history: &OwnedTranscript) -> Result<Value> {
    ensure!(
        request["taskId"] == history.task_id,
        "Runtime task mismatch"
    );
    ensure!(!history.workspace_path.is_empty(), "Missing task workspace");
    let origin = history.origin.as_ref().unwrap_or(&Value::Null);
    let mut handle = request["runtimeHandle"].clone();
    if !handle.is_object() {
        handle = json!({})
    }
    handle["runtime"] = json!(history.runtime);
    handle["origin"] = origin.clone();
    if let Some(object) = handle.as_object_mut() {
        object.remove("personalRuntimeControl");
    }
    if history.personal_runtime_control {
        handle["personalRuntimeControl"] = json!(true)
    }
    handle["cloudProjectId"] = origin
        .get("cloudProjectId")
        .or_else(|| origin.get("cloud_project_id"))
        .cloned()
        .unwrap_or_default();
    Ok(
        json!({"deviceId":request["deviceId"],"taskId":history.task_id,"workspacePath":history.workspace_path,"runtimeHandle":handle}),
    )
}

async fn resolve_continuation<M: Sync>(
    session: &Session<'_, M>,
    request: &mut Value,
) -> Result<()> {
    let history = session
        .transcript(
            request,
            wegent_runtime_work::TranscriptPurpose::Continuation,
        )
        .await?;
    apply_continuation(session, request, &history).await
}

pub(super) async fn apply_continuation<M: Sync>(
    session: &Session<'_, M>,
    request: &mut Value,
    history: &OwnedTranscript,
) -> Result<()> {
    *request = resolved_address(request, history)?;
    let handle = &request["runtimeHandle"];
    let origin = &handle["origin"];
    if origin["projectStore"] != "local" && !handle["cloudProjectId"].is_null() {
        let project = python_str(&handle["cloudProjectId"]);
        let issue = origin
            .get("loopItemId")
            .or_else(|| origin.get("loop_item_id"))
            .filter(|v| !v.is_null())
            .map(python_str);
        wegent_runtime_work::require_project_execution(
            &session.state.requests.mysql,
            session.user,
            &project,
            issue.as_deref(),
        )
        .await
        .map_err(|_| anyhow::anyhow!("Issue execution not allowed"))?;
    }
    Ok(())
}

pub(super) async fn continue_group(
    state: &RuntimeResources,
    redis: &RedisService,
    message: &ResolvedChatbotMessage,
    media: &Media,
    record: &CardActionRecord,
) -> Result<String> {
    let Some(task) = &record.binding.runtime_task else {
        return Ok("原卡片任务地址无效。".into());
    };
    if media.prompt().trim().is_empty() {
        return Ok("请发送文本继续本地任务。".into());
    }
    let input = message.message();
    let user = message.user_id();
    let conversation = input
        .conversation_id()
        .context("Missing DingTalk group identity")?;
    let key = super::super::conversation::session_key(input.channel_id(), user, conversation);
    let session = Session {
        state,
        redis,
        message,
        user,
        key,
    };
    let device = task
        .get("deviceId")
        .or_else(|| task.get("device_id"))
        .and_then(Value::as_str);
    let id = task
        .get("localTaskId")
        .or_else(|| task.get("taskId"))
        .or_else(|| task.get("local_task_id"))
        .and_then(Value::as_str);
    let (Some(device), Some(id)) = (device, id) else {
        return Ok("原卡片任务地址无效。".into());
    };
    let Some(route) = resolve_runtime_route_identity(&state.requests.mysql, user, device).await?
    else {
        return Ok("原卡片任务地址无效。".into());
    };
    let callback = runtime_local_task_callback_key(&route.runtime_device_id, id, None);
    if let Some(info) = channel::callback_info(redis, Channel::DingTalk, &callback).await {
        if info["delivered"] != true {
            return Ok("上一条消息仍在处理或结果尚未送达，请稍后在 Wework 查看后再试。".into());
        }
        clear(&session, &callback).await;
    }
    let mut request = json!({"deviceId":route.runtime_device_id,"taskId":id,"runtimeHandle":task.get("runtimeHandle")});
    if let Err(error) = resolve_continuation(&session, &mut request).await {
        tracing::warn!(%error,"DingTalk continuation scope unavailable");
        return Ok("原任务已不可用或无权访问".into());
    }
    let model = task
        .get("modelSelection")
        .or_else(|| task.get("model_selection"))
        .unwrap_or(&Value::Null);
    let workspace = request["workspacePath"]
        .as_str()
        .context("Missing local workspace")?;
    crate::responses::create::wework::touch_workspace_mapping(
        &state.requests.mysql,
        user,
        &route.runtime_device_id,
        workspace,
    )
    .await
    .map_err(|_| anyhow::anyhow!("Workspace mapping not available"))?;
    let owner: crate::auth::UserRow = state
        .requests
        .mysql
        .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (user,))
        .await?;
    let handle = &request["runtimeHandle"];
    let origin = &handle["origin"];
    let group = origin["dispatch_kind"] == "collaboration_group"
        || python_str(&origin["collaboration_dispatch_execution_id"])
            .parse::<u64>()
            .is_ok_and(|id| id > 0);
    let mut execution = crate::background_jobs::project::runtime_rpc::direct_execution(
        state.requests.resource_lookup(),
        &state.requests.auth,
        crate::background_jobs::project::runtime_rpc::DirectExecution {
            user: &owner,
            task_id: id,
            device_id: &route.runtime_device_id,
            message: media.prompt(),
            selection: model.as_object().map(|_| model),
            device_manager_execution_id: None,
            project_group_execution: group,
            offer: &Default::default(),
            issue_run: None,
            feedback_execution_id: None,
        },
    )
    .await?;
    if group {
        execution["task_data"] = json!({"project_group_execution":true});
        execution["skill_identity_token"] = Value::Null;
    }
    execution["origin"] = origin.clone();
    execution["cloud_project_id"] = handle["cloudProjectId"].clone();
    execution["project_workspace_path"] = json!(workspace);
    execution["workspace"]["project"]["project_workspace_path"] = json!(workspace);
    execution["workspace"]["project"]["local_path"] = json!(workspace);
    let mut payload = request;
    payload["executionRequest"] = execution;
    payload["clientUserMessageId"] = json!(session.client_id());
    payload["createdAt"] = json!(chrono::Utc::now().timestamp_millis());
    payload["message"] = json!(media.prompt());
    if model.is_object() {
        payload["modelSelection"] = model.clone();
    }
    let attachments = media
        .runtime_attachments(&state.requests.mysql, &state.attachment_upload, user)
        .await?;
    if !attachments.is_empty() {
        payload["attachments"] = json!(attachments);
        payload["executionRequest"]["attachments"] = json!(attachments);
    }
    payload["source"] = session.source();
    register(&session, &callback, Value::Object(task.clone())).await?;
    let result = session
        .rpc(&route.runtime_device_id, "runtime.tasks.send", payload, 600)
        .await;
    let reason = match &result {
        Ok(value) if value["accepted"] == true && value["success"] != false => {
            return Ok(String::new());
        }
        Ok(value) if value["error"] == "runtime task is already running" => {
            "上一条消息仍在执行，请等当前回答完成后再发送。"
        }
        Ok(value) => value["error"]
            .as_str()
            .unwrap_or("本地任务暂时无法接收消息，请稍后重试。"),
        Err(_) => "本地任务暂时无法接收消息，请稍后重试。",
    };
    Ok(failure(&session, &callback, reason).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn continuation_rechecks_task_and_drops_stale_origin() {
        let request = json!({"deviceId":"d","taskId":"a","runtimeHandle":{"origin":{"cloudProjectId":"old"},"personalRuntimeControl":true}});
        let mut history = OwnedTranscript {
            task_id: "b".into(),
            workspace_path: "/repo".into(),
            runtime: "codex".into(),
            origin: Some(json!({"cloud_project_id":"123"})),
            turns: Vec::new(),
            personal_runtime_control: false,
        };
        assert!(resolved_address(&request, &history).is_err());
        history.task_id = "a".into();
        let live = resolved_address(&request, &history).unwrap();
        assert_eq!(live["runtimeHandle"]["cloudProjectId"], "123");
        assert!(
            live["runtimeHandle"]
                .get("personalRuntimeControl")
                .is_none()
        );
    }
}

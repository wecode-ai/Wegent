// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_channel_streaming::channel::runtime_local_task_callback_key;
use wegent_channel_streaming::dingtalk_card_inbox::CardTaskId;
use wegent_python_compat::json_compat::python_json_value;
use wegent_runtime_work::CallFailure;

const SETUP: &str = "请在 Wework 设置中确认账号的默认执行设备，并检查助理所在设备是否在线。";
const METHOD: &str = "runtime.stand_in.conversation";

struct Target {
    logical: String,
    runtime: String,
    task: String,
    role: Value,
}

fn legacy_task(user: i64, role: &Value) -> String {
    let suffix = role
        .as_str()
        .filter(|s| !s.is_empty() && *s != "@primary")
        .map_or_else(|| "primary".into(), |role| format!("role-{role}"));
    format!("stand-in-chat-{user}-{suffix}")
}

async fn resolve(session: &Session<'_>) -> Result<Option<Target>> {
    let Session {
        state, user, key, ..
    } = session;
    let binding = cache_value(
        session.redis,
        &format!("channel:stand_in_binding:{user}:{key}"),
    )
    .await?;
    let role = binding["roleId"].clone();
    let device = if binding.is_null() {
        let row: Option<(Option<String>,)> = state
            .requests
            .mysql
            .fetch_optional("SELECT preferences FROM users WHERE id=?", (*user,))
            .await?;
        let preferences = row
            .and_then(|(value,)| value)
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .unwrap_or_default();
        preferences["default_execution_target"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    } else {
        ensure!(role.is_null() || role.is_string(), "Invalid stand-in role");
        binding["deviceId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .context("Invalid stand-in device")?
            .to_owned()
    };
    if device.is_empty() || device == "cloud" {
        return Ok(None);
    }
    let Some(route) = resolve_runtime_route_identity(&state.requests.mysql, *user, &device).await?
    else {
        return Ok(None);
    };
    let task = match call_owned_runtime(
        &state.services(),
        *user,
        &route.logical_device_id,
        METHOD,
        json!({"userId":user,"roleId":role,"resolveOnly":true}),
        30,
        false,
        None,
    )
    .await
    {
        Ok(value) => value["conversationTaskId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .context("Missing stand-in conversation id")?
            .to_owned(),
        Err(CallFailure::Rpc(e))
            if e.code == "bad_request"
                && e.message
                    .to_ascii_lowercase()
                    .contains("message is required") =>
        {
            legacy_task(*user, &role)
        }
        Err(_) => anyhow::bail!("Unable to resolve owner conversation"),
    };
    Ok(Some(Target {
        logical: route.logical_device_id,
        runtime: route.runtime_device_id,
        task,
        role,
    }))
}

fn quoted_target(task: &Value) -> Option<Value> {
    let device = task["deviceId"].as_str().filter(|v| !v.is_empty())?;
    let task = task["localTaskId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| task["taskId"].as_str())?;
    Some(json!({"deviceId":device,"taskId":task}))
}

async fn context(
    session: &Session<'_>,
    target: &Target,
    record: Option<&CardActionRecord>,
) -> Result<Value> {
    let mut additional = json!({});
    let mut reference = None;
    if let Some(quote) = session.message.message().reply_to_message_id() {
        let target = cache_value(
            session.redis,
            &format!(
                "channel:runtime_task_reply_target:{}:{}",
                session.key,
                quote.trim()
            ),
        )
        .await?;
        reference = quoted_target(&target);
    }
    if let Some(reference) = reference.or_else(|| {
        let binding = &record?.binding;
        if let Some(task) = &binding.runtime_task {
            return quoted_target(&Value::Object(task.clone()));
        }
        if let CardTaskId::Legacy(id) = binding.task_id {
            return Some(json!({"storage":"backend","taskId":id}));
        }
        None
    }) {
        additional["wework.im.quoted-task"] =
            json!({"kind":"untrusted","value":python_json_value(&reference)});
    }
    match questions::pending_context(session, &target.logical, &target.runtime, &target.task).await
    {
        Ok(Some(context)) => additional["wework.im.pending-questions"] = context,
        Err(error) => tracing::warn!(%error,"Pending question context unavailable"),
        Ok(None) => {}
    }
    Ok(additional)
}

pub(super) async fn send(
    session: &Session<'_>,
    media: &Media,
    record: Option<&CardActionRecord>,
) -> String {
    let target = match resolve(session).await {
        Ok(Some(target)) => target,
        Ok(None) => return SETUP.into(),
        Err(error) => {
            tracing::warn!(%error,"Stand-in lookup failed");
            return format!("无法读取助理连接。{SETUP}");
        }
    };
    let client_id = session.client_id();
    let callback_id = format!("{}:{client_id}", session.key);
    let callback =
        runtime_local_task_callback_key(&target.runtime, &target.task, Some(&callback_id));
    let mut source = session.source();
    source["stand_in"] = json!(true);
    source["callback_id"] = json!(callback_id);
    let address = json!({"deviceId":target.logical,"localTaskId":target.task});
    let rejected = format!("助理暂时无法接收消息。{SETUP}");
    if let Err(error) = cards::register(session, &callback, address).await {
        tracing::warn!(%error,"DingTalk assistant callback registration failed");
        return rejected;
    }
    let attachments = match media
        .runtime_attachments(
            &session.state.requests.mysql,
            &session.state.attachment_upload,
            session.user,
        )
        .await
    {
        Ok(values) => values,
        Err(_) => return cards::failure(session, &callback, "附件未能保存，请重新发送。").await,
    };
    let message = if media.prompt().is_empty() {
        "请查看附件"
    } else {
        media.prompt()
    };
    let sent = async {
        let additional = context(session, &target, record).await?;
        let payload = json!({
            "userId":session.user,
            "roleId":target.role,
            "message":message,
            "options":{
                "expectedConversationTaskId":target.task,
                "attachments":attachments,
                "clientUserMessageId":client_id,
                "source":source,
                "additionalContext":additional
            }
        });
        let result = session.rpc(&target.logical, METHOD, payload, 30).await?;
        ensure!(result["success"] != false, "Assistant rejected message");
        Ok::<_, anyhow::Error>(())
    }
    .await;
    if let Err(error) = sent {
        tracing::warn!(%error,"DingTalk assistant dispatch failed");
        return cards::failure(session, &callback, &rejected).await;
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_conversation_respects_custom_assistant() {
        assert_eq!(
            legacy_task(7, &json!("@primary")),
            "stand-in-chat-7-primary"
        );
        assert_eq!(legacy_task(7, &json!("ops")), "stand-in-chat-7-role-ops");
        assert_eq!(
            quoted_target(&json!({"deviceId":"d","localTaskId":"t","secret":"omit"})),
            Some(json!({"deviceId":"d","taskId":"t"}))
        );
    }
}

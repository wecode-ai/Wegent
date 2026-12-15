// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Confirm a personal MCP preview with the same creation service as REST.

use brz_redis::{Redis, RedisKey2};
use serde_json::{Map, Value, json};
use wegent_python_compat::py_json::python_dumps_utf8;

use crate::{
    SubscriptionState,
    http_compat::FastApiError,
    subscription_read::describe_trigger,
    subscriptions_item::truthy,
    subscriptions_list::{
        convert::SubscriptionItem,
        create::{Create, create_item},
        preview::{PREVIEW_KEY_PREFIX, creation_body, load_preview},
    },
};

const INVALID_PREVIEW: &str = "预览已过期或无效，请重新调用 preview_subscription 工具进行预览。";
const NO_TEAM: &str = "无法获取团队信息，请重试。";

fn failure(message: &str) -> String {
    python_dumps_utf8(&json!({"success":false, "error":message}))
}

pub(super) async fn call(
    state: &SubscriptionState,
    user_id: i64,
    args: &Map<String, Value>,
) -> Result<String, String> {
    let preview_id = required_arguments(args)?;
    let Some(redis) = state.redis.as_ref() else {
        return Ok(failure(INVALID_PREVIEW));
    };
    let key = RedisKey2(PREVIEW_KEY_PREFIX, preview_id);
    let Ok(Value::Object(mut preview)) = load_preview(redis, key).await else {
        return Ok(failure(INVALID_PREVIEW));
    };
    if let Err(message) = validate_preview(&preview, user_id) {
        return Ok(failure(message));
    }

    // Unlike REST confirmation the MCP tool clears the preview before creation.
    match redis.del(key).await {
        Ok(0) => return Ok(failure(INVALID_PREVIEW)),
        Err(error) => tracing::warn!(%error, "subscription preview cleanup failed"),
        Ok(_) => {}
    }
    apply_defaults(&mut preview, args);
    match persist(state, user_id, &preview).await {
        Ok(item) => Ok(success(&item, &preview)),
        Err(error) => Ok(failure(&format!("Failed to create subscription: {error}"))),
    }
}

fn required_arguments(args: &Map<String, Value>) -> Result<&str, String> {
    for field in [
        "display_name",
        "trigger_type",
        "prompt_template",
        "preview_id",
    ] {
        if !args.get(field).is_some_and(Value::is_string) {
            return Err(format!("{field}: Input should be a valid string"));
        }
    }
    Ok(args["preview_id"].as_str().expect("validated string"))
}

fn validate_preview(preview: &Map<String, Value>, user_id: i64) -> Result<(), &'static str> {
    if preview.get("user_id").and_then(Value::as_i64) != Some(user_id) {
        return Err(INVALID_PREVIEW);
    }
    if !preview.get("team_id").is_some_and(truthy) {
        return Err(NO_TEAM);
    }
    Ok(())
}

fn apply_defaults(preview: &mut Map<String, Value>, args: &Map<String, Value>) {
    // The saved trigger, model and team always win. A caller can supply missing
    // optional fields but cannot replace values already reviewed by the user.
    for key in [
        "display_name",
        "trigger_type",
        "prompt_template",
        "description",
        "preserve_history",
        "history_message_count",
        "retry_count",
        "timeout_seconds",
    ] {
        if let Some(value) = args.get(key) {
            preview.entry(key).or_insert_with(|| value.clone());
        }
    }
    preview.entry("trigger_config").or_insert_with(|| json!({}));
}

fn unique_name(display_name: &str) -> Result<String, String> {
    let mut suffix = [0; 4];
    getrandom::getrandom(&mut suffix).map_err(|_| "Failed to generate subscription name")?;
    let base: String = display_name
        .chars()
        .flat_map(char::to_lowercase)
        .map(|c| if matches!(c, ' ' | '_') { '-' } else { c })
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(50)
        .collect();
    let slug = if base.is_empty() {
        "subscription"
    } else {
        &base
    };
    Ok(format!("sub-{slug}-{:08x}", u32::from_be_bytes(suffix)))
}

async fn persist(
    state: &SubscriptionState,
    user_id: i64,
    preview: &Map<String, Value>,
) -> Result<SubscriptionItem, String> {
    let display_name = preview["display_name"]
        .as_str()
        .ok_or("Invalid display name")?;
    let body = creation_body(preview, unique_name(display_name)?).map_err(service_error)?;
    let create = Create::from_value(body).map_err(service_error)?;
    create_item(state, user_id, &create)
        .await
        .map_err(service_error)
}

fn service_error(error: FastApiError) -> String {
    if let Some(message) = error.detail_message() {
        format!("{}: {message}", error.status().as_u16())
    } else if error.status().as_u16() == 422 {
        "Invalid subscription configuration".into()
    } else {
        "Internal server error".into()
    }
}

fn success(item: &SubscriptionItem, preview: &Map<String, Value>) -> String {
    let trigger = preview["trigger_type"].as_str().unwrap_or_default();
    let summary = describe_trigger(trigger, &preview["trigger_config"]);
    let message = match item.next_execution_time.as_deref() {
        Some(next) => format!(
            "订阅任务创建成功！将于 {} 首次执行。",
            next.replace('T', " ")
        ),
        None => "订阅任务创建成功！".into(),
    };
    python_dumps_utf8(&json!({
        "success":true,
        "subscription":{
            "id":item.id,
            "name":item.name,
            "display_name":item.display_name,
            "trigger_type":trigger,
            "trigger_summary":summary,
            "next_execution_time":item.next_execution_time,
            "preserve_history":preview.get("preserve_history").and_then(Value::as_bool).unwrap_or(false),
            "enabled":true,
        },
        "message":message,
        "management_url":format!("/subscriptions/{}", item.id),
    }))
}

#[cfg(test)]
mod tests;

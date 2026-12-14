// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The pending subscription, frontend card and MCP tool result share one preview.

use chrono::{Local, NaiveDateTime, TimeDelta, Timelike};
use serde_json::{Map, Value, json};
use wegent_python_compat::{json_compat::python_repr, py_json::python_dumps_utf8};

use crate::subscription_read::describe_trigger;
use crate::subscriptions_list::convert::pydantic_datetime;

const TIMEZONE: &str = "Asia/Shanghai";

fn error(message: impl AsRef<str>) -> String {
    python_dumps_utf8(&json!({"success": false, "error": message.as_ref()}))
}

fn text<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)?.as_str().filter(|s| !s.is_empty())
}

fn check_date(raw: &str, name: &str) -> Result<(), String> {
    if crate::subscriptions_item::OneTime::parse(raw).is_some() {
        return Ok(());
    }
    let normalized = raw.replace('Z', "+00:00");
    Err(error(format!(
        "Invalid {name} format: Invalid isoformat string: {}",
        python_repr(&Value::String(normalized))
    )))
}

fn trigger(args: &Map<String, Value>) -> Result<Value, String> {
    match text(args, "trigger_type") {
        Some("cron") => {
            let expression = text(args, "cron_expression")
                .ok_or_else(|| error("cron_expression is required for cron trigger type"))?;
            let count = expression.split_whitespace().count();
            if count != 5 {
                return Err(error(format!(
                    "Invalid cron expression: expected 5 parts, got {count}"
                )));
            }
            Ok(json!({"expression": expression, "timezone": TIMEZONE}))
        }
        Some("interval") => {
            let value = args
                .get("interval_value")
                .and_then(Value::as_i64)
                .ok_or_else(|| error("interval_value is required for interval trigger type"))?;
            let unit = text(args, "interval_unit")
                .ok_or_else(|| error("interval_unit is required for interval trigger type"))?;
            if value <= 0 {
                return Err(error("interval_value must be positive"));
            }
            Ok(json!({"value":value,"unit":unit}))
        }
        Some("one_time") => {
            let at = text(args, "execute_at")
                .ok_or_else(|| error("execute_at is required for one_time trigger type"))?;
            check_date(at, "execute_at")?;
            Ok(json!({"execute_at":at,"timezone":TIMEZONE}))
        }
        _ => Err(error("Invalid trigger_type")),
    }
}

fn isoformat(time: NaiveDateTime) -> String {
    // datetime.now() in Python has microsecond resolution.
    let micros = time.nanosecond() / 1000;
    pydantic_datetime(
        time.with_nanosecond(micros * 1000)
            .expect("valid subsecond"),
    )
}

fn expiration(args: &Map<String, Value>) -> Result<Option<String>, String> {
    match text(args, "expiration_type") {
        Some("fixed_date") => {
            let at = text(args, "expiration_fixed_date").ok_or_else(|| {
                error("expiration_fixed_date is required when expiration_type='fixed_date'")
            })?;
            check_date(at, "expiration_fixed_date")?;
            Ok(Some(at.to_owned()))
        }
        Some("duration_days") => {
            let days = args
                .get("expiration_duration_days")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    error(
                        "expiration_duration_days is required when expiration_type='duration_days'",
                    )
                })?;
            let at = TimeDelta::try_days(days)
                .and_then(|span| Local::now().naive_local().checked_add_signed(span))
                .ok_or_else(|| error("date value out of range"))?;
            Ok(Some(isoformat(at)))
        }
        _ => Ok(None),
    }
}

pub(super) fn plan(
    args: &Map<String, Value>,
    token: &Value,
    context: &Value,
) -> Result<Value, String> {
    for field in ["display_name", "prompt_template"] {
        if !args.get(field).is_some_and(Value::is_string) {
            return Err(error(format!("{field} is required")));
        }
    }
    let config = trigger(args)?;
    let expires_at = expiration(args)?;
    // The UUID prefixes used by the Source are entirely random bits before
    // the version nibble. Generate the two independent prefixes in one draw.
    let mut bytes = [0u8; 10];
    getrandom::getrandom(&mut bytes)
        .map_err(|_| error("Failed to generate preview identifiers"))?;
    let preview_id = format!(
        "preview_{:08x}",
        u32::from_be_bytes(bytes[..4].try_into().unwrap())
    );
    let execution_id = format!(
        "exec_{:08x}{:04x}",
        u32::from_be_bytes(bytes[4..8].try_into().unwrap()),
        u16::from_be_bytes(bytes[8..].try_into().unwrap())
    );
    Ok(json!({
        "preview_id": preview_id,
        "execution_id": execution_id,
        "display_name": args["display_name"],
        "description": args.get("description"),
        "trigger_type": args["trigger_type"],
        "trigger_config": config,
        "prompt_template": args["prompt_template"],
        "preserve_history": args.get("preserve_history").and_then(Value::as_bool).unwrap_or(false),
        "history_message_count": args.get("history_message_count").and_then(Value::as_i64).unwrap_or(10),
        "retry_count": args.get("retry_count").and_then(Value::as_i64).unwrap_or(1),
        "timeout_seconds": args.get("timeout_seconds").and_then(Value::as_i64).unwrap_or(600),
        "expires_at": expires_at,
        "user_id": token["user_id"],
        "team_id": context["team_id"],
        "team_namespace": context.get("team_namespace").unwrap_or(&json!("default")),
        "timezone": TIMEZONE,
        "model_name": context["model_name"],
        "model_namespace": context.get("model_namespace").unwrap_or(&json!("default")),
    }))
}

pub(super) fn block(preview: &Value, token: &Value, tool_use_id: Value) -> Value {
    let prompt = preview["prompt_template"].as_str().unwrap_or_default();
    let mut chars = prompt.chars();
    let mut excerpt: String = chars.by_ref().take(200).collect();
    if chars.next().is_some() {
        excerpt.push_str("...");
    }
    let trigger_type = preview["trigger_type"].as_str().unwrap_or_default();
    json!({
        "type":"subscription_preview",
        "preview_id":preview["preview_id"],
        "execution_id":preview["execution_id"],
        "task_id":token["task_id"],
        "subtask_id":token["subtask_id"],
        "tool_use_id":tool_use_id,
        "config":{
            "display_name":preview["display_name"],
            "description":preview["description"],
            "trigger_type":trigger_type,
            "trigger_display":describe_trigger(trigger_type,&preview["trigger_config"]),
            "prompt_preview":excerpt,
            "preserve_history":preview["preserve_history"],
            "history_message_count":preview["history_message_count"],
            "retry_count":preview["retry_count"],
            "timeout_seconds":preview["timeout_seconds"],
            "expires_at":preview["expires_at"],
        },
        "created_at":isoformat(Local::now().naive_local()),
        "status":"pending",
    })
}

pub(super) fn response(block: &Value) -> Value {
    json!({
        "__silent_exit__":true,
        "reason":"subscription_preview block displayed; waiting for user confirmation",
        "preview_id":block["preview_id"],
        "execution_id":block["execution_id"],
        "task_id":block["task_id"],
        "subtask_id":block["subtask_id"],
        "type":block["type"],
        "config":block["config"],
        "created_at":block["created_at"],
        "status":block["status"],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_card_uses_unicode_characters_and_reuses_the_same_preview() {
        let args = json!({
            "display_name":"每日",
            "prompt_template":"测".repeat(201),
            "trigger_type":"interval",
            "interval_value":2,
            "interval_unit":"hours",
            "expiration_type":"fixed_date",
            "expiration_fixed_date":"2030-10-30T19:30:00+08:00",
        });
        let token = json!({"user_id":3,"task_id":42,"subtask_id":44});
        let data = plan(args.as_object().unwrap(), &token, &json!({"team_id":12})).unwrap();
        assert_eq!(data["team_namespace"], "default");
        assert_eq!(data["team_id"], 12);
        assert_eq!(data["model_name"], Value::Null);
        assert_eq!(data["history_message_count"], 10);
        assert_eq!(data["retry_count"], 1);
        assert_eq!(data["timeout_seconds"], 600);
        assert_eq!(data["preserve_history"], false);
        assert_eq!(data["expires_at"], args["expiration_fixed_date"]);
        for (field, prefix, len) in [("preview_id", "preview_", 8), ("execution_id", "exec_", 12)] {
            let suffix = data[field].as_str().unwrap().strip_prefix(prefix).unwrap();
            assert_eq!(suffix.len(), len);
            assert!(suffix.bytes().all(|b| b.is_ascii_hexdigit()));
        }
        let card = block(&data, &token, json!("use"));
        assert_eq!(
            card["config"]["prompt_preview"],
            format!("{}...", "测".repeat(200))
        );
        assert_eq!(card["config"]["trigger_display"], "每 2 小时执行");
        let result = response(&card);
        assert_eq!(result["created_at"], card["created_at"]);
        assert_eq!(result["config"], card["config"]);
        assert_eq!(result["preview_id"], data["preview_id"]);
        assert_eq!(result["__silent_exit__"], true);
        assert!(result.get("tool_use_id").is_none());
        assert!(result.get("prompt_template").is_none());
    }

    #[test]
    fn validates_trigger_before_expiration_and_keeps_the_quoted_instant() {
        let mut args = json!({"trigger_type":"cron","cron_expression":"* *","expiration_type":"fixed_date","display_name":"test","prompt_template":"test"});
        let result = plan(args.as_object().unwrap(), &Value::Null, &Value::Null);
        assert_eq!(
            result.unwrap_err(),
            r#"{"success": false, "error": "Invalid cron expression: expected 5 parts, got 2"}"#
        );
        args["cron_expression"] = json!("5 2 * * *");
        assert_eq!(
            trigger(args.as_object().unwrap()).unwrap(),
            json!({"expression":"5 2 * * *","timezone":"Asia/Shanghai"})
        );
        assert!(expiration(args.as_object().unwrap()).is_err());
        args["trigger_type"] = json!("one_time");
        args["execute_at"] = json!("2030-12-31T23:00:00Z");
        assert_eq!(
            trigger(args.as_object().unwrap()).unwrap()["execute_at"],
            args["execute_at"]
        );
        args["execute_at"] = json!("not a date");
        assert!(trigger(args.as_object().unwrap()).is_err());
        args["trigger_type"] = json!("interval");
        args["interval_unit"] = json!("days");
        args["interval_value"] = json!(0);
        assert_eq!(
            trigger(args.as_object().unwrap()).unwrap_err(),
            error("interval_value must be positive")
        );
    }
}

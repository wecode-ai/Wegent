// SPDX-License-Identifier: Apache-2.0

//! Single-Issue MCP updates share the observed version contract across hosts.
use serde_json::{json, Value};

pub const GUIDE: &str = r#"Cloud updates require item.version (integer >= 1). First call get_board_item with space_id and item_id. If it returns version 3, call update_board_item with the same IDs and "item":{"version":3,"status":"pending"}. On conflict, read again and review changes before resubmitting."#;

pub fn item_schema(cloud_only: bool) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": {
            "version": {
                "type": "integer", "minimum": 1,
                "description": "Required for cloud Issues. Use the latest version from get_board_item."
            }
        },
        "additionalProperties": true
    });
    // A mixed catalog cannot determine the target store until the call is routed.
    if cloud_only {
        schema["required"] = json!(["version"]);
    }
    schema
}

const MISSING: &str = "Missing item.version. Read the latest Issue with get_board_item and submit its version in item.version.";
const INVALID: &str =
    "item.version must be an integer >= 1. Use the latest version from get_board_item.";

pub fn check_version(item: &Value) -> Result<(), &'static str> {
    let value = item.get("version").ok_or(MISSING)?;
    // Preserve native i64 precision. A floating-point token such as 3.0 is
    // integral too, provided adjacent versions are still distinguishable.
    if value.as_i64().is_some_and(|version| version >= 1)
        || (value.is_f64()
            && value.as_f64().is_some_and(|version| {
                (1.0..9_007_199_254_740_992.0).contains(&version) && version.fract() == 0.0
            }))
    {
        Ok(())
    } else {
        Err(INVALID)
    }
}

/// Never include server messages, arbitrary path components or rejected values.
fn validation_hint(error: &Value) -> Option<&'static str> {
    let path = error["loc"].as_array()?;
    let fields = match path.first()?.as_str()? {
        "body" | "item" => &path[1..],
        _ => path.as_slice(),
    };
    match fields.first()?.as_str()? {
        "version" if error["type"] == "missing" => Some(MISSING),
        "version" => Some(INVALID),
        "status" if error["type"] == "missing" => {
            Some("Missing item.status. Supply a valid Issue status.")
        }
        "status" => Some("Invalid item.status. Choose a status available on this board."),
        "title" => Some("Invalid item.title. Provide a valid Issue title."),
        "assigneeId" => Some("Invalid item.assigneeId. Provide an ID of 1 to 128 characters."),
        "workflowStep" => Some("Invalid item.workflowStep. Use at most 128 characters."),
        "position" if fields.get(1).is_some_and(|key| key == "beforeItemId") => {
            Some("Invalid item.position.beforeItemId. Use at most 64 characters.")
        }
        _ => None,
    }
}

/// Automation choices are structured tool results, not version conflicts.
pub fn automation_conflict(status: u16, body: &mut Value) -> Option<Value> {
    if status != 409
        || !matches!(
            body["detail"]["code"].as_str(),
            Some("automation_selection_required" | "automation_selection_stale")
        )
    {
        return None;
    }
    let mut detail = body["detail"].take();
    detail["retryable"] = json!(false);
    let mut result = json!({});
    result["error"] = detail;
    Some(result)
}

pub fn error_hint(status: u16, body: &Value) -> Option<&'static str> {
    match status {
        401 => Some("Authentication failed. Sign in again before updating this Issue."),
        403 => Some("Issue write access denied. Check your project and Issue permissions."),
        409 => Some("Issue version conflict. Read the latest Issue with get_board_item and review changes before resubmitting. Do not automatically overwrite."),
        422 => Some(body["errors"].as_array().and_then(|errors| errors.iter().take(8).find_map(validation_hint))
            .unwrap_or("Invalid item. Check the Issue fields and their types before resubmitting.")),
        _ => None,
    }
}

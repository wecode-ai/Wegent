//! Keep retry guidance intact even when the MCP schema rejects a call before dispatch.
use super::*;

#[derive(Clone, Copy)]
pub(crate) enum Step {
    Discover,
    Subscribe,
}

impl Step {
    pub(crate) fn error(self, path: &str, expected: &str) -> AppIpcError {
        let retry = match self {
            Self::Discover => "Retry list_connection_event_resources, then pass the returned source unchanged to subscribe_connection_events",
            Self::Subscribe => "Retry subscribe_connection_events with the original discovered source unchanged",
        };
        AppIpcError::new(
            "invalid_event_subscription",
            format!("{path}: {expected}. {retry}."),
        )
    }
}

// Never echo values, JSON parser output, or free-form keys in model-facing errors.
pub(crate) fn field_name(key: &str) -> &str {
    if key.len() <= 64
        && !key.is_empty()
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        key
    } else {
        "<unknown>"
    }
}

pub(super) fn schema_error(step: Step, schema: &Value, args: &Value) -> AppIpcError {
    let Some(fields) = args.as_object() else {
        return step.error("arguments", "expected an object");
    };
    let properties = &schema["properties"];
    for (key, value) in fields {
        if properties.get(key).is_none() {
            return step.error(field_name(key), "remove this unexpected argument");
        }
        if !matches_schema(&properties[key], value) {
            return step.error(key, expected(key));
        }
    }
    let missing = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .find(|key| !fields.contains_key(*key))
        .unwrap_or("arguments");
    step.error(missing, expected(missing))
}

fn expected(key: &str) -> &'static str {
    match key {
        "query" => "expected a query string (serialized JSON for Git)",
        "source" => "expected the discovered resource object",
        "git_wait" => "expected merge, checks or run",
        "head_sha" | "settled_ci_sha" => "expected a full 40-character hexadecimal SHA string",
        "timeout_seconds" => "expected a positive 32-bit unsigned integer",
        "wait_for_event" => "expected a boolean (true for delegated Git waits)",
        "match" => "expected an object with up to 32 fields, omit with git_wait",
        _ => "expected a non-empty string",
    }
}

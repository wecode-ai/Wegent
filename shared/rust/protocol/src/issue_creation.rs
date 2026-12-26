// SPDX-License-Identifier: Apache-2.0

//! Assignment selectors accepted by Issue creation on both board providers.
use serde_json::{Map, Value};

const TARGETS: [&str; 4] = [
    "assignee_user_id",
    "assignee_agent_id",
    "assignee_group_id",
    "assignee_team_id",
];

fn is_assignment_field(key: &str) -> bool {
    key.starts_with("assignee")
        || matches!(
            key,
            "notify_assignee"
                | "notifyAssignee"
                | "assignment_pending"
                | "with_collaborators"
                | "assignment_id"
        )
}

/// An outer selector beside item would otherwise be dropped during forwarding.
pub fn check_creation_envelope(args: &Value) -> Result<(), &'static str> {
    if args.get("item").is_some()
        && args
            .as_object()
            .is_some_and(|fields| fields.keys().any(|key| is_assignment_field(key)))
    {
        return Err("Put assignment fields inside item");
    }
    Ok(())
}

/// Validate before a batch preview without changing the request used by receipts.
pub fn creation_assignee(
    item: &Map<String, Value>,
) -> Result<Option<(&'static str, Value)>, &'static str> {
    for (key, value) in item {
        match key.as_str() {
            "assignee_type" | "assignee_id" | "assignment_pending" => (),
            "assignee_user_id" if !value.is_null() && !value.as_i64().is_some_and(|id| id > 0) => {
                return Err("assignee_user_id must be a positive integer")
            }
            "notify_assignee" if value.is_boolean() => (),
            "notify_assignee" => return Err("notify_assignee must be a boolean"),
            "assignee_agent_id" | "assignee_group_id" if !value.is_null() => {
                if !value.as_str().is_some_and(valid_id) {
                    return Err("Expected a nonempty agent or group ID of at most 64 characters");
                }
            }
            field if TARGETS.contains(&field) => (),
            field if is_assignment_field(field) => {
                return Err(
                    "Unsupported creation assignment field. Use assignee_type and assignee_id",
                )
            }
            _ => (),
        }
    }
    let pair = item.contains_key("assignee_type") || item.contains_key("assignee_id");
    let targets = TARGETS
        .iter()
        .filter(|key| item.get(**key).is_some_and(|v| !v.is_null()))
        .count();
    if targets
        + usize::from(pair)
        + usize::from(item.get("assignment_pending") == Some(&Value::Bool(true)))
        > 1
    {
        return Err("Only one assignee may be selected");
    }
    if !pair {
        return Ok(None);
    }
    let id = item
        .get("assignee_id")
        .and_then(Value::as_str)
        .filter(|id| valid_id(id))
        .ok_or("assignee_id must be a nonempty string of at most 64 characters")?;
    match item.get("assignee_type").and_then(Value::as_str) {
        Some("user") => {
            let user = id
                .parse::<i64>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or("User assignee_id must be a positive integer string")?;
            Ok(Some(("assignee_user_id", user.into())))
        }
        Some("agent") => Ok(Some(("assignee_agent_id", id.into()))),
        Some("group") => Ok(Some(("assignee_group_id", id.into()))),
        _ => Err("assignee_type must be user, agent or group"),
    }
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= 64
}

/// Route explicit targets through the provider's existing permission and notification flow.
pub fn normalize_creation_assignee(item: &mut Value) -> Result<(), &'static str> {
    let fields = item.as_object_mut().ok_or("item must be an object")?;
    if let Some((key, value)) = creation_assignee(fields)? {
        fields.remove("assignee_type");
        fields.remove("assignee_id");
        fields.insert(key.into(), value);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn assignment_pairs_resolve_to_existing_fields() {
        for (kind, id, expected) in [
            ("user", "157", json!({"assignee_user_id":157})),
            ("agent", "bot", json!({"assignee_agent_id":"bot"})),
            ("group", "group", json!({"assignee_group_id":"group"})),
        ] {
            let mut item = json!({"assignee_type":kind,"assignee_id":id});
            normalize_creation_assignee(&mut item).unwrap();
            assert_eq!(item, expected);
        }
    }

    #[test]
    fn invalid_assignment_cannot_become_implicit() {
        for mut item in [
            json!({"assignee_id":"157"}),
            json!({"assignee_type":"user"}),
            json!({"assignee_type":"user","assignee_id":null}),
            json!({"assignee_type":"user","assignee_id":157}),
            json!({"assignee_type":"user","assignee_id":"0"}),
            json!({"assignee_type":"user","assignee_id":"abc"}),
            json!({"assignee_type":"agent","assignee_id":" "}),
            json!({"assignee_type":"unknown","assignee_id":"157"}),
            json!({"assigneeType":"user","assigneeId":"157"}),
            json!({"assignee_type":"group","assignee_id":"g","assignee_user_id":157}),
            json!({"assignee_user_id":157,"notify_assignee":"false"}),
        ] {
            assert!(normalize_creation_assignee(&mut item).is_err(), "{item}");
        }
    }
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};
use std::collections::HashSet;

fn native_command(command: &Value) -> Option<Value> {
    let name = command["name"].as_str()?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
    {
        return None;
    }
    Some(json!({
        "name": name,
        "description": command["description"].as_str().unwrap_or_default(),
    }))
}

pub(in crate::runtime_work::handler) fn native_commands_from_metadata(
    metadata: &Value,
) -> Option<Vec<Value>> {
    let mut seen = HashSet::new();
    Some(
        metadata["availableCommands"]
            .as_array()?
            .iter()
            .filter(|command| {
                command["name"]
                    .as_str()
                    .is_some_and(|name| seen.insert(name))
            })
            .filter_map(native_command)
            .collect(),
    )
}

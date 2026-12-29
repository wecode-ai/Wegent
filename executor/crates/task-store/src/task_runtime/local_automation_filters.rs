// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Native Issue filters apply before dispatch and before a creation conflict can be selected.
use super::*;

// Only eventConfig carries local event conditions. Preserve unrelated
// presentation fields, but never silently discard a filter from another API.
pub(super) fn misplaced(rule: &Value, pausing: Option<&Value>) -> bool {
    rule.as_object().is_some_and(|fields| {
        fields.iter().any(|(key, value)| {
            if key == "eventConfig" || pausing.is_some_and(|old| old.get(key) == Some(value)) {
                return false;
            }
            [
                "event_config",
                "eventConfig",
                "tags",
                "priorities",
                "sources",
                "statuses",
                "transition",
                "subscriptionId",
                "subscription_id",
                "executionTarget",
                "execution_target",
            ]
            .iter()
            .any(|field| key.eq_ignore_ascii_case(field))
        })
    })
}

pub(super) struct Filters<'a> {
    tags: HashSet<&'a str>,
    priorities: HashSet<&'a str>,
    native: bool,
}

fn values<'a>(config: &'a Value, key: &str) -> Result<HashSet<&'a str>, TaskRuntimeError> {
    let Some(value) = config.get(key) else {
        return Ok(HashSet::new());
    };
    let invalid = || {
        TaskRuntimeError::Invalid(format!(
            "automation {key} must be an array of nonempty strings"
        ))
    };
    value
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|item| {
            item.as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(invalid)
        })
        .collect()
}

impl<'a> Filters<'a> {
    pub(super) fn parse(rule: &'a Value) -> Result<Self, TaskRuntimeError> {
        let config = &rule["eventConfig"];
        let event = text(rule, "eventType");
        if !config.is_null() && !config.is_object() {
            return Err(TaskRuntimeError::Invalid(
                "automation eventConfig must be an object".into(),
            ));
        }
        for (key, value) in config.as_object().into_iter().flatten() {
            let supported = match key.as_str() {
                "execution_target" | "executionTarget" => value == "existing_issue",
                "tags" | "priorities" | "sources" => true,
                "statuses" | "transition" => event == "task.status_changed",
                _ => false,
            };
            if !supported {
                return Err(TaskRuntimeError::Invalid(format!(
                    "unsupported local automation setting {key} for {event}"
                )));
            }
        }
        let tags = values(config, "tags")?;
        if event == "task.tag_added" && tags.is_empty() {
            return Err(TaskRuntimeError::Invalid(
                "task.tag_added requires at least one tag".into(),
            ));
        }
        for tag in &tags {
            crate::task_runtime::tagging::validate_tag(tag)?;
        }
        let priorities = values(config, "priorities")?;
        for priority in &priorities {
            validate_priority(priority)?;
        }
        // Native Issues use the same source names as the Backend. Only creation
        // accepts "local" as an alias. No external provider emits local events.
        let sources = values(config, "sources")?;
        let native = sources.is_empty()
            || sources.contains("wework")
            || event == "task.created" && sources.contains("local");
        Ok(Self {
            tags,
            priorities,
            native,
        })
    }

    pub(super) fn matches(&self, event: AutomationEvent<'_>) -> bool {
        let priority = match event {
            AutomationEvent::Created { priority, .. }
            | AutomationEvent::TagsAdded { priority, .. } => priority,
            AutomationEvent::StatusChanged { task, .. } => {
                task.priority.as_deref().unwrap_or("none")
            }
        };
        if !self.native || !self.priorities.is_empty() && !self.priorities.contains(priority) {
            return false;
        }
        if self.tags.is_empty() {
            return true;
        }
        let tags = match event {
            AutomationEvent::Created { tags, .. } => tags,
            AutomationEvent::StatusChanged { task, .. } => &task.metadata["tags"],
            AutomationEvent::TagsAdded { added_tags, .. } => {
                return added_tags
                    .iter()
                    .any(|tag| self.tags.contains(tag.as_str()));
            }
        };
        tags.as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|tag| self.tags.contains(tag))
    }
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Prepare the selected workflow's task assignment as a disabled rule draft.
//! Only create_project_automation can save it.
use super::*;

fn assignment_config(assignment: &Value) -> Result<Value, String> {
    let mut config = json!({"execution_target":"existing_issue"});
    for key in ["tags", "priorities", "sources"] {
        let Some(values) = assignment.get(key) else {
            continue;
        };
        let invalid = || format!("Invalid project.taskAssignment.{key}");
        let items = values.as_array().ok_or_else(invalid)?;
        if items.len() > 100 {
            return Err(invalid());
        }
        for item in items {
            let value = item.as_str().ok_or_else(invalid)?;
            let valid = match key {
                "tags" => !value.is_empty() && value == value.trim() && value.chars().count() <= 32,
                "priorities" => matches!(value, "none" | "low" | "medium" | "high" | "urgent"),
                _ => !value.trim().is_empty() && value.chars().count() <= 100,
            };
            if !valid {
                return Err(invalid());
            }
        }
        config[key] = values.clone();
    }
    Ok(config)
}

pub(super) fn task_assignment(plan: &Plan<'_>, backend: bool) -> Result<Option<Value>, String> {
    let assignment = &plan.spec["resources"]["collaboration"]["project"]["taskAssignment"];
    if assignment["groupKey"] != plan.workflow["key"] {
        return Ok(None);
    }
    // Validate before creating any agents. The portable key is replaced by
    // the real project agent ID when the workflow has been bound.
    let rule = json!({
        "name":plan.name(text_field(plan.workflow, "name")?),
        "prompt":text_field(plan.workflow, "instructions")?,
        "trigger_type":"event","event_type":"task.created",
        "event_config":assignment_config(assignment)?,
        "enabled":false,"target_kind":"agent","target_id":plan.leader
    });
    batch::validate(
        &project_tool_input("create_project_automation")?["properties"]["rule"],
        &rule,
    )?;
    project_rules::validate_draft_trigger(&rule, backend)?;
    Ok(Some(rule))
}

pub(super) fn bind(draft: Option<Value>, plan: &Plan<'_>, assignment: Option<&Value>) -> Value {
    let Some(mut rule) = draft else {
        return json!([]);
    };
    rule["target_id"] = json!(plan.bindings.get(plan.leader));
    if let Some(id) = assignment {
        rule["assignment_id"] = id.clone();
    }
    Value::Array(vec![rule])
}

#[cfg(test)]
#[test]
fn task_assignment_preserves_sources_and_validates_issue_filters() {
    let mut assignment = json!({
        "enabled":true,"groupKey":"main","sources":["github"],
        "priorities":["none","high"],"tags":["🎨".repeat(32)]
    });
    assert_eq!(
        assignment_config(&assignment).unwrap(),
        json!({"execution_target":"existing_issue","sources":["github"],
            "priorities":["none","high"],"tags":["🎨".repeat(32)]})
    );
    assignment["tags"] = json!(["🎨".repeat(33)]);
    assert!(assignment_config(&assignment).is_err());
    assignment["tags"] = json!([]);
    assignment["priorities"] = json!(["not-a-priority"]);
    assert!(assignment_config(&assignment).is_err());
}

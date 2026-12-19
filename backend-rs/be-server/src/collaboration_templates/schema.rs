// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;

use brz_http_server::StatusCode;
use serde_json::{Map, Value};

use crate::http_compat::FastApiError;

fn invalid(path: &str) -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        format!("Invalid collaboration template: {path}"),
    )
}

fn object<'a>(
    value: &'a Value,
    keys: &[&str],
    path: &str,
) -> Result<&'a Map<String, Value>, FastApiError> {
    fields(value, keys, &[], path)
}

fn fields<'a>(
    value: &'a Value,
    required: &[&str],
    optional: &[&str],
    path: &str,
) -> Result<&'a Map<String, Value>, FastApiError> {
    let result = value.as_object().ok_or_else(|| invalid(path))?;
    if result
        .keys()
        .any(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
        || required.iter().any(|key| !result.contains_key(*key))
    {
        return Err(invalid(path));
    }
    Ok(result)
}

fn text<'a>(
    value: &'a Value,
    path: &str,
    required: bool,
    max: usize,
) -> Result<&'a str, FastApiError> {
    let result = value.as_str().ok_or_else(|| invalid(path))?;
    if result.chars().count() > max || (required && result.trim().is_empty()) {
        return Err(invalid(path));
    }
    Ok(result)
}

pub(super) fn identity(value: &Value, path: &str) -> Result<String, FastApiError> {
    let name = text(value, path, true, 100)?;
    if !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err(invalid(path));
    }
    Ok(name.to_owned())
}

fn array<'a>(value: &'a Value, path: &str, max: usize) -> Result<&'a Vec<Value>, FastApiError> {
    let result = value.as_array().ok_or_else(|| invalid(path))?;
    if result.len() > max {
        return Err(invalid(path));
    }
    Ok(result)
}

fn validate_group(value: &Value) -> Result<(String, String), FastApiError> {
    object(
        value,
        &[
            "key",
            "name",
            "description",
            "instructions",
            "leaderRole",
            "roles",
            "stages",
            "executionRequirements",
        ],
        "group",
    )?;
    let group_key = identity(&value["key"], "group.key")?;
    let name = text(&value["name"], "group.name", true, 200)?.to_owned();
    for field in ["description", "instructions"] {
        text(&value[field], field, false, 20000)?;
    }
    let roles = array(&value["roles"], "roles", 50)?;
    if roles.is_empty() {
        return Err(invalid("roles"));
    }
    let mut role_keys = HashSet::new();
    for role in roles {
        fields(
            role,
            &["key", "name", "responsibility"],
            &["defaultKind", "agentKey"],
            "role",
        )?;
        if let Some(kind) = role.get("defaultKind")
            && kind != "human"
            && kind != "agent"
        {
            return Err(invalid("role.defaultKind"));
        }
        if !role_keys.insert(identity(&role["key"], "role.key")?) {
            return Err(invalid("roles.key"));
        }
        text(&role["name"], "role.name", true, 200)?;
        text(&role["responsibility"], "role.responsibility", false, 20000)?;
    }
    let leader = identity(&value["leaderRole"], "leaderRole")?;
    if !role_keys.contains(&leader) {
        return Err(invalid("leaderRole"));
    }
    let mut stage_keys = HashSet::new();
    for stage in array(&value["stages"], "stages", 100)? {
        object(
            stage,
            &[
                "key",
                "name",
                "description",
                "ownerRole",
                "deliverables",
                "acceptance",
            ],
            "stage",
        )?;
        if !stage_keys.insert(identity(&stage["key"], "stage.key")?) {
            return Err(invalid("stages.key"));
        }
        text(&stage["name"], "stage.name", true, 200)?;
        for field in ["description", "acceptance"] {
            text(&stage[field], field, false, 20000)?;
        }
        if !stage["ownerRole"].is_null() {
            let owner = identity(&stage["ownerRole"], "stage.ownerRole")?;
            if owner == leader || !role_keys.contains(&owner) {
                return Err(invalid("stage.ownerRole"));
            }
        }
        for deliverable in array(&stage["deliverables"], "deliverables", 30)? {
            text(deliverable, "deliverable", true, 2000)?;
        }
    }
    object(
        &value["executionRequirements"],
        &["requiredTags"],
        "executionRequirements",
    )?;
    for tag in array(
        &value["executionRequirements"]["requiredTags"],
        "requiredTags",
        30,
    )? {
        text(tag, "requiredTag", true, 100)?;
    }
    Ok((group_key, name))
}

pub(super) fn validate(value: &Value) -> Result<(), FastApiError> {
    validate_document(value, true)
}

// Owners must be able to open and repair templates saved before assignment
// tags and priorities were checked against the Issue vocabulary.
pub(super) fn validate_stored(value: &Value) -> Result<(), FastApiError> {
    validate_document(value, false)
}

fn validate_document(value: &Value, strict_assignment: bool) -> Result<(), FastApiError> {
    if value.to_string().len() > 1024 * 1024 {
        return Err(invalid("file_size"));
    }
    object(
        value,
        &["apiVersion", "kind", "metadata", "spec"],
        "document",
    )?;
    if value["apiVersion"] != "agent.wecode.io/v1" || value["kind"] != "Template" {
        return Err(invalid("apiVersion/kind"));
    }
    object(&value["metadata"], &["name", "namespace"], "metadata")?;
    identity(&value["metadata"]["name"], "metadata.name")?;
    identity(&value["metadata"]["namespace"], "metadata.namespace")?;
    let spec = &value["spec"];
    object(
        spec,
        &[
            "category",
            "displayName",
            "description",
            "version",
            "resources",
        ],
        "spec",
    )?;
    if spec["category"] != "collaboration" {
        return Err(invalid("spec.category"));
    }
    text(&spec["displayName"], "displayName", true, 200)?;
    text(&spec["description"], "description", false, 20000)?;
    identity(&spec["version"], "version")?;
    object(&spec["resources"], &["collaboration"], "resources")?;
    let collaboration = &spec["resources"]["collaboration"];
    fields(
        collaboration,
        &["project", "groups"],
        &["agents"],
        "collaboration",
    )?;
    let mut agent_keys = HashSet::new();
    if let Some(agents) = collaboration.get("agents") {
        for agent in array(agents, "agents", 100)? {
            fields(
                agent,
                &[
                    "key",
                    "name",
                    "runtime",
                    "systemPrompt",
                    "capabilityDescription",
                ],
                &[
                    "executionMode",
                    "workspacePolicy",
                    "maxConcurrentExecutions",
                ],
                "agent",
            )?;
            if let Some(mode) = agent.get("executionMode")
                && mode != "auto"
                && mode != "manual_approval"
            {
                return Err(invalid("agent.executionMode"));
            }
            if let Some(policy) = agent.get("workspacePolicy")
                && policy != "project"
                && policy != "git_worktree"
            {
                return Err(invalid("agent.workspacePolicy"));
            }
            if let Some(limit) = agent.get("maxConcurrentExecutions")
                && !limit.as_u64().is_some_and(|n| (1..=20).contains(&n))
            {
                return Err(invalid("agent.maxConcurrentExecutions"));
            }
            if !agent_keys.insert(identity(&agent["key"], "agent.key")?) {
                return Err(invalid("agents.key"));
            }
            text(&agent["name"], "agent.name", true, 100)?;
            text(&agent["systemPrompt"], "agent.systemPrompt", false, 20000)?;
            text(
                &agent["capabilityDescription"],
                "agent.capabilityDescription",
                false,
                2000,
            )?;
            if !matches!(
                agent["runtime"].as_str(),
                Some("codex" | "claude_code" | "acp")
            ) {
                return Err(invalid("agent.runtime"));
            }
        }
    }
    fields(
        &collaboration["project"],
        &["name", "description"],
        &["taskAssignment", "board"],
        "project",
    )?;
    text(&collaboration["project"]["name"], "project.name", true, 200)?;
    text(
        &collaboration["project"]["description"],
        "project.description",
        false,
        20000,
    )?;
    let mut keys = HashSet::new();
    let mut names = HashSet::new();
    for group in array(&collaboration["groups"], "groups", 10)? {
        let (key, name) = validate_group(group)?;
        for role in group["roles"].as_array().unwrap() {
            if let Some(agent_key) = role.get("agentKey")
                && (role["defaultKind"] == "human"
                    || !agent_keys.contains(&identity(agent_key, "role.agentKey")?))
            {
                return Err(invalid("role.agentKey"));
            }
        }
        if !keys.insert(key) || !names.insert(name) {
            return Err(invalid("groups"));
        }
    }
    let project = &collaboration["project"];
    if let Some(assignment) = project.get("taskAssignment") {
        const FILTERS: &[&str] = &["tags", "priorities", "sources"];
        fields(
            assignment,
            &["enabled", "groupKey"],
            FILTERS,
            "project.taskAssignment",
        )?;
        if !assignment["enabled"].is_boolean()
            || !keys.contains(&identity(
                &assignment["groupKey"],
                "project.taskAssignment.groupKey",
            )?)
        {
            return Err(invalid("project.taskAssignment"));
        }
        for &field in FILTERS {
            if let Some(values) = assignment.get(field) {
                for value in array(values, "project.taskAssignment.filters", 100)? {
                    let value = text(value, "project.taskAssignment.filter", true, 100)?;
                    if !strict_assignment && assignment.get("sources").is_none() {
                        continue;
                    }
                    if field == "tags" && (value != value.trim() || value.chars().count() > 32) {
                        return Err(invalid("project.taskAssignment.tags"));
                    }
                    if field == "priorities"
                        && !matches!(value, "none" | "low" | "medium" | "high" | "urgent")
                    {
                        return Err(invalid("project.taskAssignment.priorities"));
                    }
                }
            }
        }
    }
    if let Some(board) = project.get("board") {
        object(board, &["name", "tags"], "project.board")?;
        text(&board["name"], "project.board.name", true, 200)?;
        let tags = array(&board["tags"], "project.board.tags", 100)?;
        if tags.is_empty() {
            return Err(invalid("project.board.tags"));
        }
        let mut unique = HashSet::new();
        for tag in tags {
            let tag = text(tag, "project.board.tag", true, 100)?.trim();
            if tag.chars().count() > 32 || !unique.insert(tag) {
                return Err(invalid("project.board.tags"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn builtin() -> Value {
        serde_json::from_str::<Vec<Value>>(include_str!(
            "../../../../shared/data/collaboration-templates.json"
        ))
        .unwrap()
        .remove(0)
    }

    #[test]
    fn builtin_packages_use_the_portable_schema() {
        for value in serde_json::from_str::<Vec<Value>>(include_str!(
            "../../../../shared/data/collaboration-templates.json"
        ))
        .unwrap()
        {
            validate(&value).unwrap();
        }
    }

    #[test]
    fn accepts_portable_acp_agents_without_carrying_device_provider_ids() {
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["agents"][0]["runtime"] = "acp".into();
        validate(&value).unwrap();
        value["spec"]["resources"]["collaboration"]["agents"][0]["providerInstanceId"] =
            "antigravity".into();
        assert!(validate(&value).is_err());
    }

    #[test]
    fn task_assignment_preserves_sources_and_validates_issue_filters() {
        let mut value = builtin();
        let assignment =
            &mut value["spec"]["resources"]["collaboration"]["project"]["taskAssignment"];
        assignment["sources"] = serde_json::json!(["github", "wework", "local", "custom"]);
        assignment["priorities"] = serde_json::json!(["none", "low", "medium", "high", "urgent"]);
        assignment["tags"] = serde_json::json!(["🎨".repeat(32), "desk sign"]);
        validate(&value).unwrap();
        for (field, invalid) in [
            ("priorities", "not-a-priority".to_owned()),
            ("tags", "🎨".repeat(33)),
            ("tags", " untrimmed".to_owned()),
            ("sources", " ".to_owned()),
        ] {
            let mut invalid_template = value.clone();
            invalid_template["spec"]["resources"]["collaboration"]["project"]["taskAssignment"]
                [field] = serde_json::json!([invalid]);
            assert!(validate(&invalid_template).is_err(), "{field}");
            assert!(validate_stored(&invalid_template).is_err(), "{field}");
            if field != "sources" {
                invalid_template["spec"]["resources"]["collaboration"]["project"]["taskAssignment"]
                    .as_object_mut()
                    .unwrap()
                    .remove("sources");
                validate_stored(&invalid_template).unwrap();
                assert!(validate(&invalid_template).is_err());
            }
        }
    }

    #[test]
    fn rejects_invalid_task_routes_role_defaults_and_stage_tags() {
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["project"]["taskAssignment"]["groupKey"] =
            "foreign-group".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["groups"][0]["roles"][0]["defaultKind"] =
            "service".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["project"]["board"]["tags"] =
            serde_json::json!(["same", "same"]);
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["project"]["board"]["tags"] =
            serde_json::json!(["x".repeat(33)]);
        assert!(validate(&value).is_err());
    }

    #[test]
    fn rejects_ownership_credentials_and_unknown_role_references() {
        let mut value = builtin();
        value["metadata"]["user_id"] = 99.into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["groups"][0]["roles"][0]["token"] =
            "secret".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["groups"][0]["stages"][0]["ownerRole"] =
            "missing".into();
        assert!(validate(&value).is_err());
    }

    #[test]
    fn rejects_nonportable_or_dangling_agent_definitions() {
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["agents"][0]["apiKey"] = "secret".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["groups"][0]["roles"][0]["agentKey"] =
            "missing".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        value["spec"]["resources"]["collaboration"]["groups"][0]["roles"][0]["defaultKind"] =
            "human".into();
        assert!(validate(&value).is_err());
    }

    #[test]
    fn rejects_duplicate_groups_and_inbox_templates() {
        let mut value = builtin();
        value["spec"]["category"] = "inbox".into();
        assert!(validate(&value).is_err());
        let mut value = builtin();
        let group = value["spec"]["resources"]["collaboration"]["groups"][0].clone();
        value["spec"]["resources"]["collaboration"]["groups"]
            .as_array_mut()
            .unwrap()
            .push(group);
        assert!(validate(&value).is_err());
    }
}

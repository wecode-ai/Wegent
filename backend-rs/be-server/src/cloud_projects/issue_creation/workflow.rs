// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve the Issue workflow inside the creation transaction, without dispatching work.
mod robot;
mod validation;
pub(crate) use robot::{execution_context, robot_config};

use super::{FastApiError, Input, StatusCode, Value, json};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use wegent_project_coordination::{project_issues::instantiate_workflow, project_store::LIVE};

pub(super) async fn resolve(
    tx: &mut impl MysqlTransaction,
    input: &Input,
    project_definition: Option<&Value>,
    creator: i32,
) -> MysqlResult<Result<Option<Value>, FastApiError>> {
    let mut workflow = if let Some(workflow) = &input.workflow {
        workflow.clone()
    } else {
        match snapshot(input, project_definition) {
            Ok(Some(workflow)) => workflow,
            other => return Ok(other),
        }
    };
    if workflow["advancement_policy"] == "ai"
        && let Some(rule) = workflow["ai_automation_rule_id"].as_str()
    {
        if input.workflow.is_none()
            && let Some(config) = automation_config(tx, rule, creator).await?
        {
            workflow["execution_config"] = config;
            if let Err(error) = normalize_config(&mut workflow["execution_config"]) {
                return Ok(Err(error));
            }
        }
        if let Err(error) = require_coordinator(&workflow["execution_config"]) {
            return Ok(Err(error));
        }
    }
    Ok(Ok(Some(workflow)))
}

pub(super) fn snapshot(
    input: &Input,
    definition: Option<&Value>,
) -> Result<Option<Value>, FastApiError> {
    let explicit = input.workflow.is_some();
    let Some(raw) = input
        .workflow
        .as_ref()
        .or_else(|| definition.filter(|v| input.parent_id.is_none() && v.is_object()))
    else {
        return Ok(None);
    };
    validation::validate(raw)?;
    // Explicit instances preserve supplied state. A project definition, in contrast,
    // seeds fresh node statuses from the dependency graph.
    let mut workflow = if explicit {
        let mut definition = raw.clone();
        definition["stage_mode"] = json!("dag");
        definition["version"] = json!(raw["definition_version"].as_i64().unwrap_or(1));
        let mut workflow = instantiate_workflow(&definition);
        workflow["stage_mode"] = json!("none");
        for key in [
            "version",
            "stage_mode",
            "orchestration_status",
            "active_run_id",
            "active_plan_version",
            "current_stage_id",
        ] {
            if let Some(value) = raw.get(key) {
                workflow[key] = value.clone();
            }
        }
        if let Some(nodes) = workflow["nodes"].as_array_mut() {
            for (index, node) in nodes.iter_mut().enumerate() {
                node["status"] = json!("blocked");
                node["loop_state"] = json!("idle");
                for (key, value) in node.as_object_mut().expect("validated node") {
                    if let Some(existing) = raw["nodes"][index].get(key.as_str()) {
                        *value = existing.clone();
                    }
                }
            }
        }
        workflow
    } else {
        let workflow = instantiate_workflow(raw);
        if workflow["stage_mode"] != "dag" && workflow["advancement_policy"] != "ai" {
            return Ok(None);
        }
        workflow
    };
    normalize_config(&mut workflow["execution_config"])?;
    if let Some(nodes) = workflow["nodes"].as_array_mut() {
        for node in nodes {
            normalize_config(&mut node["execution_config"])?;
            if node["node_type"] == "branch" {
                normalize_branch(node)?;
            }
        }
    }
    Ok(Some(workflow))
}

/// Legacy branches stored the subscription or collection mode on a condition.
fn normalize_branch(node: &mut Value) -> Result<(), FastApiError> {
    let mut legacy_mode = None;
    let conditions = node["branch_conditions"]
        .as_array_mut()
        .ok_or_else(|| validation::invalid("Invalid branch conditions"))?;
    for condition in conditions {
        let event = condition["event_type"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| validation::invalid("Branch event type required"))?;
        if condition["source_type"].is_null() {
            let source = match event.split_once('.').map(|pair| pair.0) {
                Some("change_request") => "github",
                Some("task") => "wework",
                Some("document") => "generic",
                _ => return Err(validation::invalid("Branch source type required")),
            };
            condition["source_type"] = json!(source);
        }
        if legacy_mode.is_none()
            && (!condition["subscription_id"].is_null() || !condition["collection_mode"].is_null())
        {
            legacy_mode = Some(if condition["collection_mode"] == "webhook" {
                "webhook"
            } else {
                "poll"
            });
        }
        let fields = condition
            .as_object_mut()
            .ok_or_else(|| validation::invalid("Invalid branch condition"))?;
        fields.entry("handler_node_ids").or_insert(json!([]));
        fields.entry("subscription_id").or_insert(Value::Null);
        fields.entry("collection_mode").or_insert(Value::Null);
    }
    let wait = &node["event_wait"];
    let default = if wait.is_null() {
        legacy_mode.unwrap_or("poll")
    } else {
        "poll"
    };
    let mode = wait["collection_mode"].as_str().unwrap_or(default);
    if !matches!(mode, "webhook" | "poll") {
        return Err(validation::invalid("Invalid event collection mode"));
    }
    let interval = wait["poll_interval_seconds"].as_i64().unwrap_or(300);
    if !(60..=86400).contains(&interval) {
        return Err(validation::invalid("Invalid event polling interval"));
    }
    node["event_wait"] = json!({"subject_source":"upstream_pull_request","collection_mode":mode,
        "subscription_id":if mode=="poll" {Value::Null} else {wait["subscription_id"].clone()},
        "poll_interval_seconds":(mode=="poll").then_some(interval)});
    Ok(())
}

pub(crate) fn normalize_config(config: &mut Value) -> Result<(), FastApiError> {
    if config.is_null() {
        return Ok(());
    }
    let map = config
        .as_object_mut()
        .ok_or_else(|| validation::invalid("Invalid execution configuration"))?;
    crate::background_jobs::project::queue::validate_non_secret_plugins(
        map.get("project_plugins").unwrap_or(&Value::Null),
    )
    .map_err(|err| validation::invalid(&err.to_string()))?;
    const FIELDS: &[&str] = &[
        "agent_id",
        "runtime",
        "runtime_profile_id",
        "execution_device_id",
        "model",
        "model_type",
        "system_prompt",
        "workspace_binding",
        "runtime_permission_mode",
        "execution",
        "initial_goal",
        "initial_supervisor",
        "additional_skills",
        "mcp_servers",
        "attachment_ids",
        "attachments",
        "project_plugins",
        "additional_context",
        "ephemeral",
    ];
    map.retain(|k, _| k == "model_options" || FIELDS.contains(&k.as_str()));
    for &key in FIELDS {
        map.entry(key).or_insert(Value::Null);
    }
    map.entry("model_options").or_insert_with(|| json!({}));
    for key in [
        "agent_id",
        "runtime_profile_id",
        "execution_device_id",
        "model",
    ] {
        if let Some(Value::String(value)) = map.get_mut(key) {
            *value = value.trim().to_owned();
            if value.is_empty() {
                map.insert(key.into(), Value::Null);
            }
        }
    }
    if map["model_options"]
        .as_object()
        .is_none_or(|options| options.values().any(|v| !v.is_string()))
        || [
            "agent_id",
            "runtime_profile_id",
            "execution_device_id",
            "model",
            "system_prompt",
        ]
        .iter()
        .any(|key| !map[*key].is_null() && !map[*key].is_string())
        || (!map["runtime"].is_null()
            && !matches!(
                map["runtime"].as_str(),
                Some("codex" | "claude_code" | "acp" | "wegent")
            ))
        || (!map["model_type"].is_null()
            && !matches!(
                map["model_type"].as_str(),
                Some("public" | "user" | "group" | "runtime")
            ))
    {
        return Err(validation::invalid("Invalid execution configuration"));
    }
    if let Some(binding) = map.get_mut("workspace_binding").filter(|v| !v.is_null()) {
        let field = |name: &str, alias: &str| binding.get(alias).unwrap_or(&binding[name]).clone();
        *binding = json!({"type":binding["type"],"project_id":field("project_id","projectId"),
            "device_workspace_id":field("device_workspace_id","deviceWorkspaceId"),
            "device_id":field("device_id","deviceId"),"runtime_project_key":field("runtime_project_key","runtimeProjectKey")});
        validation::workspace(binding)?;
    }
    Ok(())
}

fn require_coordinator(config: &Value) -> Result<(), FastApiError> {
    if config.is_null() {
        return Ok(());
    }
    let mut missing = Vec::new();
    if config["agent_id"].is_null() && config["execution_device_id"].is_null() {
        missing.push("device");
    }
    if config["model"].is_null() {
        missing.push("model");
    }
    if config["workspace_binding"].is_null() {
        missing.push("workspace");
    }
    if missing.is_empty() {
        return Ok(());
    }
    Err(FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({
            "detail":{
                "error_code":"COORDINATOR_EXECUTION_CONFIG_INCOMPLETE",
                "missing_fields":missing,
                "message":format!("AI coordinator execution configuration is incomplete: {}. Configure My default execution settings in Project settings > Assignment and dispatch.",missing.join(", ")),
            }
        }),
    ))
}

#[derive(FromMysqlRow)]
struct Rule {
    cloud_project_id: String,
    created_by_user_id: Option<i32>,
    metadata: Option<Json<Value>>,
}

#[derive(FromMysqlRow)]
struct Profile {
    id: String,
    device_id: Option<String>,
    metadata: Option<Json<Value>>,
}

fn profile_config(profile: Option<Profile>) -> Value {
    let mut config = json!({"workspace_binding":{"type":"standalone"}});
    if let Some(profile) = profile {
        config["runtime_profile_id"] = json!(profile.id);
        config["execution_device_id"] = json!(profile.device_id);
        if let Some(Json(meta)) = profile.metadata {
            for key in ["model", "model_type", "model_options"] {
                if !meta[key].is_null() {
                    config[key] = meta[key].clone();
                }
            }
        }
    }
    config
}

async fn automation_config(
    tx: &mut impl MysqlTransaction,
    rule_id: &str,
    creator: i32,
) -> MysqlResult<Option<Value>> {
    let rule: Option<Rule> = tx.fetch_optional("SELECT cloud_project_id, created_by_user_id, metadata FROM loop_items WHERE id=? AND resource_type='automation_rule'",(rule_id,)).await?;
    let Some(rule) = rule else { return Ok(None) };
    let meta = rule.metadata.map(|v| v.0).unwrap_or_default();
    let runtime = &meta["runtime"];
    let profile: Option<Profile> = match runtime["source"].as_str() {
        Some(source @ ("issue_creator" | "runtime_user")) => {
            let user = if source == "issue_creator" {
                creator
            } else {
                runtime["user_id"]
                    .as_i64()
                    .or_else(|| runtime["user_id"].as_str()?.parse().ok())
                    .and_then(|n| i32::try_from(n).ok())
                    .filter(|n| *n != 0)
                    .or(rule.created_by_user_id.filter(|id| *id != 0))
                    .unwrap_or(creator)
            };
            // Select the newest binding first. A stale owner or inactive profile
            // invalidates that binding instead of falling back to an older one.
            tx.fetch_optional(format!("SELECT id, device_id, metadata FROM loop_items WHERE resource_type='runtime_profile' AND status='active' AND user_id=? AND id=(SELECT parent_id FROM loop_items WHERE cloud_project_id=? AND user_id=? AND is_default=true AND status='active' AND {LIVE} AND resource_type='runtime_binding' ORDER BY updated_at DESC LIMIT 1)"), (user,rule.cloud_project_id.as_str(),user)).await?
        }
        _ => {
            if let Some(id) = runtime["runtime_profile_id"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                tx.fetch_optional("SELECT id, device_id, metadata FROM loop_items WHERE id=? AND resource_type='runtime_profile'",(id,)).await?
            } else {
                None
            }
        }
    };
    Ok(Some(profile_config(profile)))
}

pub(crate) fn validate_instance(value: &Value) -> Result<(), FastApiError> {
    validation::validate(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> Input {
        Input::decode(json!({"title":"Plan"})).unwrap()
    }
    #[test]
    fn root_inherits_project_workflow_but_child_does_not() {
        let definition = json!({"version":7,"nodes":[
            {"id":"start","name":"Start","node_type":"event","role":"start"},
            {"id":"a","name":"First"},{"id":"b","name":"Next","depends_on":["a"]}
        ]});
        let mut input = input();
        let value = snapshot(&input, Some(&definition)).unwrap().unwrap();
        assert_eq!(value["definition_version"], 7);
        assert_eq!(value["version"], 1);
        assert_eq!(value["stage_mode"], "dag");
        assert_eq!(value["nodes"][0]["status"], "completed");
        assert_eq!(value["nodes"][1]["status"], "ready");
        assert_eq!(value["nodes"][1]["execution_mode"], "human");
        assert_eq!(value["nodes"][2]["status"], "blocked");
        input.parent_id = Some("parent".into());
        assert!(snapshot(&input, Some(&definition)).unwrap().is_none());
        input.workflow =
            Some(json!({"version":3,"nodes":[{"id":"one","name":"Step","attempts":2}]}));
        let explicit = snapshot(&input, Some(&definition)).unwrap().unwrap();
        assert_eq!(explicit["stage_mode"], "none");
        assert_eq!(explicit["nodes"][0]["attempts"], 2);
        assert_eq!(explicit["nodes"][0]["status"], "blocked");
        assert_eq!(explicit["definition_version"], 1);
        assert_eq!(explicit["version"], 3);
    }
    #[test]
    fn legacy_branch_collection_is_promoted_to_its_event_wait() {
        let value=snapshot(&input(),Some(&json!({"nodes":[{"id":"watch","name":"Watch","node_type":"branch",
            "branch_conditions":[{"event_type":"change_request.merged","collection_mode":"webhook"}]}]}))).unwrap().unwrap();
        let node = &value["nodes"][0];
        assert_eq!(node["status"], "blocked");
        assert_eq!(node["event_wait"]["collection_mode"], "webhook");
        assert_eq!(node["branch_conditions"][0]["source_type"], "github");
        assert!(node["event_wait"]["poll_interval_seconds"].is_null());
    }

    #[test]
    fn malformed_or_cyclic_nodes_do_not_reach_the_database() {
        for definition in [
            json!({"nodes":[null]}),
            json!({"advancement_policy":"ai"}),
            json!({"nodes":[
                {"id":"a","name":"First","depends_on":["b"]},{"id":"b","name":"Next","depends_on":["a"]}
            ]}),
        ] {
            assert_eq!(
                snapshot(&input(), Some(&definition))
                    .unwrap_err()
                    .status()
                    .as_u16(),
                422
            );
        }
    }
    #[test]
    fn coordinator_uses_profile_and_reports_missing_fields_in_order() {
        let mut config = profile_config(Some(Profile {
            id: "p".into(),
            device_id: Some("dev".into()),
            metadata: Some(Json(json!({"model":"model"}))),
        }));
        normalize_config(&mut config).unwrap();
        assert_eq!(config["runtime_profile_id"], "p");
        assert_eq!(config["workspace_binding"]["type"], "standalone");
        assert!(require_coordinator(&config).is_ok());
        assert!(require_coordinator(&Value::Null).is_ok());
        let err = require_coordinator(&profile_config(None)).unwrap_err();
        assert_eq!(
            err.body_json()["detail"]["missing_fields"],
            json!(["device", "model"])
        );
    }
}

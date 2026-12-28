// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Snapshot a robot's compiled configuration at initial assignment.
use super::{FastApiError, Profile, StatusCode, Value, json, normalize_config};
use crate::background_jobs::project::{agents, authority, profile};
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction, MysqlTransactionService};
use std::sync::Arc;

pub(crate) async fn robot_config(
    tx: &mut MysqlTransactionService,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    project: &str,
    agent_id: &str,
    actor: i32,
) -> MysqlResult<Result<Value, FastApiError>> {
    let agent = match authority::agent_on(&mut &mut *tx, project, agent_id, i64::from(actor), false)
        .await
    {
        Ok(agent) => agent,
        Err(error) => return dependency(error),
    };
    let config = match agents::compile(lookup, erp.as_ref(), &agent, agent.created_by_user_id).await
    {
        Ok(config) => config,
        Err(error) => return dependency(error),
    };
    let profile = if let Some(id) = config["default_runtime_profile_id"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        tx.fetch_optional("SELECT id, device_id, metadata FROM loop_items WHERE id=? AND resource_type='runtime_profile'",(id,)).await?
    } else {
        None
    };
    let binding = match profile::agent_workspace_binding(lookup.mysql, &agent).await {
        Ok(binding) => binding,
        Err(err) => match err.downcast::<MysqlError>() {
            Ok(err) => return Err(err),
            // An unresolved V2 binding is exposed as needs_rebind. It cannot be
            // attached to the execution snapshot until it is repaired.
            Err(_)
                if agent.metadata.0["workspace_binding"].is_object()
                    || agent.local_project_id > 0 =>
            {
                Value::Null
            }
            Err(err) => return dependency(err),
        },
    };
    Ok(snapshot(&agent.id, &config, profile, binding))
}

fn dependency(error: anyhow::Error) -> MysqlResult<Result<Value, FastApiError>> {
    let err = match error.downcast::<MysqlError>() {
        Ok(db) => return Err(db),
        Err(error) => error.to_string(),
    };
    if let Some(message) = err.strip_prefix("RUNNER_CONFIGURATION_REQUIRED: ") {
        return Ok(Err(FastApiError::json_body(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({
                "detail":{"error_code":"RUNNER_CONFIGURATION_REQUIRED","message":message}
            }),
        )));
    }
    let detail = match err.as_str() {
        "Agent is not enabled in this project" => "AI assignee is not active in this project",
        "Project not found" => return Ok(Err(FastApiError::not_found("Project not found"))),
        _ => &err,
    };
    Ok(Err(FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        detail,
    )))
}

fn snapshot(
    agent_id: &str,
    config: &Value,
    profile: Option<Profile>,
    binding: Value,
) -> Result<Value, FastApiError> {
    let device = profile
        .as_ref()
        .map(|p| json!(p.device_id))
        .unwrap_or_else(|| config["execution_device_id"].clone());
    let meta = profile
        .and_then(|p| p.metadata)
        .map(|v| v.0)
        .unwrap_or_default();
    let model_source = if authority::truthy(&meta["model"]) {
        &meta
    } else {
        config
    };
    let mut value = json!({
        "agent_id":agent_id,
        "runtime":config["runtime"],
        "runtime_profile_id":config["default_runtime_profile_id"],
        "execution_device_id":device,
        "model":model_source["model"],
        "model_type":model_source["model_type"],
        "model_options":model_source["model_options"].as_object().cloned().unwrap_or_default(),
        "system_prompt":config["system_prompt"].as_str().filter(|s|!s.is_empty()),
        "workspace_binding":binding
    });
    for field in [
        "runtime_permission_mode",
        "execution",
        "initial_goal",
        "initial_supervisor",
        "attachment_ids",
        "attachments",
        "project_plugins",
        "additional_context",
    ] {
        value[field] = if authority::truthy(&meta[field]) {
            &meta[field]
        } else {
            &config[field]
        }
        .clone();
    }
    for field in ["additional_skills", "mcp_servers", "ephemeral"] {
        value[field] = meta.get(field).unwrap_or(&config[field]).clone();
    }
    normalize_config(&mut value)?;
    Ok(value)
}

fn aliases(value: &mut Value, fields: &[(&str, &str)]) {
    if let Some(map) = value.as_object_mut() {
        for &(key, alias) in fields {
            if let Some(value) = map.remove(key) {
                map.insert(alias.to_string(), value);
            }
        }
    }
}

/// Convert stored snake_case metadata to the runtime request's nested aliases.
pub(crate) fn execution_context(config: &Value, subject: i64) -> Value {
    let mut context = config.clone();
    context["runtime_subject_user_id"] = json!(subject);
    context["runtime_source"] = json!(if authority::truthy(&config["runtime_profile_id"]) {
        "fixed_profile"
    } else {
        "issue_snapshot"
    });
    aliases(
        &mut context["workspace_binding"],
        &[
            ("project_id", "projectId"),
            ("device_workspace_id", "deviceWorkspaceId"),
            ("device_id", "deviceId"),
            ("runtime_project_key", "runtimeProjectKey"),
        ],
    );
    aliases(
        &mut context["initial_goal"],
        &[("token_budget", "tokenBudget")],
    );
    aliases(
        &mut context["initial_supervisor"],
        &[
            ("model_selection", "modelSelection"),
            ("supervisor_model_config", "modelConfig"),
            ("interval_seconds", "intervalSeconds"),
        ],
    );
    if let Some(selection) = context["initial_supervisor"].get_mut("modelSelection") {
        aliases(
            selection,
            &[("model_name", "modelName"), ("model_type", "modelType")],
        );
    }
    context
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_mysql::Json;
    #[test]
    fn runtime_profile_settings_override_agent_without_mixing_model_options() {
        let config = json!({"runtime":"codex","default_runtime_profile_id":"profile",
            "model":"agent","model_type":"runtime","model_options":{"effort":"high"},
            "execution_device_id":"agent-device","additional_skills":[{"name":"test"}]});
        let profile = Profile {
            id: "profile".into(),
            device_id: Some("runtime-device".into()),
            metadata: Some(Json(
                json!({"model":"pinned","additional_skills":[],"ephemeral":false}),
            )),
        };
        let value = snapshot(
            "agent",
            &config,
            Some(profile),
            json!({"type":"standalone"}),
        )
        .unwrap();
        assert_eq!(value["model"], "pinned");
        assert!(value["model_type"].is_null());
        assert_eq!(value["model_options"], json!({}));
        assert_eq!(value["execution_device_id"], "runtime-device");
        assert_eq!(value["additional_skills"], json!([]));
        assert_eq!(value["ephemeral"], false);
        assert_eq!(
            execution_context(&value, 4)["runtime_source"],
            "fixed_profile"
        );
    }

    #[test]
    fn runtime_context_keeps_workspace_identity_without_changing_issue_metadata() {
        let value = snapshot(
            "agent",
            &json!({"runtime":"acp","execution_device_id":"dev"}),
            None,
            json!({"type":"device_project","deviceId":"dev","runtimeProjectKey":"key"}),
        )
        .unwrap();
        let context = execution_context(&value, 7);
        assert_eq!(context["runtime_source"], "issue_snapshot");
        assert_eq!(context["runtime_subject_user_id"], 7);
        assert_eq!(context["workspace_binding"]["runtimeProjectKey"], "key");
        assert_eq!(value["workspace_binding"]["runtime_project_key"], "key");
    }
}

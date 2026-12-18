// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Check runner grants and normalize the workspace binding before persisting it.
use super::*;
use crate::loop_item_executions::{
    runner_annotation::{device_candidates, device_grants},
    runner_eligibility::supports_model,
};
use wegent_device_identity::{DeviceKindRow, runtime_device_id};
use wegent_python_compat::py_set_order::SetOrder;

fn routing(code: &str, message: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({"detail":{"error_code":code,"message":message}}),
    )
}
pub(super) async fn validate_policies(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    meta: &Value,
    runtime: &Value,
) -> Result<(), FastApiError> {
    let policy = &meta["execution_policy"];
    let model_policy = &meta["model_policy"];
    if policy.is_null() && model_policy.is_null() {
        return Ok(());
    }
    if policy.is_null() || model_policy.is_null() {
        return Err(routing(
            "RUNNER_CONFIGURATION_REQUIRED",
            "Configure both environment and model policies",
        ));
    }
    if native_shell(runtime).is_none() {
        return Err(routing(
            "RUNNER_RUNTIME_MISMATCH",
            "Runner policies require a native executor",
        ));
    }
    let authorized = if let Some(wk) = scope.workspace_id {
        let workspace = device_grants(mysql, "workspace", &wk.to_string())
            .await
            .map_err(internal_error)?;
        let project = device_grants(mysql, "project", &scope.project_id.to_string())
            .await
            .map_err(internal_error)?;
        workspace.intersection(&project)
    } else {
        SetOrder::new()
    };
    let candidates = device_candidates(mysql, &authorized, policy, scope.user.id, true)
        .await
        .map_err(internal_error)?;
    let fixed = policy["mode"] == "fixed";
    if fixed && candidates.is_empty() {
        return Err(routing(
            "RUNNER_ENVIRONMENT_UNAVAILABLE",
            "The selected environment is not authorized",
        ));
    }
    if model_policy["mode"] != "fixed" {
        return Ok(());
    }
    let model = &model_policy["model"];
    if model["runtime"] != *runtime {
        return Err(routing(
            "RUNNER_RUNTIME_MISMATCH",
            "The selected model does not support the executor",
        ));
    }
    if model["source"] == "cloud" {
        scope
            .state
            .cloud_models
            .require_cloud_model(scope.user.id, model, Some(scope.user), None)
            .await
            .map_err(|e| match e {
                crate::CloudModelDenial::Denied => {
                    routing("RUNNER_MODEL_UNAVAILABLE", "Cloud model is unavailable")
                }
                crate::CloudModelDenial::Internal(_) => FastApiError::internal(),
            })?;
        if !fixed {
            return Ok(());
        }
    }
    if (model["source"] == "native" || model["runtime"] == "acp") && !fixed {
        return Err(routing(
            "RUNNER_MODEL_UNAVAILABLE",
            "Local models require a fixed environment",
        ));
    }
    if !candidates.iter().any(|v| supports_model(v, model)) {
        return Err(routing(
            "RUNNER_MODEL_UNAVAILABLE",
            "No authorized environment supports the selected model; select another model",
        ));
    }
    Ok(())
}

pub(super) async fn apply(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    input: &Input,
    agent: &mut AgentRow,
    meta: &mut Value,
) -> Result<(), FastApiError> {
    let owner = agent
        .created_by_user_id
        .filter(|id| *id != 0)
        .unwrap_or(scope.user.id);
    if let Some(profile) = input.default_runtime_profile_id.as_deref()
        && (input.version.is_some() || meta["runtime"] != "wegent" && !profile.is_empty())
    {
        let owned: Option<brz_mysql::MysqlRow> = mysql
            .fetch_optional(
                format!(
                    "SELECT 1 FROM loop_items WHERE loop_items.id = {} AND \
            loop_items.user_id = {owner} AND (loop_items.deleted_at IS NULL OR \
            loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND \
            loop_items.resource_type IN ('runtime_profile')",
                    quote(profile)
                ),
                (),
            )
            .await
            .map_err(internal_error)?;
        if owned.is_none() {
            return Err(FastApiError::not_found("Runtime profile not found"));
        }
    }
    if meta["runtime"] == "wegent" {
        return Ok(());
    }
    if input.fields.contains("execution_device_id") {
        agent.device_id = input.execution_device_id.clone();
    }
    let device = agent.device_id.as_deref().unwrap_or_default();
    if !device.is_empty() {
        let rows: Vec<DeviceKindRow> = mysql
            .fetch_all(
                format!(
                    "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.json AS kinds_json FROM kinds INNER JOIN resource_members ON kinds.id = \
            resource_members.resource_id WHERE resource_members.resource_type = 'Device' AND \
            resource_members.entity_type = 'project' AND resource_members.entity_id = '{}' AND \
            resource_members.status = 'approved' AND kinds.kind = 'Device' AND kinds.is_active \
            IS true",
                    scope.project_id
                ),
                (),
            )
            .await
            .map_err(internal_error)?;
        if !rows.iter().any(|row| runtime_device_id(row) == device) {
            return Err(unprocessable(
                "Execution environment is not configured in this Project",
            ));
        }
    }
    let raw = if input.fields.contains("workspace_binding")
        && (input.version.is_some() || input.workspace_binding.is_some())
    {
        input
            .workspace_binding
            .clone()
            .unwrap_or_else(|| json!({"type":"standalone"}))
    } else if input.fields.contains("local_project_id") {
        Value::Null
    } else {
        meta["workspace_binding"].clone()
    };
    let local = if input.fields.contains("local_project_id") {
        input.local_project_id
    } else {
        agent.local_project_id
    };
    let binding = normalize(
        mysql,
        owner,
        device,
        meta["execution_environment"] == "cloud",
        &raw,
        local,
    )
    .await?;
    agent.local_project_id = binding["projectId"]
        .as_i64()
        .and_then(|id| i32::try_from(id).ok());
    meta["workspace_binding"] = binding;
    Ok(())
}

fn value<'a>(doc: &'a Value, alias: &str, name: &str) -> &'a Value {
    doc.get(alias).unwrap_or(&doc[name])
}
async fn normalize(
    mysql: &impl Mysql,
    owner: i32,
    device: &str,
    cloud: bool,
    raw: &Value,
    legacy: Option<i32>,
) -> Result<Value, FastApiError> {
    let kind = raw["type"].as_str();
    let project = value(raw, "projectId", "project_id").as_i64();
    let mapping = value(raw, "deviceWorkspaceId", "device_workspace_id").as_i64();
    let bound_device = value(raw, "deviceId", "device_id").as_str();
    let key = value(raw, "runtimeProjectKey", "runtime_project_key").as_str();
    if kind == Some("standalone") {
        if project.is_some() || mapping.is_some() || bound_device.is_some() || key.is_some() {
            return Err(unprocessable(
                "standalone binding cannot include workspace identity",
            ));
        }
        return Ok(json!({"type":"standalone"}));
    }
    if bound_device.is_some_and(|d| d != device) {
        return Err(unprocessable(
            "Workspace binding does not belong to the execution device",
        ));
    }
    if kind == Some("device_project") {
        if project.is_some() || mapping.is_some() {
            return Err(unprocessable(
                "device_project binding cannot include Backend project identity",
            ));
        }
        if !bound_device.is_some_and(|d| !d.is_empty()) || !key.is_some_and(|k| !k.is_empty()) {
            return Err(unprocessable(
                "device_project binding requires deviceId and runtimeProjectKey",
            ));
        }
        return Ok(json!({"type":"device_project","deviceId":device,"runtimeProjectKey":key}));
    }
    let id = if raw.is_null() {
        let Some(local) = legacy.filter(|n| *n > 0) else {
            return Ok(json!({"type":"standalone"}));
        };
        i64::from(local)
    } else {
        if kind != Some("backend_project") || key.is_some() {
            return Err(unprocessable("Invalid workspace binding"));
        }
        project
            .filter(|p| *p > 0)
            .ok_or_else(|| unprocessable("backend_project binding requires projectId"))?
    };
    let project: Option<(i64,)> = mysql
        .fetch_optional(
            format!(
                "SELECT id FROM projects WHERE id={id} AND user_id={owner} AND \
        client_origin='wework' AND is_active=true LIMIT 1"
            ),
            (),
        )
        .await
        .map_err(internal_error)?;
    if project.is_none() {
        return Err(unprocessable("Bound project not found"));
    }
    let mut out = json!({"type":"backend_project","projectId":id});
    if !device.is_empty() || raw.is_null() {
        out["deviceId"] = json!(device);
    }
    if mapping.is_some() || cloud {
        let predicate = mapping.map_or_else(String::new, |n| format!("kinds.id = {n} AND "));
        #[derive(FromMysqlRow)]
        struct Workspace {
            id: i64,
            json: Json<Value>,
        }
        let rows: Vec<Workspace> = mysql
            .fetch_all(
                format!(
                    "SELECT kinds.id, kinds.json FROM kinds WHERE {predicate}kinds.user_id = {owner} AND \
            kinds.kind = 'DeviceWorkspace' AND kinds.namespace = 'runtime-work' AND \
            kinds.is_active ORDER BY kinds.updated_at DESC, kinds.id DESC"
                ),
                (),
            )
            .await
            .map_err(internal_error)?;
        let chosen = if mapping.is_some() {
            let row = rows
                .first()
                .ok_or_else(|| unprocessable("Device workspace not found"))?;
            let spec = &row.json.0["spec"];
            if spec["projectId"] != id {
                return Err(unprocessable(
                    "Device workspace does not belong to the bound project",
                ));
            }
            if spec["deviceId"] != device {
                return Err(unprocessable(
                    "Device workspace does not belong to the execution device",
                ));
            }
            row.id
        } else if raw.is_null() {
            let mut matching = rows.iter().filter(|row| {
                row.json.0["spec"]["projectId"] == id && row.json.0["spec"]["deviceId"] == device
            });
            match (matching.next(), matching.next()) {
                (Some(row), None) => row.id,
                _ => {
                    return Err(unprocessable(
                        "Historical project binding is ambiguous; select an exact workspace",
                    ));
                }
            }
        } else {
            return Err(unprocessable(
                "Cloud robot workspace binding requires deviceWorkspaceId",
            ));
        };
        out["deviceWorkspaceId"] = json!(chosen);
    }
    Ok(out)
}

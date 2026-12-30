// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn upsert_local_project(&self, payload: Value) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let name = string_field(&payload, "name")
            .ok_or_else(|| AppIpcError::new("bad_request", "name is required"))?;
        let roots = payload
            .get("roots")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|root| !root.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if roots.is_empty() {
            return Err(AppIpcError::new(
                "bad_request",
                "roots must contain at least one workspace path",
            ));
        }
        let mut canonical_roots = Vec::with_capacity(roots.len());
        for root in &roots {
            let canonical = fs::canonicalize(root).map_err(|_| {
                AppIpcError::new(
                    "bad_request",
                    format!("workspace root does not exist: {root}"),
                )
            })?;
            if !canonical.is_dir() {
                return Err(AppIpcError::new(
                    "bad_request",
                    format!("workspace root is not a directory: {root}"),
                ));
            }
            canonical_roots.push(canonical);
        }
        let default_project_space = payload
            .get("defaultProjectSpace")
            .or_else(|| payload.get("default_project_space"))
            .cloned();
        let ai_settings = payload
            .get("aiSettings")
            .or_else(|| payload.get("ai_settings"))
            .cloned();
        let project = upsert_codex_global_local_project(
            &project_key,
            &name,
            &roots,
            default_project_space,
            ai_settings,
            payload.get("expectedProject"),
        )
        .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Ok(mut opened_roots) = self.opened_workspace_roots.lock() {
            opened_roots.extend(canonical_roots);
        }
        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "deviceId": self.device_id,
                "projectKey": project.key,
                "name": project.name,
                "roots": project.roots,
                "defaultProjectSpace": project.default_project_space,
                "aiSettings": project.ai_settings,
            }),
        ))
    }

    pub(super) async fn open_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let label = string_field(&payload, "label").or_else(|| string_field(&payload, "name"));
        let canonical = fs::canonicalize(&workspace_path).ok();
        let project = open_codex_global_project(&workspace_path, label.as_deref())
            .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Some(canonical) = canonical {
            if let Ok(mut roots) = self.opened_workspace_roots.lock() {
                roots.insert(canonical);
            }
        }

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": project.workspace_path,
            }),
        ))
    }

    pub(super) async fn rename_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let label = string_field(&payload, "label")
            .or_else(|| string_field(&payload, "name"))
            .ok_or_else(|| AppIpcError::new("bad_request", "label is required"))?;
        let project_key =
            string_field(&payload, "projectKey").or_else(|| string_field(&payload, "project_key"));
        let project = rename_codex_global_project(project_key.as_deref(), &workspace_path, &label)
            .map_err(|error| AppIpcError::new("project_state_error", error))?;

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": project.workspace_path,
            }),
        ))
    }

    pub(super) async fn remove_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let project_key =
            string_field(&payload, "projectKey").or_else(|| string_field(&payload, "project_key"));
        let workspace_path = remove_codex_global_project(project_key.as_deref(), &workspace_path)
            .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Ok(canonical) = fs::canonicalize(&workspace_path) {
            if let Ok(mut roots) = self.opened_workspace_roots.lock() {
                roots.remove(&canonical);
            }
        }

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": workspace_path,
            }),
        ))
    }
}

fn project_response(request: &Value, mut response: Value) -> Value {
    // Older clients sent a Codex discriminator and expect it back.
    if request["runtime"]
        .as_str()
        .is_some_and(|runtime| is_codex_runtime(runtime.trim()))
    {
        response["runtime"] = json!("codex");
    }
    response
}

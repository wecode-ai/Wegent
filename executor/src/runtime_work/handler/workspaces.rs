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

    pub(super) async fn directories_home(&self) -> Result<Value, AppIpcError> {
        let path = crate::local::command::configured_home_dir()
            .or_else(dirs::home_dir)
            .ok_or_else(|| {
                AppIpcError::new(
                    "home_directory_unavailable",
                    "Home directory is unavailable",
                )
            })?;
        Ok(json!({
            "success": true,
            "path": path.to_string_lossy().to_string(),
        }))
    }

    pub(super) async fn directories_workspace_root(&self) -> Result<Value, AppIpcError> {
        let path = resolve_project_workspace_root().ok_or_else(|| {
            AppIpcError::new(
                "workspace_root_unavailable",
                "Project workspace root is unavailable",
            )
        })?;
        Ok(json!({
            "success": true,
            "path": path.to_string_lossy().to_string(),
        }))
    }

    pub(super) async fn directories_list(&self, payload: Value) -> Result<Value, AppIpcError> {
        let raw_path = string_field(&payload, "path")
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let dir_path = validate_directory_path(&raw_path)?;
        let entries = tokio::task::spawn_blocking(move || list_subdirectories(&dir_path))
            .await
            .map_err(|error| AppIpcError::new("internal_error", error.to_string()))??;
        Ok(json!({
            "success": true,
            "path": raw_path,
            "directories": entries,
        }))
    }

    pub(super) async fn directories_create(&self, payload: Value) -> Result<Value, AppIpcError> {
        let raw_path = string_field(&payload, "path")
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let dir_path = validate_directory_path(&raw_path)?;
        tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&dir_path).map_err(|error| {
                AppIpcError::new(
                    "directory_create_failed",
                    format!("Failed to create directory: {error}"),
                )
            })
        })
        .await
        .map_err(|error| AppIpcError::new("internal_error", error.to_string()))??;
        Ok(json!({
            "success": true,
            "created": true,
            "path": raw_path,
        }))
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

fn resolve_project_workspace_root() -> Option<PathBuf> {
    if let Ok(configured) = std::env::var("WEGENT_EXECUTOR_PROJECTS_DIR") {
        let trimmed = configured.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let base = std::env::var("WECODE_HOME")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            crate::local::command::configured_home_dir()
                .or_else(dirs::home_dir)
                .map(|home| home.join(".wecode"))
        })?;
    Some(
        base.join("wegent-executor")
            .join("workspace")
            .join("projects"),
    )
}

fn validate_directory_path(raw: &str) -> Result<PathBuf, AppIpcError> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(AppIpcError::new(
            "bad_request",
            "Directory path must be absolute",
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(AppIpcError::new(
            "bad_request",
            "Directory path must not contain parent traversal segments",
        ));
    }
    Ok(path.to_path_buf())
}

fn list_subdirectories(dir: &Path) -> Result<Vec<String>, AppIpcError> {
    let entries = fs::read_dir(dir).map_err(|error| {
        AppIpcError::new(
            "directory_read_failed",
            format!("Failed to list directories: {error}"),
        )
    })?;
    let mut names = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == "." || name == ".." {
            continue;
        }
        let is_dir = entry
            .file_type()
            .ok()
            .map(|ft| {
                if ft.is_dir() {
                    true
                } else if ft.is_symlink() {
                    fs::metadata(entry.path()).is_ok_and(|meta| meta.is_dir())
                } else {
                    false
                }
            })
            .unwrap_or(false);
        if is_dir {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_helpers_validate_list_and_create_subdirectories() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("alpha");
        let hidden = root.path().join(".hidden");
        fs::create_dir(&nested).unwrap();
        fs::create_dir(&hidden).unwrap();
        fs::write(root.path().join("file.txt"), b"hi").unwrap();

        let listed = list_subdirectories(root.path()).unwrap();
        assert_eq!(listed, vec![".hidden", "alpha"]);

        assert!(validate_directory_path("relative/path").is_err());
        assert!(validate_directory_path("/tmp/../etc").is_err());
        assert!(validate_directory_path(nested.to_str().unwrap()).is_ok());
    }
}

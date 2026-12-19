//! Device-local connection plugins are hosted by the managed Wework plugin runtime.
use super::*;

mod temporary_package;
use crate::local::plugin_import::PluginAccountScope;

impl RuntimeWorkRpcHandler {
    pub(super) async fn account_connection_packages(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        use crate::local::{
            plugin_import::PluginAccountScope, plugin_recovery::default_plugin_store,
        };

        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(json!({"items":[],"accountKey":"local"}));
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return Ok(json!({"items":[],"accountKey":"local"}));
        };
        if let Some(bound_owner) = payload.get("ownerId") {
            if bound_owner.as_i64() != Some(owner) {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Connection service account changed",
                ));
            }
        }
        let scope = PluginAccountScope::new(connection.backend_url, owner)
            .map_err(|error| AppIpcError::new("permission_denied", error))?;
        use sha2::{Digest, Sha256};
        let account_key = format!(
            "{:x}",
            Sha256::digest(json!([scope.backend_url, scope.user_id]).to_string())
        );
        if payload["accountOnly"] == true {
            return Ok(json!({"accountKey":account_key}));
        }
        tokio::task::spawn_blocking(move || {
            let package = match (payload.get("key"), payload.get("checksum")) {
                (None, None) => None,
                (Some(Value::String(key)), Some(Value::String(checksum))) => {
                    Some((key.as_str(), checksum.as_str()))
                }
                _ => {
                    return Err(AppIpcError::new(
                        "invalid_payload",
                        "Invalid connection package identity",
                    ))
                }
            };
            let store = default_plugin_store();
            let result = if payload["authorizeOnly"] == true {
                let (key, checksum) = package.ok_or_else(|| {
                    AppIpcError::new(
                        "invalid_payload",
                        "Connection authorization requires an identity",
                    )
                })?;
                store.authorize_account_connection_package(&scope, key, checksum)
            } else {
                store.account_connection_packages(&scope, package)
            };
            result
                .map(|mut result| {
                    result["accountKey"] = json!(account_key);
                    result
                })
                .map_err(|error| {
                    AppIpcError::new("connection_package_unavailable", error.to_string())
                })
        })
        .await
        .map_err(|error| AppIpcError::new("connection_package_unavailable", error.to_string()))?
    }

    pub(super) fn configure_connection_host(&self, payload: Value) -> Result<Value, AppIpcError> {
        let poll = payload["poll"] == true;
        super::super::connection_host::configure(payload)?;
        if poll {
            self.schedule_connection_subscribers();
        }
        Ok(json!({"success": true}))
    }

    pub(super) async fn connection_call(
        &self,
        method: &str,
        provider: Option<&str>,
        input: Value,
    ) -> Result<Value, AppIpcError> {
        super::super::connection_host::call(method, provider, input).await
    }

    pub(super) async fn start_temporary_connection(
        &self,
        task_id: &str,
        workspace_path: &str,
        path: &str,
        scope: &str,
    ) -> Result<Value, AppIpcError> {
        let source = resolve_temporary_connection_source(workspace_path, path).await?;
        if self.cloud_connection_observations.load(Ordering::Acquire) {
            let (root, owner) = self.temporary_connection_store()?;
            let task = task_id.to_owned();
            let scope = scope.to_owned();
            return tokio::task::spawn_blocking(move || {
                temporary_package::stage(&root, &source, owner, &task, &scope)
            })
            .await
            .map_err(|error| {
                AppIpcError::new("connection_package_unavailable", error.to_string())
            })?;
        }
        crate::runtime_work::connection_host::call_scoped(
            "stageTemporary",
            None,
            json!({"source":source}),
            Some(scope),
        )
        .await
    }

    fn temporary_connection_store(&self) -> Result<(PathBuf, PluginAccountScope), AppIpcError> {
        if !self.cloud_connection_observations.load(Ordering::Acquire) {
            return Err(AppIpcError::new(
                "permission_denied",
                "A remote Runtime is required",
            ));
        }
        let connection = self.require_runtime_connection()?;
        let user = Self::local_connection_user(&connection)?;
        let scope = PluginAccountScope::new(connection.backend_url, user)
            .map_err(|error| AppIpcError::new("permission_denied", error))?;
        let root = self
            .task_store_path
            .parent()
            .ok_or_else(|| {
                AppIpcError::new(
                    "connection_package_unavailable",
                    "Runtime data path is unavailable",
                )
            })?
            .join("connection-packages");
        Ok((root, scope))
    }

    pub(super) async fn approved_temporary_connections(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let (root, owner) = self.temporary_connection_store()?;
        if payload["ownerId"].as_i64() != Some(owner.user_id) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Connection service account changed",
            ));
        }
        tokio::task::spawn_blocking(move || temporary_package::approved(&root, &owner, &payload))
            .await
            .map_err(|error| {
                AppIpcError::new("connection_package_unavailable", error.to_string())
            })?
    }

    pub(super) async fn resolve_temporary_connection_approval(
        &self,
        authenticated_owner: Option<i64>,
        payload: Value,
        decide: bool,
    ) -> Result<Value, AppIpcError> {
        let (root, owner) = self.temporary_connection_store()?;
        if authenticated_owner != Some(owner.user_id) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Connection approval requires the owner",
            ));
        }
        let missing_task = || {
            AppIpcError::new(
                "connection_approval_unavailable",
                "Conversation unavailable",
            )
        };
        let task_id = payload["taskId"]
            .as_str()
            .filter(|task| {
                self.local_task_link(task)
                    .is_some_and(|task| task.status != "archived")
            })
            .ok_or_else(missing_task)?
            .to_owned();
        if !decide {
            return temporary_package::pending(&root, &owner, &task_id);
        }
        let (scope, result) = tokio::task::spawn_blocking(move || {
            temporary_package::resolve(&root, &owner, &task_id, &payload)
        })
        .await
        .map_err(|error| AppIpcError::new("connection_package_unavailable", error.to_string()))??;
        if result["status"] == "approved" {
            return crate::runtime_work::connection_host::call_scoped(
                "activateApprovedTemporary",
                None,
                result,
                Some(&scope),
            )
            .await;
        }
        Ok(result)
    }
}

async fn resolve_temporary_connection_source(
    workspace_path: &str,
    path: &str,
) -> Result<PathBuf, AppIpcError> {
    let invalid_package = |message: &str| AppIpcError::new("invalid_connection_package", message);
    let workspace = tokio::fs::canonicalize(workspace_path)
        .await
        .map_err(|_| invalid_package("Task workspace is unavailable"))?;
    let relative = std::path::Path::new(path);
    if relative.is_absolute() {
        return Err(invalid_package(
            "Use a package directory relative to the task workspace",
        ));
    }
    let source = tokio::fs::canonicalize(workspace.join(relative))
        .await
        .map_err(|_| invalid_package("Connection package directory is unavailable"))?;
    if source == workspace || !source.starts_with(&workspace) || !source.is_dir() {
        return Err(invalid_package(
            "Connection package must be inside the task workspace",
        ));
    }
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stand_in_connection_callback_cannot_redirect_credentials_to_remote_hosts() {
        for address in [
            "https://example.com",
            "http://localhost:123",
            "http://127.0.0.1:123/other",
        ] {
            assert!(super::super::super::connection_host::validate_host(
                &json!({"url":address,"token":"a".repeat(64)})
            )
            .is_err());
        }
        assert!(super::super::super::connection_host::validate_host(
            &json!({"url":"http://127.0.0.1:123/wework/connections/v1/rpc","token":"a".repeat(64)})
        )
        .is_ok());
    }
}

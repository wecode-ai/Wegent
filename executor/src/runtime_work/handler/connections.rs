//! Device-local connection plugins are hosted by the managed Wework plugin runtime.
use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) async fn account_connection_packages(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        use crate::local::{
            plugin_import::PluginAccountScope, plugin_recovery::default_plugin_store,
        };

        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(json!({"items":[]}));
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return Ok(json!({"items":[]}));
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
            default_plugin_store()
                .account_connection_packages(&scope, package)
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
}

pub(super) async fn start_temporary_connection(
    workspace_path: &str,
    path: &str,
    scope: &str,
) -> Result<Value, AppIpcError> {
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
    crate::runtime_work::connection_host::call_scoped(
        "stageTemporary",
        None,
        json!({"source":source}),
        Some(scope),
    )
    .await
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

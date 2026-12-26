//! Device-local connection plugins are hosted by the managed Wework plugin runtime.
use super::*;

mod temporary_package;
use crate::local::plugin_import::PluginAccountScope;

fn account_bundle_fingerprint(
    scope: &PluginAccountScope,
    listed: &Value,
) -> super::super::connection_host::AccountBundleFingerprint {
    let mut pairs: Vec<(String, String)> = listed["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some((
                item["key"].as_str()?.to_owned(),
                item["checksum"].as_str()?.to_owned(),
            ))
        })
        .collect();
    pairs.sort();
    (scope.clone(), pairs)
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn account_connection_packages(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        use crate::local::{
            plugin_import::PluginAccountScope, plugin_recovery::default_plugin_store,
        };

        let account_gen = super::super::connection_host::account_generation();
        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(json!({"items":[],"accountKey":"local"}));
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return Ok(json!({"items":[],"accountKey":"local"}));
        };
        if let Some(bound_owner) = payload.get("ownerId").filter(|value| !value.is_null()) {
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
        let result = tokio::task::spawn_blocking(move || {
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
                let listed = store.account_connection_packages(&scope, package);
                if package.is_none() {
                    if let Ok(ref value) = listed {
                        let fp = account_bundle_fingerprint(&scope, value);
                        if !super::super::connection_host::has_account_bundle_fingerprint(
                            account_gen,
                            &fp,
                        ) {
                            let (manifests, complete) =
                                load_account_bundle_manifests(&store, &scope, value);
                            super::super::connection_host::set_account_bundle_manifests_if_generation(
                                account_gen,
                                manifests,
                                complete.then_some(fp),
                            );
                        }
                    }
                }
                listed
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
        .map_err(|error| AppIpcError::new("connection_package_unavailable", error.to_string()))?;
        result
    }

    pub(super) async fn managed_connection_packages(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        use super::super::managed_connection_packages as managed;

        let account_gen = super::super::connection_host::account_generation();
        let Some(connection) = self.backend_connection_snapshot()? else {
            return Ok(if payload["accountOnly"] == true {
                json!({"accountKey": "local"})
            } else {
                json!({"accountKey": "local", "revision": Value::Null, "items": []})
            });
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return Ok(if payload["accountOnly"] == true {
                json!({"accountKey": "local"})
            } else {
                json!({"accountKey": "local", "revision": Value::Null, "items": []})
            });
        };
        if let Some(bound_owner) = payload.get("ownerId").filter(|value| !value.is_null()) {
            if bound_owner.as_i64() != Some(owner) {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "Connection service account changed",
                ));
            }
        }
        let scope = PluginAccountScope::new(connection.backend_url.clone(), owner)
            .map_err(|error| AppIpcError::new("permission_denied", error))?;
        let account_key = managed::account_hash(&scope);
        if payload["accountOnly"] == true {
            return Ok(json!({"accountKey": account_key}));
        }

        let package = match (payload.get("key"), payload.get("checksum")) {
            (None, None) => None,
            (Some(Value::String(key)), Some(Value::String(checksum))) => {
                Some((key.clone(), checksum.clone()))
            }
            _ => {
                return Err(AppIpcError::new(
                    "invalid_payload",
                    "Invalid managed connection package identity",
                ))
            }
        };
        let authorize_only = payload["authorizeOnly"] == true;
        let base_dir = managed::default_base_dir();
        let should_sync = !authorize_only && package.is_none();
        if should_sync {
            let force = payload["refresh"] == true;
            if let Err(error) =
                managed::sync_with_backend(&base_dir, &connection, &scope, force).await
            {
                log_executor_event(
                    "Managed connection packages sync deferred",
                    &[("error", error)],
                );
            }
        }

        tokio::task::spawn_blocking(move || {
            if authorize_only {
                let (key, checksum) = package.ok_or_else(|| {
                    AppIpcError::new(
                        "invalid_payload",
                        "Managed package authorization requires an identity",
                    )
                })?;
                let authorized = managed::is_package_authorized(&base_dir, &scope, &key, &checksum);
                return Ok(json!({
                    "accountKey": account_key,
                    "authorized": authorized
                }));
            }
            if let Some((key, checksum)) = package {
                let root = managed::resolve_package_root(&base_dir, &scope, &key, &checksum)?;
                return Ok(json!({
                    "accountKey": account_key,
                    "root": root
                }));
            }
            let manifests = managed::load_verified_manifests_cached(&base_dir, &scope);
            super::super::connection_host::publish_managed_manifests_if_generation(
                account_gen,
                Some(managed::account_dir(&base_dir, &scope)),
                manifests,
            );
            let state = managed::load_state(&managed::account_dir(&base_dir, &scope))
                .ok()
                .flatten()
                .unwrap_or_default();
            let items: Vec<Value> = state
                .items
                .into_iter()
                .map(|item| {
                    json!({
                        "key": item.key,
                        "checksum": item.checksum,
                        "version": item.version,
                    })
                })
                .collect();
            Ok(json!({
                "accountKey": account_key,
                "revision": state.revision,
                "items": items
            }))
        })
        .await
        .map_err(|error| AppIpcError::new("connection_package_unavailable", error.to_string()))?
    }

    pub(super) fn trigger_managed_connection_packages_sync(&self, force: bool) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let account_gen = super::super::connection_host::account_generation();
        let Ok(Some(connection)) = self.backend_connection_snapshot() else {
            return;
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return;
        };
        let Ok(scope) = PluginAccountScope::new(connection.backend_url.clone(), owner) else {
            return;
        };
        let base_dir = super::super::managed_connection_packages::default_base_dir();
        if !force
            && super::super::managed_connection_packages::has_fresh_sync(
                &base_dir,
                &scope,
                account_gen,
            )
        {
            return;
        }
        runtime.spawn(async move {
            if let Err(error) = super::super::managed_connection_packages::sync_with_backend(
                &base_dir,
                &connection,
                &scope,
                force,
            )
            .await
            {
                log_executor_event(
                    "Background managed connection packages sync deferred",
                    &[("error", error)],
                );
            }
            let _ = tokio::task::spawn_blocking(move || {
                let manifests =
                    super::super::managed_connection_packages::load_verified_manifests_cached(
                        &base_dir, &scope,
                    );
                super::super::connection_host::publish_managed_manifests_if_generation(
                    account_gen,
                    Some(super::super::managed_connection_packages::account_dir(
                        &base_dir, &scope,
                    )),
                    manifests,
                );
            })
            .await;
        });
    }

    fn heartbeat_package_state(&self) -> (String, Option<Option<String>>) {
        use super::super::managed_connection_packages as managed;

        let Ok(Some(connection)) = self.backend_connection_snapshot() else {
            return ("local".to_owned(), Some(None));
        };
        let Some(owner) = connection.authenticated_user_id.filter(|id| *id > 0) else {
            return ("local".to_owned(), Some(None));
        };
        let Ok(scope) = PluginAccountScope::new(connection.backend_url, owner) else {
            return ("local".to_owned(), Some(None));
        };
        let account_key = managed::account_hash(&scope);
        let base_dir = managed::default_base_dir();
        let managed_revision = managed::cached_revision(&base_dir, &scope);
        (account_key, managed_revision)
    }

    pub(super) fn configure_connection_host(&self, payload: Value) -> Result<Value, AppIpcError> {
        let poll = payload["poll"] == true;
        super::super::connection_host::configure(payload)?;
        self.trigger_managed_connection_packages_sync(false);
        if poll {
            self.schedule_connection_subscribers();
        }
        let (account_key, managed_revision) = self.heartbeat_package_state();
        let mut response = json!({
            "success": true,
            "accountKey": account_key,
        });
        if let Some(revision) = managed_revision {
            response["managedRevision"] = json!(revision);
        }
        Ok(response)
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
        let account_gen = super::super::connection_host::account_generation();
        let (root, owner) = self.temporary_connection_store()?;
        if payload["ownerId"].as_i64() != Some(owner.user_id) {
            return Err(AppIpcError::new(
                "permission_denied",
                "Connection service account changed",
            ));
        }
        tokio::task::spawn_blocking(move || {
            let result = temporary_package::approved(&root, &owner, &payload)?;
            let manifests = temporary_package::load_all_approved_manifests(&root, &owner);
            super::super::connection_host::set_temporary_manifests_if_generation(
                account_gen,
                manifests,
            );
            Ok(result)
        })
        .await
        .map_err(|error| AppIpcError::new("connection_package_unavailable", error.to_string()))?
    }

    pub(super) async fn resolve_temporary_connection_approval(
        &self,
        authenticated_owner: Option<i64>,
        payload: Value,
        decide: bool,
    ) -> Result<Value, AppIpcError> {
        let account_gen = super::super::connection_host::account_generation();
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
            let resolved = temporary_package::resolve(&root, &owner, &task_id, &payload)?;
            if resolved.1["status"] == "approved" {
                let manifests = temporary_package::load_all_approved_manifests(&root, &owner);
                super::super::connection_host::set_temporary_manifests_if_generation(
                    account_gen,
                    manifests,
                );
            }
            Ok::<_, AppIpcError>(resolved)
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

fn load_account_bundle_manifests(
    store: &crate::local::capabilities::GlobalCapabilityStore,
    scope: &PluginAccountScope,
    listed: &Value,
) -> (Vec<Value>, bool) {
    let mut manifests = Vec::new();
    let mut complete = true;
    for item in listed["items"].as_array().into_iter().flatten() {
        let (Some(key), Some(checksum)) = (item["key"].as_str(), item["checksum"].as_str()) else {
            complete = false;
            continue;
        };
        let Ok(resolved) = store.account_connection_packages(scope, Some((key, checksum))) else {
            complete = false;
            continue;
        };
        let Some(root) = resolved["root"].as_str() else {
            complete = false;
            continue;
        };
        let manifest_path = Path::new(root).join("package.json");
        let Ok(meta) = fs::symlink_metadata(&manifest_path) else {
            complete = false;
            continue;
        };
        if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
            complete = false;
            continue;
        }
        match fs::read(&manifest_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        {
            Some(manifest) => manifests.push(manifest),
            None => complete = false,
        }
    }
    (manifests, complete)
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

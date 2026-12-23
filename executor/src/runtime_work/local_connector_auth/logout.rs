//! Account revocation must fence synchronization before local credentials are removed.

use super::{
    normalize_status_response, resolve_auth_tool, run_plugin_command_with_context, LocalAuthSpec,
    DEFAULT_COMMAND_TIMEOUT_SECONDS,
};
use std::future::Future;

use serde_json::{json, Value};

use crate::local::app_ipc::AppIpcError;
use crate::plugin_account_auth::{authorization::Profile, AuthError};
use std::path::Path;

fn ipc(error: AuthError) -> AppIpcError {
    AppIpcError::new(error.0, error.0)
}

pub(super) async fn profile(spec: &LocalAuthSpec, login: bool) -> Result<Profile, AppIpcError> {
    Profile::acquire(&spec.connector_slug, login)
        .await
        .map_err(ipc)
}

pub(super) async fn login_profile(
    spec: &super::LocalAuthSpec,
) -> Result<Option<Profile>, AppIpcError> {
    if !spec.account_auth {
        return Ok(None);
    }
    profile(spec, true).await.map(Some)
}

pub(crate) async fn retry_logout(
    root: &Path,
    slug: &str,
    scope: &super::AuthorizationScope,
) -> Result<(), AuthError> {
    let unavailable = AuthError("plugin_auth_source_unavailable");
    let _operation = super::QrAuthOperation::begin(root).map_err(|_| unavailable)?;
    let spec = super::load_local_auth_spec(root, Some(slug)).map_err(|_| unavailable)?;
    scope.ensure_current()?;
    let result = super::logout_local(root, &spec)
        .await
        .map_err(|_| unavailable)?;
    if result["status"] != "ok" {
        return Err(AuthError("local_auth_logout_failed"));
    }
    Ok(())
}

pub(super) async fn logout_local(
    plugin_root: &Path,
    spec: &LocalAuthSpec,
) -> Result<Value, AppIpcError> {
    logout_local_with_scope(
        plugin_root,
        spec,
        if spec.account_auth {
            "managed"
        } else {
            "local"
        },
    )
    .await
}

pub(super) async fn logout_local_with_scope(
    plugin_root: &Path,
    spec: &LocalAuthSpec,
    scope: &str,
) -> Result<Value, AppIpcError> {
    if spec.logout.is_empty() {
        return Ok(json!({ "status": "ok", "deleted": false }));
    }
    let owner = super::AuthorizationScope::capture();
    let tool = resolve_auth_tool(spec.tool.as_ref(), false).await?;
    owner.ensure_current().map_err(ipc)?;
    let context = json!({"purpose":"local", "action_scope":scope});
    let result = run_plugin_command_with_context(
        plugin_root,
        &spec.logout,
        tool.as_deref(),
        DEFAULT_COMMAND_TIMEOUT_SECONDS,
        Some(&context),
    )
    .await?;
    Ok(normalize_status_response(&result, spec, None))
}

pub(super) async fn on_device(
    root: &std::path::Path,
    spec: &super::LocalAuthSpec,
) -> Result<Value, AppIpcError> {
    let scope = super::AuthorizationScope::capture();
    let profile = profile(spec, false).await?;
    let revision =
        super::local_lifecycle::queue_logout(root, &spec.connector_slug, scope.clone(), &profile)
            .await
            .map_err(ipc)?;
    scope.ensure_current().map_err(ipc)?;
    let result = super::logout_local(root, spec).await?;
    if let Some(revision) = revision.filter(|_| result["status"] == "ok") {
        super::local_lifecycle::finish_logout(&scope, revision)
            .await
            .map_err(ipc)?;
    }
    Ok(result)
}

pub(super) async fn complete(
    account: impl Future<Output = Result<Option<Value>, AppIpcError>>,
    local: impl Future<Output = Result<Value, AppIpcError>>,
) -> Result<Value, AppIpcError> {
    let account_revoked = account.await?.is_some();
    let result = local.await;
    match result {
        Ok(value) if value["status"] == "ok" => Ok(value),
        Ok(_) if account_revoked => Ok(partial_result("local_auth_logout_failed")),
        Err(error) if account_revoked => Ok(partial_result(&error.code)),
        Ok(value) => Ok(value),
        Err(error) => Err(error),
    }
}

fn partial_result(code: &str) -> Value {
    json!({"status":"error", "accountRevoked":true, "errorCode":code})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test]
    async fn rejection_does_not_poll_local_cleanup() {
        let called = Cell::new(false);
        let result = complete(
            async { Err(AppIpcError::new("plugin_auth_not_supported", "rejected")) },
            async {
                called.set(true);
                Ok(json!({"status":"ok"}))
            },
        )
        .await;
        assert_eq!(result.unwrap_err().code, "plugin_auth_not_supported");
        assert!(!called.get());
    }

    #[tokio::test]
    async fn revocation_completes_before_cleanup_and_retry_is_idempotent() {
        for _ in 0..2 {
            let revoked = Cell::new(false);
            let result = complete(
                async {
                    revoked.set(true);
                    Ok(Some(json!({"status":"ok"})))
                },
                async {
                    assert!(revoked.get());
                    Ok(json!({"status":"ok"}))
                },
            )
            .await
            .unwrap();
            assert_eq!(result["status"], "ok");
        }
    }

    #[tokio::test]
    async fn partial_failure_reports_revocation_without_forwarding_cli_messages() {
        let result = complete(async { Ok(Some(json!({"status":"ok"}))) }, async {
            Err(AppIpcError::new(
                "local_auth_command_failed",
                "synthetic-secret",
            ))
        })
        .await
        .unwrap();
        assert_eq!(result, partial_result("local_auth_command_failed"));
        assert!(!result.to_string().contains("synthetic-secret"));
    }

    #[tokio::test]
    async fn non_ok_cli_result_does_not_become_success_after_revocation() {
        let result = complete(async { Ok(Some(json!({"status":"ok"}))) }, async {
            Ok(json!({"status":"error", "hint":"synthetic-secret"}))
        })
        .await
        .unwrap();
        assert_eq!(result, partial_result("local_auth_logout_failed"));
    }

    #[tokio::test]
    async fn local_only_connector_preserves_cleanup_errors() {
        let result = complete(async { Ok(None) }, async {
            Err(AppIpcError::new(
                "local_auth_command_failed",
                "cleanup failed",
            ))
        })
        .await;
        assert_eq!(result.unwrap_err().code, "local_auth_command_failed");
    }
}

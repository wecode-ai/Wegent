// SPDX-License-Identifier: Apache-2.0
//! Execute plugin business commands without returning credentials to the caller.

use super::{
    migration::interpreter_for, resolve_managed_package, AuthError, Credential, NativeAdapter,
    NativeAuthGateway, OAuthOperation, PreparedPackage, DINGTALK_SOURCE_IMAGE_COMMAND,
    MAX_DINGTALK_SOURCE_IMAGE_BYTES,
};
use serde::Deserialize;
use std::{
    future::Future,
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) type Admission<'a> = dyn Fn() -> Result<(), AuthError> + Sync + 'a;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionRequest {
    pub installed_plugin_id: u64,
    pub connector_slug: String,
    pub account_id: Option<String>,
    pub args: Vec<String>,
    pub working_directory: Option<PathBuf>,
}

pub async fn execute<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    request: ExecutionRequest,
) -> Result<String, AuthError> {
    execute_checked(transport, executor_home, request, None, &|| Ok(())).await
}

pub(super) async fn execute_checked<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    request: ExecutionRequest,
    expected_checksum: Option<&str>,
    admit: &Admission<'_>,
) -> Result<String, AuthError> {
    validate_request(&request)?;
    let output_limit = if request.args[0] == DINGTALK_SOURCE_IMAGE_COMMAND {
        if expected_checksum.is_none()
            || !matches!(
                request.connector_slug.as_str(),
                "dingtalk" | "dingtalk-access"
            )
            || request.account_id.is_none()
            || request.working_directory.is_some()
        {
            return Err(AuthError("plugin_auth_invalid_command"));
        }
        ((MAX_DINGTALK_SOURCE_IMAGE_BYTES.div_ceil(3) * 4) + 128) as u64
    } else {
        super::process::MAX_STDOUT_BYTES
    };
    let installed_ids = [request.installed_plugin_id];
    let connector_slug = request.connector_slug.clone();
    after_runtime_preparation(
        super::migration::ensure_registered_python(
            executor_home,
            &installed_ids,
            Some(&connector_slug),
        ),
        execute_inner(
            transport,
            executor_home,
            request,
            expected_checksum,
            output_limit,
            admit,
        ),
    )
    .await
}

async fn after_runtime_preparation<T>(
    preparation: impl Future<Output = Result<(), AuthError>>,
    action: impl Future<Output = Result<T, AuthError>>,
) -> Result<T, AuthError> {
    preparation.await?;
    tokio::time::timeout(Duration::from_secs(180), action)
        .await
        .map_err(|_| AuthError("plugin_auth_execution_timeout"))?
}

async fn execute_inner<T: super::PluginAuthTransport>(
    transport: T,
    executor_home: &Path,
    request: ExecutionRequest,
    expected_checksum: Option<&str>,
    output_limit: u64,
    admit: &Admission<'_>,
) -> Result<String, AuthError> {
    let gateway = NativeAuthGateway::new(transport.for_plugin(request.installed_plugin_id, true));
    let (package, credential, generation) =
        match execution_credential(&gateway, executor_home, &request, expected_checksum).await {
            Ok(value) => value,
            Err(error) => {
                super::recovery::request_after_failure(
                    transport,
                    executor_home,
                    &request,
                    error,
                    None,
                );
                return Err(error);
            }
        };
    verify_execution_package(&package, &request, expected_checksum)?;
    let root = resolve_managed_package(executor_home, &package)?;
    let adapter = NativeAdapter::load(&root, &package.connector_slug, &package.auth_definition)?;
    let interpreter = interpreter_for(&package.auth_definition)?;
    let result = adapter
        .run_checked(
            &interpreter,
            credential,
            &request.args,
            request.working_directory.as_deref(),
            Duration::from_secs(60),
            super::process::InvocationPolicy {
                output_limit,
                admit,
            },
        )
        .await;
    let output = match result {
        Ok(output) => output,
        Err(error @ AuthError(super::broker::chat::AUTH_REQUIRED)) => {
            super::broker::chat::request_login(generation);
            return Err(error);
        }
        Err(error) => {
            if generation.is_some() {
                super::recovery::request_after_failure(
                    transport,
                    executor_home,
                    &request,
                    error,
                    generation.as_ref(),
                );
            }
            return Err(error);
        }
    };
    wegent_runtime_logging::log_executor_event(
        "plugin account command completed",
        &[
            (
                "installed_plugin_id",
                request.installed_plugin_id.to_string(),
            ),
            ("connector_slug", request.connector_slug),
            ("stdout_bytes", output.len().to_string()),
        ],
    );
    String::from_utf8(output).map_err(|_| AuthError("plugin_auth_invalid_output"))
}

fn validate_request(request: &ExecutionRequest) -> Result<(), AuthError> {
    if request.installed_plugin_id == 0
        || request.connector_slug.is_empty()
        || request.connector_slug.len() > 100
        || !request
            .connector_slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
        || request.args.is_empty()
        || request.args.len() > 256
        || request.args.iter().map(String::len).sum::<usize>() > 65_536
        || request
            .working_directory
            .as_ref()
            .is_some_and(|path| !path.is_absolute() || !path.is_dir())
        || request
            .account_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 256)
    {
        return Err(AuthError("plugin_auth_invalid_request"));
    }
    Ok(())
}

async fn execution_credential<T: super::PluginAuthTransport>(
    gateway: &NativeAuthGateway<T>,
    home: &Path,
    request: &ExecutionRequest,
    expected_checksum: Option<&str>,
) -> Result<
    (
        PreparedPackage,
        Credential,
        Option<super::gateway::ExecutionGeneration>,
    ),
    AuthError,
> {
    match gateway.execution_detailed(request).await {
        Err(AuthError("plugin_auth_refresh_required")) => {}
        result => return result,
    }
    if let Some(lease) = gateway.begin_refresh(request).await? {
        let preparation = (|| {
            verify_execution_package(&lease.package, request, expected_checksum)?;
            let root = resolve_managed_package(home, &lease.package)?;
            let adapter = NativeAdapter::load(
                &root,
                &lease.package.connector_slug,
                &lease.package.auth_definition,
            )?;
            Ok((adapter, interpreter_for(&lease.package.auth_definition)?))
        })();
        let (adapter, interpreter) = match preparation {
            Ok(value) => value,
            Err(error) => {
                gateway
                    .finish_refresh(&lease.connection_id, &lease.operation_id, None, false)
                    .await?;
                return Err(error);
            }
        };
        let result = adapter
            .oauth_operation_detailed(
                &interpreter,
                OAuthOperation::Refresh,
                Some(lease.credential),
                Duration::from_secs(30),
            )
            .await;
        match result {
            Ok(Some(refreshed)) => {
                gateway
                    .finish_refresh(
                        &lease.connection_id,
                        &lease.operation_id,
                        Some(refreshed),
                        true,
                    )
                    .await?
            }
            Err(failure) => {
                let attempted = failure.credential_effect != super::process::CredentialEffect::None;
                gateway
                    .finish_refresh(&lease.connection_id, &lease.operation_id, None, attempted)
                    .await?;
                return Err(if attempted {
                    AuthError("plugin_auth_reconnect_required")
                } else {
                    failure.error
                });
            }
            Ok(None) => {
                gateway
                    .finish_refresh(&lease.connection_id, &lease.operation_id, None, true)
                    .await?;
                return Err(AuthError("plugin_auth_reconnect_required"));
            }
        }
    }
    gateway.execution_detailed(request).await
}

fn verify_execution_package(
    package: &PreparedPackage,
    request: &ExecutionRequest,
    expected_checksum: Option<&str>,
) -> Result<(), AuthError> {
    if package.installed_plugin_id != request.installed_plugin_id
        || package.connector_slug != request.connector_slug
    {
        return Err(AuthError("plugin_auth_invalid_response"));
    }
    if expected_checksum.is_some_and(|checksum| checksum != package.checksum) {
        return Err(AuthError("plugin_auth_package_sync_required"));
    }
    Ok(())
}

#[cfg(test)]
mod readiness_tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn preparation_precedes_action_timeout_and_credential_access() {
        let preparation = async {
            tokio::time::sleep(Duration::from_secs(181)).await;
            Err(AuthError("python_runtime_unavailable"))
        };
        let action = async {
            panic!("No backend credentials or leases may be requested before preparation")
        };

        assert_eq!(
            after_runtime_preparation::<()>(preparation, action).await,
            Err(AuthError("python_runtime_unavailable"))
        );
    }
}

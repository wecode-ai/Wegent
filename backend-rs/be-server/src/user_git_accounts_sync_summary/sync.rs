// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Reconcile credentials for one authenticated user's managed executor.
use super::*;
use crate::RepositoryTokenResolver;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use wegent_devices::device_command::{
    DeviceCommandServices, require_git_target, sync_git_accounts,
};
use wegent_identity::repository_credentials::{decrypt_git_token, is_token_encrypted};

#[derive(Deserialize)]
struct Options {
    #[serde(default)]
    allow_empty: bool,
}

#[derive(Serialize)]
struct Account {
    domain: String,
    host: String,
    provider: String,
    token: String,
    username: String,
    identity_name: Option<String>,
    identity_email: Option<String>,
}
#[derive(Serialize)]
struct Payload {
    version: u8,
    accounts: Vec<Account>,
}

fn line(value: String, field: &str, domain: &str) -> Result<String, FastApiError> {
    let v = value.trim();
    if v.contains(['\r', '\n', '\0']) {
        return Err(resolution_error(format!(
            "Git account {field} is invalid for domain {domain}"
        )));
    }
    Ok(v.to_owned())
}
async fn effective(
    resolver: &dyn RepositoryTokenResolver,
    user: &UserRow,
    allow_empty: bool,
) -> Result<(Payload, Vec<String>), FastApiError> {
    let mut accounts = Vec::new();
    let mut duplicates = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for a in git_accounts(&user.git_info.0) {
        let (domain, host) =
            normalize_domain_host(a.get("git_domain")).map_err(resolution_error)?;
        if !seen.insert(domain.clone()) {
            if !duplicates.contains(&domain) {
                duplicates.push(domain);
            }
            continue;
        }
        let field = |key: &str| text_field(a.get(key));
        let provider = field("type").trim().to_lowercase();
        if !SUPPORTED_PROVIDERS.contains(&provider.as_str()) {
            return Err(resolution_error(format!(
                "Unsupported Git provider for domain {domain}"
            )));
        }
        let raw = field("git_token").trim().to_owned();
        let token = if raw == "***" {
            resolver
                .resolve_gitlab_token(&user.user_name, &field("git_domain"), &raw)
                .await
        } else if is_token_encrypted(&raw) {
            decrypt_git_token(&raw)
                .ok()
                .filter(|v| v != &raw)
                .unwrap_or_default()
        } else {
            raw
        };
        let token = line(token, "credential", &domain)?;
        if token.is_empty() || token == "***" {
            return Err(resolution_error(format!(
                "Git credential is unavailable for domain {domain}"
            )));
        }
        let login = field("git_login");
        let name = line(
            if login.is_empty() {
                field("user_name")
            } else {
                login
            },
            "username",
            &domain,
        )?;
        let username = if !name.is_empty() {
            name.clone()
        } else {
            match provider.as_str() {
                "github" => "x-access-token".into(),
                "gerrit" => {
                    return Err(resolution_error(format!(
                        "Git username is unavailable for domain {domain}"
                    )));
                }
                _ => "oauth2".into(),
            }
        };
        let email = line(field("git_email"), "identity email", &domain)?;
        accounts.push(Account {
            domain,
            host,
            provider,
            token,
            username,
            identity_name: optional_text(name),
            identity_email: optional_text(email),
        });
    }
    if accounts.is_empty() && !allow_empty {
        return Err(resolution_error(
            "No Git accounts are configured; confirm before clearing managed credentials".into(),
        ));
    }
    Ok((
        Payload {
            version: 1,
            accounts,
        },
        duplicates,
    ))
}

#[derive(Serialize, Deserialize)]
struct Cli {
    provider: String,
    domain: String,
    status: String,
    reason_code: Option<String>,
    detail: Option<String>,
}
#[derive(Serialize)]
struct Summary {
    device_id: String,
    status: &'static str,
    synced_domains: Vec<String>,
    removed_domains: Vec<String>,
    duplicate_domains: Vec<String>,
    identity_warning_domains: Vec<String>,
    cli: Vec<Cli>,
    warning_codes: Vec<String>,
}

fn coded(status: StatusCode, error_code: &str, detail: &str) -> FastApiError {
    FastApiError::json_body(
        status,
        serde_json::json!({"error_code":error_code,"detail":detail}),
    )
}
fn busy() -> FastApiError {
    coded(
        StatusCode::CONFLICT,
        "sync_in_progress",
        "Git credential synchronization is already in progress",
    )
}
fn unknown() -> FastApiError {
    coded(
        StatusCode::GATEWAY_TIMEOUT,
        "git_sync_result_unconfirmed",
        "The device did not confirm the sync result; retrying is safe",
    )
}
fn rpc_failure(e: FastApiError) -> FastApiError {
    if e.status() == StatusCode::NOT_FOUND {
        return e;
    }
    if e.detail_message()
        .is_some_and(|d| d.contains("timed out") || d.contains("disconnected"))
    {
        return unknown();
    }
    coded(
        StatusCode::BAD_GATEWAY,
        "git_sync_device_unavailable",
        "The selected device could not receive Git credentials",
    )
}

fn failure(result: &Value) -> FastApiError {
    let stdout = &result["stdout"];
    let code = stdout["error"].as_str().unwrap_or_default();
    if code == "sync_in_progress" {
        return busy();
    }
    if result["timed_out"] == true
        || (!stdout.is_object() && (result["exit_code"] == 0 || result["success"] == true))
    {
        return unknown();
    }
    let message = match code {
        "credential_payload_missing" => "The device did not receive Git credentials",
        "credential_payload_invalid" => "The device received invalid Git credential data",
        "invalid_workbench_home" => "The device's workbench path is invalid",
        "credential_directory_invalid" => "The device's Git credential directory is invalid",
        "legacy_credentials_unmanaged" => {
            "The device has an unmanaged legacy Git credential directory"
        }
        "credential_directory_unwritable" => {
            "The device cannot write to its Git credential directory"
        }
        "credential_lock_failed" => "The device could not acquire its Git credential lock",
        "credential_lock_invalid" => "The device's Git credential lock is invalid",
        "git_not_found" => "Git was not found in the device executor environment",
        "managed_git_config_invalid" => "The generated device Git configuration is invalid",
        "credential_stage_failed" => "The device could not prepare its Git credential files",
        "git_config_failed" => "The device could not update its global Git configuration",
        "profile_update_failed" => "The device could not update its managed shell profile",
        "credential_publish_failed" => {
            "The device could not publish its Git credential configuration"
        }
        "credential_rollback_failed" => {
            "The device could not restore all of its previous Git configuration"
        }
        _ => {
            return coded(
                StatusCode::BAD_GATEWAY,
                "credential_apply_failed",
                "The device could not apply the Git credential configuration",
            );
        }
    };
    coded(StatusCode::BAD_GATEWAY, code, message)
}

fn summarize(
    device_id: String,
    duplicate_domains: Vec<String>,
    result: Value,
) -> Result<Summary, FastApiError> {
    let stdout = &result["stdout"];
    if result["success"] != true || !stdout.is_object() {
        return Err(failure(&result));
    }
    let strings = |key: &str| -> Vec<String> {
        stdout[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    };
    let mut cli = Vec::new();
    for item in stdout["cli"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object())
    {
        let entry: Cli =
            serde_json::from_value(item.clone()).map_err(|_| FastApiError::internal())?;
        if !matches!(entry.provider.as_str(), "gh" | "glab")
            || !matches!(
                entry.status.as_str(),
                "configured" | "not_installed" | "failed"
            )
        {
            return Err(FastApiError::internal());
        }
        cli.push(entry);
    }
    let identity_warning_domains = strings("identity_warning_domains");
    let warning_codes = strings("warnings");
    let warning = !identity_warning_domains.is_empty()
        || !warning_codes.is_empty()
        || cli.iter().any(|x| {
            x.status != "configured" || x.reason_code.as_ref().is_some_and(|c| !c.is_empty())
        });
    Ok(Summary {
        device_id,
        status: if warning {
            "synced_with_warnings"
        } else {
            "synced"
        },
        synced_domains: strings("synced_domains"),
        removed_domains: strings("removed_domains"),
        duplicate_domains,
        identity_warning_domains,
        cli,
        warning_codes,
    })
}

async fn guarded<T>(
    locks: Option<&dyn brz_schedule::LockProvider>,
    key: &str,
    work: impl Future<Output = Result<T, FastApiError>>,
) -> Result<T, FastApiError> {
    let Some(locks) = locks else {
        return work.await;
    };
    let owner = wegent_devices::device_identity_lock::lock_token();
    let lease = match locks.try_acquire(key, &owner, 120000).await {
        Ok(Some(l)) => l,
        Ok(None) => return Err(busy()),
        Err(_) => return work.await,
    };
    tokio::pin!(work);
    let result = loop {
        match tokio::time::timeout(Duration::from_secs(30), &mut work).await {
            Ok(r) => break r,
            Err(_) if matches!(locks.renew_lock(&lease, 120000).await, Ok(false)) => {
                break work.await;
            }
            Err(_) => continue,
        }
    };
    let _ = locks.release(&lease).await;
    result
}

#[brz_http_server::put("/api/devices/:device_id/git-accounts")]
async fn sync_device_git_accounts(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(repository_tokens)] repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    device_id: String,
    body: Options,
    #[auth] user: SessionUser,
) -> Result<Summary, FastApiError> {
    sync_owner(
        mysql,
        redis.as_ref(),
        socketio_rpc,
        repository_tokens,
        &user.0,
        device_id,
        body.allow_empty,
    )
    .await
}

pub(super) async fn sync_configured(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    owner: i64,
    device_id: &str,
) -> Result<bool, FastApiError> {
    let row: Option<UserRow> = mysql
        .fetch_optional(wegent_identity::user_reader::USER_BY_ID_QUERY, (owner,))
        .await
        .map_err(|_| FastApiError::internal())?;
    let Some(user) = row else { return Ok(false) };
    if git_accounts(&user.git_info.0).is_empty() {
        return Ok(false);
    }
    sync_owner(
        mysql,
        redis,
        socketio_rpc,
        repository_tokens,
        &user,
        device_id.into(),
        false,
    )
    .await?;
    Ok(true)
}

async fn sync_owner(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    socketio_rpc: &Option<Arc<SocketIoRpc>>,
    repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    user: &UserRow,
    device_id: String,
    allow_empty: bool,
) -> Result<Summary, FastApiError> {
    let services = DeviceCommandServices {
        mysql,
        redis,
        socketio_rpc: socketio_rpc.as_deref(),
    };
    let owner = i64::from(user.id);
    require_git_target(&services, owner, &device_id).await?;
    let (payload, duplicates) = effective(repository_tokens.as_ref(), user, allow_empty).await?;
    let payload = serde_json::to_string(&payload).map_err(|_| FastApiError::internal())?;
    let locks = redis.map(wegent_job_runtime::request_locks);
    let key = format!("wegent:lock:device-git-credentials:{owner}:{device_id}");
    let result = guarded(
        locks.as_ref().map(|l| l as &dyn brz_schedule::LockProvider),
        &key,
        sync_git_accounts(&services, owner, &device_id, payload),
    )
    .await
    .map_err(|e| {
        if e.status() == StatusCode::CONFLICT {
            e
        } else {
            rpc_failure(e)
        }
    })?;
    summarize(device_id, duplicates, Value::Object(result))
}

#[cfg(test)]
mod tests {
    use super::super::tests::user_row;
    use super::*;
    use brz_schedule::{LockProvider, memory::MemoryProvider};
    use serde_json::json;

    struct MockProvider;
    #[async_trait::async_trait]
    impl RepositoryTokenResolver for MockProvider {
        async fn resolve_gitlab_token(&self, user: &str, domain: &str, _: &str) -> String {
            assert_eq!(user, "example-user");
            assert_eq!(domain, "Example.invalid:444");
            "fixture".into()
        }
    }
    #[tokio::test]
    async fn resolve_first_account_before_dispatch() {
        let user = user_row(json!([
         {"git_domain":"Example.invalid:444","type":"gitlab","git_token":"***"},
         {"git_domain":"example.invalid:444","type":"gitlab"},
         {"git_domain":"example.invalid:444","type":"gitlab"}
        ]));
        let (payload, duplicates) = effective(&MockProvider, &user, false).await.unwrap();
        assert_eq!(duplicates, ["example.invalid:444"]);
        assert_eq!(payload.accounts.len(), 1);
        let entry = &payload.accounts[0];
        assert_eq!(entry.host, "example.invalid");
        assert_eq!(entry.username, "oauth2");
        assert!(entry.token == "fixture");
        assert!(
            effective(&MockProvider, &user_row(json!([])), false)
                .await
                .is_err()
        );
        assert!(
            effective(&MockProvider, &user_row(json!([])), true)
                .await
                .unwrap()
                .0
                .accounts
                .is_empty()
        );
        assert!(line("a\nb".into(), "identity email", "example.invalid").is_err());
    }
    #[tokio::test]
    async fn lock_conflict_never_dispatches_and_failed_work_releases() {
        let locks = MemoryProvider::new(10).unwrap();
        let lease = locks
            .try_acquire("sync", "other", 120000)
            .await
            .unwrap()
            .unwrap();
        let error = guarded::<()>(Some(&locks), "sync", async {
            panic!("unexpected dispatch")
        })
        .await
        .unwrap_err();
        assert_eq!(error.status(), StatusCode::CONFLICT);
        locks.release(&lease).await.unwrap();
        assert!(
            guarded::<()>(Some(&locks), "sync", async { Err(unknown()) })
                .await
                .is_err()
        );
        assert!(
            locks
                .try_acquire("sync", "next", 120000)
                .await
                .unwrap()
                .is_some()
        );
    }
    #[test]
    fn rpc_ack_projects_only_supported_fields() {
        let directory =
            failure(&json!({"success":false,"stdout":{"error":"credential_directory_invalid"}}));
        assert_eq!(directory.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            directory.body_json(),
            json!({"error_code":"credential_directory_invalid","detail":"The device's Git credential directory is invalid"})
        );
        let summary=summarize("one".into(),Vec::new(),json!({"success":true,"stdout":{"synced_domains":["example.invalid"],"private":"fixture","cli":[{"provider":"glab","status":"failed","domain":"example.invalid","extra":"fixture"}]}})).unwrap();
        assert_eq!(summary.status, "synced_with_warnings");
        assert!(!serde_json::to_string(&summary).unwrap().contains("fixture"));
        let failure =
            failure(&json!({"success":false,"stderr":"fixture","stdout":{"error":"fixture"}}));
        assert_eq!(failure.status(), StatusCode::BAD_GATEWAY);
        assert!(!failure.body_json().to_string().contains("fixture"));
        assert_eq!(
            super::failure(&json!({"timed_out":true})).status(),
            StatusCode::GATEWAY_TIMEOUT
        );
    }
}

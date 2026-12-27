// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Plugin credential exchange on the registered device socket.
//!
//! Source: `app/api/ws/plugin_auth_broker.py::exchange`, reached from the
//! `plugin.auth.*` handlers in `app/api/ws/device_namespace.py`.
//!
//! Identity comes exclusively from the authenticated, registered socket: the
//! broker resolves the owned device row and its current Runtime socket, then
//! re-resolves the route on its own session before dispatching the operation.

mod automation;
mod connections;
mod credential_cipher;
mod definition;
mod execution;
mod lifecycle_state;
pub(crate) mod local_http;
pub(crate) mod local_lifecycle;
mod login_attempts;
pub(crate) mod migrations;
mod native_credential;
mod notifications;
mod oauth_refresh;
mod recovery;
mod revocations;
pub(crate) mod route;
mod transfers;
mod write_targets;

use serde_json::{Value, json};

/// `operation="oauth_revocations"`.
pub const OAUTH_REVOCATIONS: &str = "oauth_revocations";
/// `operation="automatic"`.
pub const AUTOMATIC: &str = "automatic";
/// `operation="local_lifecycle"`.
pub const LOCAL_LIFECYCLE: &str = "local_lifecycle";
/// `operation="prepare"`.
pub const PREPARE: &str = "prepare";
/// `operation="accounts"`.
pub const ACCOUNTS: &str = "accounts";
/// `operation="execute"`.
pub const EXECUTE: &str = "execute";
/// `operation="read"`.
pub const READ: &str = "read";
/// `operation="enroll"`.
pub const ENROLL: &str = "enroll";
/// `operation="oauth_begin"`.
pub const OAUTH_BEGIN: &str = "oauth_begin";
/// `operation="oauth_finish"`.
pub const OAUTH_FINISH: &str = "oauth_finish";
/// `operation="oauth_revoke_begin"`.
pub const OAUTH_REVOKE_BEGIN: &str = "oauth_revoke_begin";
/// `operation="oauth_revoke_finish"`.
pub const OAUTH_REVOKE_FINISH: &str = "oauth_revoke_finish";
/// `operation="transfer_stage"`.
pub const TRANSFER_STAGE: &str = "transfer_stage";
/// `operation="transfer_prepare"`.
pub const TRANSFER_PREPARE: &str = "transfer_prepare";
/// `operation="transfer_finish"`.
pub const TRANSFER_FINISH: &str = "transfer_finish";
/// `operation="transfer_abort"`.
pub const TRANSFER_ABORT: &str = "transfer_abort";
/// Targeted, durable source recovery on the existing authenticated exchange.
pub const RECOVERY: &str = "recovery";

/// `PluginAccountAuthError("plugin_auth_device_not_registered")`.
pub(crate) const DEVICE_NOT_REGISTERED: &str = "plugin_auth_device_not_registered";
/// `PluginAccountAuthError("plugin_auth_stale_device_socket")`.
pub(crate) const STALE_DEVICE_SOCKET: &str = "plugin_auth_stale_device_socket";
/// `PluginAccountAuthError("plugin_auth_device_not_found")`.
pub(crate) const DEVICE_NOT_FOUND: &str = "plugin_auth_device_not_found";
/// `PluginAccountAuthError("plugin_auth_device_upgrade_required")`.
pub(crate) const DEVICE_UPGRADE_REQUIRED: &str = "plugin_auth_device_upgrade_required";
/// `PluginAccountAuthError("plugin_auth_invalid_request")`.
pub(crate) const INVALID_REQUEST: &str = "plugin_auth_invalid_request";
/// `PluginAccountAuthError("plugin_auth_invalid_operation")`.
pub(crate) const INVALID_OPERATION: &str = "plugin_auth_invalid_operation";
/// The broker's generic failure code (`plugin_auth_exchange_failed`).
pub(crate) const EXCHANGE_FAILED: &str = "plugin_auth_exchange_failed";
/// Internal sentinel for a well-formed operation whose service is not ported.
/// `RuntimeRouteError("device_not_found")`.
const ROUTE_DEVICE_NOT_FOUND: &str = "device_not_found";
/// `RuntimeRouteError("device_offline")`.
const ROUTE_DEVICE_OFFLINE: &str = "device_offline";
/// `RuntimeRouteError("runtime_route_missing")`.
const ROUTE_RUNTIME_MISSING: &str = "runtime_route_missing";

/// The broker's rejection shape: `{"success": False, "error": code}`.
pub(crate) fn refused(code: &str) -> Value {
    json!({"success": false, "error": code})
}

/// Validate one operation's request against the source pydantic model
/// (`app/schemas/plugin_account_auth.py`, every model `extra="forbid"` and
/// strict). The source validates inside `_exchange_sync`'s operation branch,
/// so a malformed payload becomes `plugin_auth_invalid_request` only after the
/// route identity recheck.
pub(crate) fn request_valid(operation: &str, data: &Value) -> bool {
    let Some(object) = data.as_object() else {
        return false;
    };
    match operation {
        RECOVERY => recovery::valid(data),
        PREPARE | TRANSFER_PREPARE | TRANSFER_FINISH => {
            only_fields(object, &["migration_id"]) && hex64(object.get("migration_id"))
        }
        TRANSFER_ABORT => {
            hex64(object.get("migration_id"))
                && (only_fields(object, &["migration_id"])
                    || (only_fields(
                        object,
                        &[
                            "migration_id",
                            "expected_unstaged",
                            "authorization_attempt_id",
                        ],
                    ) && data["expected_unstaged"] == true
                        && hex64(object.get("authorization_attempt_id"))))
        }
        ACCOUNTS => {
            only_fields(object, &["installed_plugin_id", "connector_slug"])
                && positive_int(object.get("installed_plugin_id"))
                && slug(object.get("connector_slug"))
        }
        EXECUTE | OAUTH_BEGIN => {
            only_fields(
                object,
                &["installed_plugin_id", "connector_slug", "account_id"],
            ) && positive_int(object.get("installed_plugin_id"))
                && slug(object.get("connector_slug"))
                && nullable_string(object.get("account_id"), 1, 256)
        }
        READ => {
            only_fields(
                object,
                &["connection_id", "installed_plugin_id", "expected_revision"],
            ) && hex64(object.get("connection_id"))
                && positive_int(object.get("installed_plugin_id"))
                && int_at_least(object.get("expected_revision"), 1)
        }
        ENROLL | TRANSFER_STAGE => {
            only_fields(
                object,
                &["migration_id", "account_id", "account_label", "credential"],
            ) && hex64(object.get("migration_id"))
                && required_string(object.get("account_id"), 1, 256)
                && optional_string(object.get("account_label"), 0, 256)
                && credential(object.get("credential"))
        }
        LOCAL_LIFECYCLE => {
            only_fields(
                object,
                &[
                    "installed_plugin_id",
                    "connector_slug",
                    "action",
                    "connection_id",
                    "account_id",
                    "authorization_attempt_id",
                ],
            ) && positive_int(object.get("installed_plugin_id"))
                && slug(object.get("connector_slug"))
                && object
                    .get("connection_id")
                    .is_none_or(|value| value.is_null() || hex64(Some(value)))
                && nullable_string(object.get("account_id"), 1, 256)
                && object
                    .get("authorization_attempt_id")
                    .is_none_or(|value| value.is_null() || hex64(Some(value)))
                && matches!(
                    object.get("action").and_then(Value::as_str),
                    Some("status" | "logout" | "login")
                )
        }
        OAUTH_FINISH => {
            only_fields(
                object,
                &[
                    "connection_id",
                    "operation_id",
                    "succeeded",
                    "attempted",
                    "account_id",
                    "credential",
                ],
            ) && hex64(object.get("connection_id"))
                && hex64(object.get("operation_id"))
                && object.get("succeeded").is_some_and(Value::is_boolean)
                && object.get("attempted").is_none_or(Value::is_boolean)
                && nullable_string(object.get("account_id"), 1, 256)
                && nullable_credential(object.get("credential"))
                && oauth_finish_result(object)
        }
        OAUTH_REVOKE_BEGIN => {
            only_fields(object, &["connection_id"]) && hex64(object.get("connection_id"))
        }
        OAUTH_REVOKE_FINISH => {
            only_fields(object, &["connection_id", "operation_id", "succeeded"])
                && hex64(object.get("connection_id"))
                && hex64(object.get("operation_id"))
                && object.get("succeeded").is_some_and(Value::is_boolean)
        }
        _ => true,
    }
}

/// `PluginOAuthFinish`: `succeeded` requires `attempted`, an account and a
/// credential; a failed operation carries neither.
fn oauth_finish_result(object: &serde_json::Map<String, Value>) -> bool {
    let succeeded = object.get("succeeded") == Some(&Value::Bool(true));
    let attempted = object.get("attempted") != Some(&Value::Bool(false));
    let has_account = object.get("account_id").is_some_and(Value::is_string);
    let has_credential = object.get("credential").is_some_and(Value::is_string);
    if succeeded {
        attempted && has_account && has_credential
    } else {
        !has_account && !has_credential
    }
}

fn only_fields(object: &serde_json::Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

fn positive_int(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(number)) if number.is_i64() && number.as_i64().unwrap_or(0) > 0)
}

fn int_at_least(value: Option<&Value>, minimum: i64) -> bool {
    matches!(value, Some(Value::Number(number)) if number.is_i64() && number.as_i64().unwrap_or(i64::MIN) >= minimum)
}

fn required_string(value: Option<&Value>, minimum: usize, maximum: usize) -> bool {
    value.is_some_and(|value| {
        string_length(value).is_some_and(|len| (minimum..=maximum).contains(&len))
    })
}

fn optional_string(value: Option<&Value>, minimum: usize, maximum: usize) -> bool {
    value.is_none_or(|value| {
        string_length(value).is_some_and(|len| (minimum..=maximum).contains(&len))
    })
}

/// `str | None` with a `None` default: omitted, explicit `null`, or a string
/// within the model's bounds. (`PluginNativeExecution.account_id` and
/// `PluginOAuthFinish.account_id` declare `str | None`.)
fn nullable_string(value: Option<&Value>, minimum: usize, maximum: usize) -> bool {
    value.is_none_or(|value| {
        value.is_null()
            || string_length(value).is_some_and(|len| (minimum..=maximum).contains(&len))
    })
}

fn string_length(value: &Value) -> Option<usize> {
    value.as_str().map(|text| text.chars().count())
}

/// `^[a-f0-9]{64}$`.
fn hex64(value: Option<&Value>) -> bool {
    value.is_some_and(|value| {
        value.as_str().is_some_and(|text| {
            text.len() == 64
                && text
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
    })
}

/// `^[a-z0-9][a-z0-9_-]{0,99}$`.
fn slug(value: Option<&Value>) -> bool {
    value.is_some_and(|value| {
        value.as_str().is_some_and(|text| {
            let bytes = text.as_bytes();
            (1..=100).contains(&bytes.len())
                && matches!(bytes[0], b'a'..=b'z' | b'0'..=b'9')
                && bytes[1..]
                    .iter()
                    .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
        })
    })
}

/// `PluginCredentialWrite.limit_credential_size`: a 1..=65536 byte string.
fn credential(value: Option<&Value>) -> bool {
    value.is_some_and(|value| {
        value
            .as_str()
            .is_some_and(|text| (1..=65536).contains(&text.len()))
    })
}

/// `SecretStr | None`: omitted, explicit `null`, or a 1..=65536 byte
/// string (`PluginOAuthFinish.credential`).
fn nullable_credential(value: Option<&Value>) -> bool {
    value.is_none_or(|value| value.is_null() || credential(Some(value)))
}

/// Device identity captured by the authenticated socket adapter.
#[derive(Clone, Copy)]
pub struct SocketIdentity<'a> {
    pub user_id: i64,
    pub device_id: Option<&'a str>,
    pub runtime_instance_id: Option<&'a str>,
}

/// One `plugin.auth.*` exchange.
///
/// Returns the reply payload the source handler returns; the socket framework
/// turns it into the ACK the client recorded.
pub async fn exchange(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&brz_redis::RedisService>,
    session: SocketIdentity<'_>,
    socket_id: &str,
    operation: &str,
    data: &Value,
) -> Value {
    let user_id = session.user_id;
    let Some(runtime_id) = session.device_id else {
        return refused(DEVICE_NOT_REGISTERED);
    };
    let Some(instance_id) = session.runtime_instance_id else {
        return refused(DEVICE_NOT_REGISTERED);
    };
    // `runtime_route_resolver.resolve`: owned identity plus its live socket.
    let identity = match route::identity(mysql, user_id, runtime_id).await {
        Ok(Some(identity)) => identity,
        Ok(None) => return refused(ROUTE_DEVICE_NOT_FOUND),
        Err(_) => return refused(EXCHANGE_FAILED),
    };
    let Some(online) = route::online(redis, user_id, &identity.runtime_device_id).await else {
        return refused(ROUTE_DEVICE_OFFLINE);
    };
    let online_socket = online
        .get("socket_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_owned();
    if online_socket.is_empty() {
        return refused(ROUTE_RUNTIME_MISSING);
    }
    if identity
        .runtime_instance_id
        .as_deref()
        .is_some_and(|expected| {
            online
                .get("runtime_instance_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default()
                != expected
        })
    {
        return refused(ROUTE_RUNTIME_MISSING);
    }
    if online_socket != socket_id
        || identity.runtime_device_id != runtime_id
        || identity.runtime_instance_id.as_deref() != Some(instance_id)
    {
        return refused(STALE_DEVICE_SOCKET);
    }
    // `_exchange_sync`: `configure_plugin_session` makes this session READ
    // COMMITTED before its first query, and the identity re-read, the reads
    // after the Redis wait, the coordination and the revision CAS all run
    // there. The plugin write lease outlives the transaction because Source
    // releases it from `after_transaction_end`, never before COMMIT.
    let options = brz_mysql::MysqlTransactionOptions::default()
        .with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted);
    if matches!(
        operation,
        AUTOMATIC
            | PREPARE
            | ENROLL
            | LOCAL_LIFECYCLE
            | OAUTH_REVOKE_BEGIN
            | OAUTH_REVOKE_FINISH
            | OAUTH_BEGIN
            | OAUTH_FINISH
            | TRANSFER_STAGE
            | TRANSFER_PREPARE
            | TRANSFER_FINISH
            | TRANSFER_ABORT
            | RECOVERY
    ) && !(operation == RECOVERY && data["action"] == "pending")
    {
        // The lease is taken inside the transaction, after the identity/stale
        // checks and the payload validation, exactly like `reconcile` obtains
        // it; the outer holder lets it outlive COMMIT/ROLLBACK.
        let mut lease_slot: Option<automation::Lease<'_>> = None;
        let mut changed_targets = Vec::new();
        let mut refresh_maintenance = None;
        let mut outcome = mysql
            .with_transaction_options(options, async |transaction| {
                let device_type =
                    recheck_identity(transaction, user_id, runtime_id, instance_id).await?;
                let request = if operation != AUTOMATIC {
                    if !request_valid(operation, data) {
                        return Err(exchange_error(INVALID_REQUEST));
                    }
                    None
                } else {
                    Some(
                        automation::AutomationRequest::parse(data)
                            .ok_or_else(|| exchange_error(INVALID_REQUEST))?,
                    )
                };
                if request.as_ref().is_some_and(|request| request.prepare_only)
                    && matches!(
                        device_type,
                        crate::device_identity::DeviceType::Local
                            | crate::device_identity::DeviceType::App
                    )
                {
                    return automation::reconcile_on(
                        transaction, None, user_id, runtime_id,
                        request.as_ref().expect("validated automatic request"),
                    )
                    .await
                    .map_err(exchange_error);
                }
                let targets = match &request {
                    Some(request) if matches!(
                        device_type,
                        crate::device_identity::DeviceType::Cloud
                            | crate::device_identity::DeviceType::Remote
                    ) => automation::grant_targets(transaction, user_id, runtime_id, request)
                        .await.map_err(exchange_error)?,
                    _ => write_targets::resolve(transaction, user_id, data).await?,
                };
                let lease = crate::plugins_installed::write_coordination::PluginWriteLease::acquire_installed_on(
                    transaction, redis, user_id, &targets,
                )
                .await?;
                let lease = lease_slot.insert(lease);
                changed_targets = lease.installation_ids().unwrap_or_default().to_vec();
                lease.ensure_policy_on(transaction).await?;
                let policy = lease.read_revision(transaction).await?;
                let revisions = lease.read_plugin_revisions(transaction).await?;
                if let Some(request) = request {
                    let result = automation::reconcile_on(
                        transaction,
                        Some(lease),
                        user_id,
                        runtime_id,
                        &request,
                    )
                    .await
                    .map_err(exchange_error)?;
                    lease.commit_plugin_revisions(transaction, revisions).await?;
                    lease.validate_policy_revision(transaction, policy).await?;
                    return Ok(result);
                }
                let result = if operation == PREPARE {
                    migrations::prepare_on(
                        transaction,
                        lease,
                        user_id,
                        runtime_id,
                        data["migration_id"]
                            .as_str()
                            .expect("validated migration id"),
                    )
                    .await
                } else if operation == ENROLL {
                    transfers::enroll_on(transaction, lease, user_id, runtime_id, data).await
                } else if operation == TRANSFER_STAGE {
                    transfers::stage_on(transaction, lease, user_id, runtime_id, data).await
                } else if matches!(
                    operation,
                    TRANSFER_PREPARE | TRANSFER_FINISH | TRANSFER_ABORT
                ) {
                    let migration_id = data["migration_id"]
                        .as_str()
                        .expect("validated migration id");
                    if operation == TRANSFER_PREPARE {
                        transfers::prepare_on(
                            transaction,
                            lease,
                            user_id,
                            runtime_id,
                            migration_id,
                        )
                        .await
                    } else if operation == TRANSFER_FINISH {
                        transfers::finish_on(transaction, lease, user_id, runtime_id, migration_id)
                            .await
                    } else if data["expected_unstaged"] == true {
                        transfers::abort_unstaged_on(transaction, lease, user_id, runtime_id, data)
                            .await
                    } else {
                        transfers::abort_on(transaction, lease, user_id, runtime_id, migration_id)
                            .await
                    }
                } else if operation == OAUTH_REVOKE_BEGIN {
                    revocations::begin_on(
                        transaction,
                        lease,
                        user_id,
                        runtime_id,
                        data["connection_id"]
                            .as_str()
                            .expect("validated connection id"),
                    )
                    .await
                } else if operation == OAUTH_REVOKE_FINISH {
                    revocations::finish_on(transaction, lease, user_id, runtime_id, data).await
                } else if operation == OAUTH_BEGIN {
                    oauth_refresh::begin_on(transaction, lease, user_id, runtime_id, data).await
                } else if operation == OAUTH_FINISH {
                    oauth_refresh::finish_on(transaction, lease, user_id, runtime_id, data).await.map(|result| {
                        refresh_maintenance = result.maintenance;
                        result.response
                    })
                } else if operation == RECOVERY {
                    connections::owner_row(transaction, user_id).await.map_err(auth_exchange_error)?;
                    recovery_socket(transaction, user_id, runtime_id, data).await.map(|result| {
                        let (mut response,replayed)=result;
                        response["success"] = json!(true);
                        response["replayed"] = json!(replayed);
                        response
                    })
                } else {
                    local_lifecycle::exchange_on(
                        transaction,
                        lease,
                        user_id,
                        runtime_id,
                        local_lifecycle::LifecycleRequest {
                            plugin_id: data["installed_plugin_id"]
                                .as_i64()
                                .expect("validated plugin id"),
                            slug: data["connector_slug"].as_str().expect("validated slug"),
                            action: data["action"].as_str().expect("validated action"),
                            target: data,
                        },
                    )
                    .await
                };
                let result = result.map_err(auth_exchange_error)?;
                if result["replayed"] == true {
                    if lease.read_plugin_revisions(transaction).await? != revisions {
                        return Err(exchange_error("plugin_auth_revision_conflict"));
                    }
                } else {
                    lease.commit_plugin_revisions(transaction, revisions).await?;
                }
                lease.validate_policy_revision(transaction, policy).await?;
                Ok(result)
            })
            .await;
        let maintenance = if let Some(plan) = refresh_maintenance
            && let Ok(response) = &mut outcome
            && let Some(lease) = &lease_slot
        {
            oauth_refresh::maintain_after_finish(mysql, lease, user_id, data, response, plan).await
        } else {
            oauth_refresh::MaintenanceResult::default()
        };
        // Release only after the transaction truly ended. `with_transaction_options`
        // awaits the rollback for an ordinary business `Err`, so a refusal is
        // safe to release immediately; only a cancelled/timed-out scope queues
        // its rollback, and that case keeps the lease until its token TTL.
        let releasable = match &outcome {
            Ok(_) => true,
            Err(brz_mysql::MysqlError::InvalidQuery { .. }) => true,
            Err(_) => false,
        };
        if let Some(lease) = lease_slot
            && releasable
            && maintenance.releasable
        {
            lease.release().await;
        }
        if outcome.is_ok() && notifications::changes_credentials(operation) {
            notifications::publish(redis, user_id, &changed_targets).await;
        }
        if let Ok(response) = &outcome
            && (response["replayed"] != true || maintenance.recovery_changed)
        {
            let recovery = if operation == RECOVERY && data["action"] == "request" {
                response
            } else {
                &response["recovery"]
            };
            if recovery["state"] == "pending" {
                notifications::publish_recovery(mysql, redis, user_id, recovery).await;
            }
        }
        return exchange_reply(outcome);
    }
    let outcome = mysql
        .with_transaction_options(options, async |transaction| {
            recheck_identity(transaction, user_id, runtime_id, instance_id).await?;
            if operation == RECOVERY {
                if !request_valid(operation, data) {
                    return Err(exchange_error(INVALID_REQUEST));
                }
                recovery_socket(transaction, user_id, runtime_id, data)
                    .await
                    .map(|(mut response, _)| {
                        response["success"] = json!(true);
                        response
                    })
                    .map_err(auth_exchange_error)
            } else if operation == OAUTH_REVOCATIONS {
                let after_id = revocations::parse_cursor(data).map_err(exchange_error)?;
                revocations::pending_on(transaction, user_id, runtime_id, after_id)
                    .await
                    .map_err(exchange_error)
            } else if matches!(operation, ACCOUNTS | EXECUTE | READ) {
                if !request_valid(operation, data) {
                    return Err(exchange_error(INVALID_REQUEST));
                }
                let result = if operation == ACCOUNTS {
                    execution::accounts_on(transaction, user_id, runtime_id, data).await
                } else if operation == EXECUTE {
                    execution::execute_on(transaction, user_id, runtime_id, data).await
                } else {
                    execution::read_on(transaction, user_id, runtime_id, data).await
                };
                result.map_err(auth_exchange_error)
            } else {
                Err(exchange_error(INVALID_OPERATION))
            }
        })
        .await;
    let mut reply = exchange_reply(outcome);
    if operation == EXECUTE
        && reply["error"]
            .as_str()
            .is_some_and(lifecycle_state::check_after_refusal)
    {
        reply["code"] = json!(lifecycle_state::AUTH_REQUIRED);
    }
    reply
}

async fn recovery_socket(
    transaction: &mut impl brz_mysql::MysqlTransaction,
    user_id: i64,
    device_id: &str,
    data: &Value,
) -> Result<(Value, bool), connections::AuthFailure> {
    use connections::AuthFailure;
    let binding = route::device_binding_on(transaction, user_id, device_id)
        .await
        .map_err(AuthFailure::from_reason)?;
    let source = recovery::device_source(&binding);
    match data["action"].as_str() {
        Some("pending") => Ok((
            recovery::pending(transaction, user_id, &source, data).await?,
            true,
        )),
        Some("claim") => recovery::claim(transaction, user_id, &source, data).await,
        Some("finish") => recovery::finish(transaction, user_id, &source, data).await,
        Some("request") => {
            if !data["connection_id"].is_string() && !data["account_id"].is_string() {
                return Err(AuthFailure::Refusal(
                    "plugin_auth_account_selection_required",
                ));
            }
            let target = json!({"installed_plugin_id":data["installed_plugin_id"],"connector_slug":data["connector_slug"],"account_id":data["account_id"],"connection_id":data["connection_id"]});
            let (row, _, _) =
                execution::resolve_on(transaction, user_id, device_id, &target).await?;
            if data["connection_id"].is_string() && data["connection_id"] != row.name {
                return Err(AuthFailure::Refusal("plugin_auth_connection_mismatch"));
            }
            if recovery::superseded(&row.json["spec"], data) {
                return Ok((json!({"state":"completed","connection_id":row.name}), true));
            }
            recovery::request(transaction, user_id, row).await
        }
        _ => Err(AuthFailure::Refusal(INVALID_REQUEST)),
    }
}

/// `_exchange_sync` re-resolves the route on its own session and rejects a
/// socket that no longer matches the persisted identity.
async fn recheck_identity<T: brz_mysql::MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    runtime_id: &str,
    instance_id: &str,
) -> Result<crate::device_identity::DeviceType, brz_mysql::MysqlError> {
    let current = route::identity_on(transaction, user_id, runtime_id)
        .await
        .map_err(|_| exchange_error(EXCHANGE_FAILED))?;
    let Some(current) = current else {
        return Err(exchange_error(STALE_DEVICE_SOCKET));
    };
    if current.runtime_device_id != runtime_id
        || current.runtime_instance_id.as_deref() != Some(instance_id)
    {
        return Err(exchange_error(STALE_DEVICE_SOCKET));
    }
    Ok(current.device_type)
}

fn exchange_error(code: &'static str) -> brz_mysql::MysqlError {
    brz_mysql::MysqlError::InvalidQuery {
        reason: code.to_owned(),
    }
}

fn auth_exchange_error(error: connections::AuthFailure) -> brz_mysql::MysqlError {
    exchange_error(match error {
        connections::AuthFailure::Refusal(code) => code,
        connections::AuthFailure::Internal => EXCHANGE_FAILED,
    })
}

fn exchange_reply(outcome: brz_mysql::MysqlResult<Value>) -> Value {
    match outcome {
        Ok(value) => value,
        Err(brz_mysql::MysqlError::InvalidQuery { reason }) if is_refusal(&reason) => {
            refused(&reason)
        }
        Err(_) => refused(EXCHANGE_FAILED),
    }
}

fn is_refusal(reason: &str) -> bool {
    reason == EXCHANGE_FAILED
        || reason == STALE_DEVICE_SOCKET
        || reason == INVALID_REQUEST
        || reason == INVALID_OPERATION
        || reason.starts_with("plugin_")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejections_carry_the_broker_shape() {
        assert_eq!(
            refused(DEVICE_NOT_REGISTERED),
            json!({"success": false, "error": "plugin_auth_device_not_registered"})
        );
        assert_eq!(
            refused(INVALID_OPERATION)["error"],
            "plugin_auth_invalid_operation"
        );
    }

    #[test]
    fn recorded_empty_operation_payloads_are_invalid_requests() {
        // Recording 20261109050515 sends `{}` (and `{"action":"status"}` for
        // local_lifecycle) for every plugin.auth event; the source's pydantic
        // models reject each before the operation service runs.
        for operation in [
            PREPARE,
            EXECUTE,
            READ,
            ENROLL,
            OAUTH_BEGIN,
            OAUTH_FINISH,
            OAUTH_REVOKE_BEGIN,
            OAUTH_REVOKE_FINISH,
            TRANSFER_STAGE,
            TRANSFER_PREPARE,
            TRANSFER_FINISH,
            TRANSFER_ABORT,
        ] {
            assert!(!request_valid(operation, &json!({})), "{operation}");
        }
        assert!(!request_valid(
            LOCAL_LIFECYCLE,
            &json!({"action": "status"})
        ));
    }

    #[test]
    fn unstaged_abort_requires_a_complete_attempt_precondition() {
        let id = "a".repeat(64);
        assert!(request_valid(TRANSFER_ABORT, &json!({"migration_id":id})));
        let request = json!({"migration_id":id,"expected_unstaged":true,"authorization_attempt_id":"b".repeat(64)});
        assert!(request_valid(TRANSFER_ABORT, &request));
        assert!(!request_valid(TRANSFER_FINISH, &request));
        for invalid in [
            json!({"migration_id":id,"expected_unstaged":true}),
            json!({"migration_id":id,"authorization_attempt_id":"b".repeat(64)}),
            json!({"migration_id":id,"expected_unstaged":false,"authorization_attempt_id":"b".repeat(64)}),
            json!({"migration_id":id,"expected_unstaged":true,"authorization_attempt_id":"invalid"}),
        ] {
            assert!(!request_valid(TRANSFER_ABORT, &invalid));
        }
    }

    #[test]
    fn well_formed_requests_match_the_source_models() {
        let id = "a".repeat(64);
        assert!(request_valid(PREPARE, &json!({"migration_id": id})));
        assert!(!request_valid(
            PREPARE,
            &json!({"migration_id": id, "extra": 1})
        ));
        assert!(!request_valid(
            PREPARE,
            &json!({"migration_id": "A".repeat(64)})
        ));
        assert!(request_valid(
            EXECUTE,
            &json!({"installed_plugin_id": 3, "connector_slug": "dingtalk-access"})
        ));
        assert!(request_valid(
            LOCAL_LIFECYCLE,
            &json!({"installed_plugin_id": 3, "connector_slug": "dws", "action": "login"})
        ));
        assert!(request_valid(
            READ,
            &json!({"connection_id": id, "installed_plugin_id": 3, "expected_revision": 1})
        ));
        assert!(!request_valid(
            READ,
            &json!({"connection_id": id, "installed_plugin_id": 3, "expected_revision": 0})
        ));
        assert!(request_valid(
            ENROLL,
            &json!({"migration_id": id, "account_id": "u", "credential": "{}", "account_label": ""})
        ));
        assert!(!request_valid(
            ENROLL,
            &json!({"migration_id": id, "account_id": "u", "credential": ""})
        ));
        let operation_id = "b".repeat(64);
        assert!(request_valid(
            OAUTH_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id,
                    "succeeded": false, "attempted": true})
        ));
        assert!(!request_valid(
            OAUTH_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id,
                    "succeeded": true, "attempted": false,
                    "account_id": "u", "credential": "{}"})
        ));
        assert!(!request_valid(OAUTH_FINISH, &json!({"connection_id": id})));
        assert!(request_valid(
            OAUTH_REVOKE_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id, "succeeded": true})
        ));
    }

    #[test]
    fn nullable_field_helpers_distinguish_absent_null_and_value() {
        for minimum in [0_usize, 1] {
            assert!(nullable_string(None, minimum, 256));
            assert!(nullable_string(Some(&Value::Null), minimum, 256));
            assert!(nullable_string(Some(&json!("u")), minimum, 256));
            assert!(!nullable_string(Some(&json!("")), 1, 256));
            assert!(!nullable_string(Some(&json!(1)), minimum, 256));
        }
        assert!(nullable_credential(None));
        assert!(nullable_credential(Some(&Value::Null)));
        assert!(nullable_credential(Some(&json!("{}"))));
        assert!(!nullable_credential(Some(&json!(""))));
        assert!(!credential(Some(&Value::Null)));
        // `PluginNativeEnrollment.account_label` is a plain `str`: omitted is
        // fine, explicit null is not.
        assert!(optional_string(None, 0, 256));
        assert!(!optional_string(Some(&Value::Null), 0, 256));
        assert!(optional_string(Some(&json!("")), 0, 256));
    }

    #[test]
    fn explicit_nulls_follow_the_source_optional_fields() {
        let id = "a".repeat(64);
        let operation_id = "b".repeat(64);
        // `PluginNativeAccounts`: installed_plugin_id + connector_slug only.
        assert!(request_valid(
            ACCOUNTS,
            &json!({"installed_plugin_id": 3, "connector_slug": "dingtalk"})
        ));
        assert!(!request_valid(
            ACCOUNTS,
            &json!({"installed_plugin_id": 3, "connector_slug": "dingtalk", "account_id": "a:b"})
        ));
        assert!(!request_valid(
            ACCOUNTS,
            &json!({"installed_plugin_id": 0, "connector_slug": "dingtalk"})
        ));
        // `PluginNativeExecution.account_id: str | None = None`.
        assert!(request_valid(
            EXECUTE,
            &json!({"installed_plugin_id": 3, "connector_slug": "dws", "account_id": null})
        ));
        assert!(request_valid(
            OAUTH_BEGIN,
            &json!({"installed_plugin_id": 3, "connector_slug": "dws", "account_id": null})
        ));
        // `PluginOAuthFinish` may carry explicit nulls for a failed operation.
        assert!(request_valid(
            OAUTH_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id,
                    "succeeded": false, "attempted": true,
                    "account_id": null, "credential": null})
        ));
        // A successful operation still requires both values.
        assert!(!request_valid(
            OAUTH_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id,
                    "succeeded": true, "attempted": true,
                    "account_id": null, "credential": null})
        ));
        assert!(!request_valid(
            OAUTH_FINISH,
            &json!({"connection_id": id, "operation_id": operation_id,
                    "succeeded": true, "attempted": true,
                    "account_id": "", "credential": "{}"})
        ));
        // `PluginNativeEnrollment.account_label: str = ""` rejects an explicit
        // null; the key may be omitted.
        assert!(request_valid(
            ENROLL,
            &json!({"migration_id": id, "account_id": "u", "credential": "{}"})
        ));
        assert!(!request_valid(
            ENROLL,
            &json!({"migration_id": id, "account_id": "u", "account_label": null,
                    "credential": "{}"})
        ));
        assert!(!request_valid(
            ENROLL,
            &json!({"migration_id": id, "account_id": "u", "account_label": "",
                    "credential": null})
        ));
    }
}

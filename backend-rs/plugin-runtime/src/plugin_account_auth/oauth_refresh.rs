// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Device-bound, single-use OAuth refresh leases.

use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};

use super::connections::{self, AuthFailure};
use super::credential_cipher::CredentialCipher;
use super::{execution, migrations, native_credential, revocations, route, transfers};

const RECONNECT: AuthFailure = AuthFailure::Refusal("plugin_auth_reconnect_required");

#[derive(Clone, Copy)]
pub(super) enum MaintenancePlan {
    Cleanup,
    Request,
}

pub(super) struct FinishResult {
    pub response: Value,
    pub maintenance: Option<MaintenancePlan>,
    pub replayed: bool,
}

pub(super) fn finished(spec: &Value, replayed: bool) -> FinishResult {
    let state = spec["oauthRefresh"]["state"].as_str().unwrap_or_default();
    let recovery = &spec["authRecovery"];
    let maintenance = if spec["status"] != "connected" {
        None
    } else if state == "finished" && completed_recovery(spec) {
        Some(MaintenancePlan::Cleanup)
    } else if state == "uncertain"
        && (!recovery["request_id"].is_string()
            || recovery["credential_generation"].as_i64()
                != Some(super::lifecycle_state::generation(spec))
            || recovery["state"] == "unavailable")
    {
        Some(MaintenancePlan::Request)
    } else {
        None
    };
    FinishResult {
        response: json!({"success":true,"state":state,"replayed":replayed}),
        maintenance,
        replayed,
    }
}

fn completed_recovery(spec: &Value) -> bool {
    let recovery = &spec["authRecovery"];
    recovery["queue_name"].is_string()
        && recovery["state"] == "completed"
        && recovery["credential_generation"]
            .as_i64()
            .is_some_and(|generation| generation < super::lifecycle_state::generation(spec))
}

pub(super) struct MaintenanceResult {
    pub releasable: bool,
    pub recovery_changed: bool,
}

impl Default for MaintenanceResult {
    fn default() -> Self {
        Self {
            releasable: true,
            recovery_changed: false,
        }
    }
}

pub(super) async fn begin_on<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    device_id: &str,
    data: &Value,
) -> Result<Value, AuthFailure> {
    connections::coordinate_owner(transaction, lease, user_id).await?;
    let (row, package, credential) =
        execution::resolve_on(transaction, user_id, device_id, data).await?;
    let mut document = row.json.clone();
    let spec = &mut document["spec"];
    let account = spec["accountId"].as_str().ok_or(AuthFailure::Internal)?;
    let transfer =
        json!({"source_identity":spec["sourceIdentity"],"connector_slug":spec["connectorSlug"]});
    transfers::require_no_pending_transfer(transaction, user_id, &transfer, account).await?;
    let definition = &package["auth_definition"];
    if definition["credentialType"] != "oauth2"
        || !definition["oauth2"]
            .as_array()
            .is_some_and(|operations| operations.iter().any(|op| op == "refresh"))
    {
        return Err(AuthFailure::Refusal("plugin_auth_operation_unsupported"));
    }
    let payload = native_credential::oauth_payload(&credential)?;
    let now = revocations::unix_seconds();
    if !execution::requires_refresh(&payload, now) {
        return Ok(json!({"success":true,"state":"ready"}));
    }
    let operation = &spec["oauthRefresh"];
    let state = operation["state"].as_str();
    if state == Some("in_flight")
        && operation["expiresAt"]
            .as_f64()
            .is_some_and(|expires| expires > now)
    {
        return Err(AuthFailure::Refusal("plugin_auth_refresh_in_progress"));
    }
    if !has_refresh_token(&payload) || matches!(state, Some("in_flight" | "uncertain")) {
        let (recovery, replayed) =
            super::recovery::after_refresh_failure(transaction, user_id, row).await?;
        return Ok(
            json!({"success":false,"error":"plugin_auth_reconnect_required", "recovery":recovery,"replayed":replayed}),
        );
    }
    let binding = route::device_binding_on(transaction, user_id, device_id)
        .await
        .map_err(AuthFailure::from_reason)?;
    let id = migrations::random_token_hex();
    spec["oauthRefresh"] = json!({"id":id,"state":"in_flight",
        "deviceId":binding.logical_device_id,"binding":binding.document,"expiresAt":now as i64 + 90});
    connections::advance_on(transaction, lease, row.id, &mut document).await?;
    Ok(json!({"success":true,"state":"claimed","operation_id":id,
        "connection_id":row.name,"package":package,"credential":credential}))
}

pub(super) async fn finish_on<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    device_id: &str,
    data: &Value,
) -> Result<FinishResult, AuthFailure> {
    connections::coordinate_owner(transaction, lease, user_id).await?;
    let name = data["connection_id"]
        .as_str()
        .ok_or(AuthFailure::Internal)?;
    let row = connections::find_connection(transaction, user_id, name)
        .await?
        .ok_or(AuthFailure::Refusal("plugin_auth_connection_not_found"))?;
    let binding = route::device_binding_on(transaction, user_id, device_id)
        .await
        .map_err(AuthFailure::from_reason)?;
    let mut document = row.json.clone();
    let spec = &mut document["spec"];
    let operation = &spec["oauthRefresh"];
    if operation["id"] != data["operation_id"]
        || operation["deviceId"] != binding.logical_device_id
        || operation["binding"] != binding.document
    {
        return Err(AuthFailure::Refusal("plugin_auth_operation_mismatch"));
    }
    if operation["state"] == "finished" {
        return Ok(finished(spec, true));
    }
    let succeeded = data["succeeded"] == true;
    let attempted = data["attempted"].as_bool().unwrap_or(true);
    if !succeeded
        && ((operation["state"] == "uncertain" && attempted)
            || (operation["state"] == "cancelled" && !attempted))
    {
        return Ok(finished(spec, true));
    }
    let revocation = &spec["oauthRevocation"];
    let revoking = spec["status"] == "disconnected"
        && matches!(revocation["state"].as_str(), Some("pending" | "attention"))
        && revocation["refreshOperation"] == data["operation_id"];
    if !revoking {
        execution::require_connected(spec)?;
        connections::current_plugin(transaction, user_id, spec).await?;
    }
    let now = revocations::unix_seconds();
    if operation["state"] != "in_flight"
        || (!revoking
            && operation["expiresAt"]
                .as_f64()
                .is_none_or(|expires| expires <= now))
    {
        return Err(RECONNECT);
    }
    if succeeded {
        let payload = refresh_result(data, &spec["accountId"], now)?;
        let encrypted = CredentialCipher::from_environment()?.encrypt(
            &crate::json_compat::python_json_value(&payload),
            &connections::credential_context(user_id, spec),
        )?;
        if revoking {
            spec["oauthRevocation"]["credential"] = encrypted;
        } else {
            let previous = spec.clone();
            super::lifecycle_state::replaced(
                spec,
                &previous,
                &crate::json_compat::python_json_value(&payload),
                None,
            );
            spec["credential"] = encrypted;
        }
    }
    if revoking {
        let known = succeeded || !attempted;
        let revocation = &mut spec["oauthRevocation"];
        revocation["state"] = json!(if known { "pending" } else { "attention" });
        revocation["waitUntil"] = json!(0);
        revocation["refreshOperation"] = if known {
            Value::Null
        } else {
            data["operation_id"].clone()
        };
    }
    let state = if succeeded {
        "finished"
    } else if attempted {
        "uncertain"
    } else {
        "cancelled"
    };
    spec["oauthRefresh"]["state"] = json!(state);
    connections::advance_on(transaction, lease, row.id, &mut document).await?;
    Ok(finished(&document["spec"], false))
}

/// Queue maintenance must never roll back a provider's committed refresh result.
/// Retain the same installation lease across both transactions, including replays.
pub(super) async fn maintain_after_finish(
    mysql: &brz_mysql::MysqlService,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    data: &Value,
    response: &mut Value,
    plan: MaintenancePlan,
) -> MaintenanceResult {
    let mut callback_failed = None;
    let outcome = tokio::time::timeout_at(
        lease.deadline,
        mysql.with_transaction_options(
            brz_mysql::MysqlTransactionOptions::default()
                .with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                let result = async {
                    connections::coordinate_owner(tx, lease, user_id)
                        .await
                        .map_err(super::auth_exchange_error)?;
                    let policy = lease.read_revision(tx).await?;
                    let revisions = lease.read_plugin_revisions(tx).await?;
                    let result = maintain_on(tx, lease, user_id, data, plan)
                        .await
                        .map_err(super::auth_exchange_error)?;
                    if let Some((_, false)) = &result {
                        lease.commit_plugin_revisions(tx, revisions).await?;
                    }
                    lease.validate_policy_revision(tx, policy).await?;
                    Ok(result)
                }
                .await;
                callback_failed = Some(result.is_err());
                result
            },
        ),
    )
    .await;
    let releasable = match &outcome {
        Ok(Ok(_)) => true,
        Ok(Err(
            brz_mysql::MysqlError::TransactionRollback { .. }
            | brz_mysql::MysqlError::QueryTimedOut,
        ))
        | Err(_) => false,
        Ok(Err(_)) => callback_failed != Some(false),
    };
    let mut result = MaintenanceResult {
        releasable,
        recovery_changed: false,
    };
    match outcome {
        Ok(Ok(Some((recovery, replayed)))) => {
            if !recovery.is_null() {
                result.recovery_changed = !replayed;
                response["recovery"] = recovery;
            }
        }
        Ok(Ok(None)) => {}
        _ => tracing::warn!(
            user_id,
            "Plugin refresh committed; recovery maintenance deferred"
        ),
    }
    result
}

async fn maintain_on(
    tx: &mut impl MysqlTransaction,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    data: &Value,
    plan: MaintenancePlan,
) -> Result<Option<(Value, bool)>, AuthFailure> {
    let name = data["connection_id"]
        .as_str()
        .ok_or(AuthFailure::Internal)?;
    let Some(row) = connections::find_connection(tx, user_id, name).await? else {
        return Ok(None);
    };
    let spec = &row.json["spec"];
    if spec["oauthRefresh"]["id"] != data["operation_id"] || spec["status"] != "connected" {
        return Ok(None);
    }
    match (plan, spec["oauthRefresh"]["state"].as_str()) {
        (MaintenancePlan::Cleanup, Some("finished")) if completed_recovery(spec) => {
            super::recovery::retire_pending(tx, user_id, spec).await?;
            let mut document = row.json;
            document["spec"]["authRecovery"]
                .as_object_mut()
                .ok_or(AuthFailure::Internal)?
                .remove("queue_name");
            connections::advance_on(tx, lease, row.id, &mut document).await?;
            Ok(Some((Value::Null, false)))
        }
        (MaintenancePlan::Request, Some("uncertain")) => {
            super::recovery::after_refresh_failure(tx, user_id, row)
                .await
                .map(Some)
        }
        _ => Ok(None),
    }
}

fn refresh_result(data: &Value, account: &Value, now: f64) -> Result<Value, AuthFailure> {
    let raw = data["credential"].as_str().ok_or(AuthFailure::Internal)?;
    let payload = native_credential::oauth_payload(raw)?;
    if &data["account_id"] != account
        || execution::requires_refresh(&payload, now)
        || payload.get("expires_at").is_none()
        || !has_refresh_token(&payload)
    {
        return Err(AuthFailure::Refusal("plugin_auth_invalid_refresh_result"));
    }
    Ok(payload)
}

fn has_refresh_token(payload: &Value) -> bool {
    payload["refresh_token"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_refresh_receipt_only_cleans_recovery_completed_by_a_newer_credential() {
        let mut spec = json!({"status":"connected","credentialGeneration":2,
            "oauthRefresh":{"state":"finished"},
            "authRecovery":{"queue_name":"queue","credential_generation":1,"state":"completed"}});
        assert!(matches!(
            finished(&spec, true).maintenance,
            Some(MaintenancePlan::Cleanup)
        ));
        spec["authRecovery"]["credential_generation"] = json!(2);
        spec["authRecovery"]["state"] = json!("pending");
        assert!(finished(&spec, true).maintenance.is_none());
        assert!(!completed_recovery(&spec));
    }

    #[test]
    fn oauth_refresh_requires_the_same_account_and_a_usable_replacement() {
        let mut data = json!({"account_id":"mine","credential":
            r#"{"access_token":"fixture","refresh_token":"fixture","expires_at":131}"#});
        assert!(refresh_result(&data, &json!("mine"), 100.0).is_ok());
        let refusal = Err(AuthFailure::Refusal("plugin_auth_invalid_refresh_result"));
        assert_eq!(refresh_result(&data, &json!("another"), 100.0), refusal);
        assert_eq!(refresh_result(&data, &json!("mine"), 101.0), refusal);
        data["credential"] = json!(r#"{"access_token":"fixture","expires_at":900}"#);
        assert_eq!(refresh_result(&data, &json!("mine"), 100.0), refusal);
    }
}

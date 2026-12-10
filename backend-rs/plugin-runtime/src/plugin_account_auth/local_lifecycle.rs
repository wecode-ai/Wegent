// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Local-login policy state for account-owned plugin authentication.
//!
//! Source: `app/services/plugin_auth_local_lifecycle.py:30-52`
//! (`policy_query`, `local_sync_enabled`, `local_login_pending`). The policy is
//! one `ConnectorLocalAuthPolicy` Kind per account source identity and
//! connector slug, named by the source's `sha256("{source}\n{slug}")`.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

use crate::plugins_marketplace::db::KIND_COLUMNS;

use super::connections::{self, AuthFailure, CONNECTION_NAMESPACE, spec_string_equals};
use crate::device_identity::DeviceKindRow;
use crate::json_compat::python_json_value;

/// `LOCAL_POLICY_KIND`.
const LOCAL_POLICY_KIND: &str = "ConnectorLocalAuthPolicy";

/// `policy_query`: the caller's active local policy for one source + slug.
fn policy_query() -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.namespace = \
         '{CONNECTION_NAMESPACE}' AND kinds.kind = '{LOCAL_POLICY_KIND}' AND kinds.name = ? AND \
         kinds.is_active IS true LIMIT 1"
    )
}

/// The policy row's stored document (`kinds.json`).
#[derive(Debug, FromMysqlRow)]
struct LocalPolicyRow {
    #[mysql(rename = "kinds_json")]
    json: Value,
}

/// `policy_query`'s `name`: `sha256(f"{source}\n{slug}")`, hex encoded.
#[allow(
    dead_code,
    reason = "used by the plugin auth migration create/resume port in the next stage"
)]
pub(crate) fn policy_name(source: &str, slug: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(source.as_bytes());
    hasher.update(b"\n");
    hasher.update(slug.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// `local_sync_enabled`: an absent policy row keeps synchronization enabled.
#[allow(
    dead_code,
    reason = "used by the plugin auth migration create/resume port in the next stage"
)]
pub(crate) async fn local_sync_enabled<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    source: &str,
    slug: &str,
) -> MysqlResult<bool> {
    let name = policy_name(source, slug);
    let row: Option<LocalPolicyRow> = transaction
        .fetch_optional(policy_query(), (user_id, name))
        .await?;
    Ok(row.is_none_or(|row| sync_enabled(&row.json)))
}

/// `row.json["spec"]["enabled"] is True`.
#[allow(dead_code, reason = "used by the local policy predicates")]
pub(crate) fn sync_enabled(document: &Value) -> bool {
    document.get("spec").and_then(|spec| spec.get("enabled")) == Some(&Value::Bool(true))
}

/// `local_login_pending`: the policy remembers this device's binding as a
/// pending local login.
#[allow(
    dead_code,
    reason = "used by the plugin auth migration create/resume port in the next stage"
)]
pub(crate) async fn local_login_pending<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i64,
    source: &str,
    slug: &str,
    logical: &str,
    binding: &Value,
) -> MysqlResult<bool> {
    let name = policy_name(source, slug);
    let row: Option<LocalPolicyRow> = transaction
        .fetch_optional(policy_query(), (user_id, name))
        .await?;
    Ok(row.is_some_and(|row| login_pending(&row.json, logical, binding)))
}

/// `row.json["spec"].get("pendingLogins", {}).get(logical) == binding`.
#[allow(dead_code, reason = "used by the local policy predicates")]
pub(crate) fn login_pending(document: &Value, logical: &str, binding: &Value) -> bool {
    document
        .get("spec")
        .and_then(|spec| spec.get("pendingLogins"))
        .and_then(|pending| pending.get(logical))
        .is_some_and(|value| value == binding)
}

pub(super) async fn authorization_pending(
    transaction: &mut impl MysqlTransaction,
    user: i64,
    source: &str,
    slug: &str,
    binding: &super::route::DeviceBinding,
) -> Result<Option<Value>, AuthFailure> {
    let row: Option<LocalPolicyRow> = transaction
        .fetch_optional(policy_query(), (user, policy_name(source, slug)))
        .await
        .map_err(|_| AuthFailure::Internal)?;
    Ok(row.and_then(|row| {
        if !login_pending(&row.json, &binding.logical_device_id, &binding.document) {
            return None;
        }
        let spec = &row.json["spec"];
        let mut target = json!({
            "generation":spec["pendingLoginGenerations"][&binding.logical_device_id],
            "account_id":spec["pendingLoginTargets"][&binding.logical_device_id]["account_id"]
        });
        let proof = &row.json["spec"]["pendingAuthorizationAttempts"][&binding.logical_device_id];
        if proof["binding"] == binding.document
            && proof["id"].is_string()
            && proof["account_id"].is_string()
        {
            target["id"] = proof["id"].clone();
            target["account_id"] = proof["account_id"].clone();
        }
        Some(target)
    }))
}

pub(super) async fn validate_authorization(
    tx: &mut impl MysqlTransaction,
    user: i64,
    spec: &Value,
) -> Result<(), AuthFailure> {
    // A legacy login records user intent, not evidence of a new OAuth grant.
    // Only intents carrying a proof must revalidate it at consumption time.
    if spec["local_login"] != true
        || spec["auth_definition"]["credentialType"] != "oauth2"
        || spec["authorization_attempt_id"].is_null()
        || spec["state"] == "completed"
    {
        return Ok(());
    }
    let binding = super::route::DeviceBinding {
        logical_device_id: spec["device_id"]
            .as_str()
            .ok_or(AuthFailure::Internal)?
            .to_owned(),
        document: spec["binding"].clone(),
    };
    let proof = authorization_pending(
        tx,
        user,
        spec["source_identity"]
            .as_str()
            .ok_or(AuthFailure::Internal)?,
        spec["connector_slug"]
            .as_str()
            .ok_or(AuthFailure::Internal)?,
        &binding,
    )
    .await?;
    if proof.is_none_or(|proof| {
        proof["id"] != spec["authorization_attempt_id"]
            || proof["account_id"] != spec["expected_account_id"]
    }) {
        return Err(AuthFailure::Refusal("plugin_auth_reconnect_required"));
    }
    Ok(())
}

async fn replayed_login(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &str,
    slug: &str,
    binding: &super::route::DeviceBinding,
    target: &Value,
    account: Option<&str>,
) -> Result<bool, AuthFailure> {
    let Some(attempt) = target["authorization_attempt_id"].as_str() else {
        return Ok(false);
    };

    let row: Option<LocalPolicyRow> = tx
        .fetch_optional(policy_query(), (user, policy_name(source, slug)))
        .await
        .map_err(|_| AuthFailure::Internal)?;
    let spec = row
        .as_ref()
        .map(|row| &row.json["spec"])
        .unwrap_or(&Value::Null);
    if spec["lastAuthorizationAttempts"][&binding.logical_device_id] != attempt {
        super::login_attempts::reserve(
            tx,
            user,
            source,
            slug,
            &json!({"kind":"device","id":binding.logical_device_id}),
            attempt,
        )
        .await?;
        return Ok(false);
    }
    if spec["enabled"] != true
        || !row.as_ref().is_some_and(|row| {
            login_pending(&row.json, &binding.logical_device_id, &binding.document)
        })
        || spec["pendingAuthorizationAttempts"][&binding.logical_device_id]["id"] != attempt
    {
        return Err(AuthFailure::Refusal("plugin_auth_migration_expired"));
    }
    if spec["pendingAuthorizationAttempts"][&binding.logical_device_id]["account_id"].as_str()
        != account
        || spec["pendingLoginTargets"][&binding.logical_device_id]["connection_id"]
            != target["connection_id"]
    {
        return Err(AuthFailure::Refusal("plugin_auth_account_mismatch"));
    }
    Ok(true)
}

async fn record_authorization(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &str,
    slug: &str,
    binding: &super::route::DeviceBinding,
    target: &Value,
    account: Option<&str>,
) -> Result<(), AuthFailure> {
    let row: DeviceKindRow = tx
        .fetch_one(policy_query(), (user, policy_name(source, slug)))
        .await
        .map_err(|_| AuthFailure::Internal)?;
    let mut document = row.json;
    let spec = &mut document["spec"];
    for field in ["pendingLoginGenerations", "pendingLoginTargets"] {
        if !spec[field].is_object() {
            spec[field] = json!({});
        }
    }
    spec["pendingLoginGenerations"][&binding.logical_device_id] =
        json!(super::migrations::random_token_hex());
    spec["pendingLoginTargets"][&binding.logical_device_id] =
        json!({"account_id":account,"connection_id":target["connection_id"]});
    let previous_proof = spec["pendingAuthorizationAttempts"][&binding.logical_device_id].clone();
    if !spec["pendingAuthorizationAttempts"].is_object() {
        spec["pendingAuthorizationAttempts"] = json!({});
    }
    spec["pendingAuthorizationAttempts"]
        .as_object_mut()
        .ok_or(AuthFailure::Internal)?
        .remove(&binding.logical_device_id);
    if let Some(id) = target["authorization_attempt_id"].as_str() {
        if !spec["lastAuthorizationAttempts"].is_object() {
            spec["lastAuthorizationAttempts"] = json!({});
        }
        if spec["lastAuthorizationAttempts"][&binding.logical_device_id] != id {
            spec["pendingAuthorizationAttempts"][&binding.logical_device_id] =
                json!({"id":id,"account_id":account,"binding":binding.document});
            spec["lastAuthorizationAttempts"][&binding.logical_device_id] = json!(id);
        } else if previous_proof["id"] == id
            && previous_proof["account_id"].as_str() == account
            && previous_proof["binding"] == binding.document
        {
            spec["pendingAuthorizationAttempts"][&binding.logical_device_id] = previous_proof;
        }
    }
    tx.execute("UPDATE kinds SET json=?,updated_at=NOW() WHERE id=? AND user_id=? AND kind='ConnectorLocalAuthPolicy' AND namespace='plugin-auth' AND name=?",(document,row.id,user,row.name)).await.map_err(|_| AuthFailure::Internal)?;
    Ok(())
}

pub(super) async fn finish_login<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    source: &Value,
) -> Result<(), super::connections::AuthFailure> {
    use super::connections::AuthFailure;
    use crate::device_identity::DeviceKindRow;

    let identity = source["source_identity"]
        .as_str()
        .ok_or(AuthFailure::Internal)?;
    let slug = source["connector_slug"]
        .as_str()
        .ok_or(AuthFailure::Internal)?;
    let device = source["device_id"].as_str().ok_or(AuthFailure::Internal)?;
    let row: Option<DeviceKindRow> = transaction
        .fetch_optional(policy_query(), (user_id, policy_name(identity, slug)))
        .await
        .map_err(|_| AuthFailure::Internal)?;
    if let Some(mut row) = row
        && login_pending(&row.json, device, &source["binding"])
        && row.json["spec"]["pendingLoginGenerations"][device] == source["login_generation"]
    {
        row.json["spec"]["pendingLogins"]
            .as_object_mut()
            .ok_or(AuthFailure::Internal)?
            .remove(device);
        if let Some(proofs) = row.json["spec"]["pendingAuthorizationAttempts"].as_object_mut() {
            proofs.remove(device);
        }
        for field in ["pendingLoginGenerations", "pendingLoginTargets"] {
            if let Some(values) = row.json["spec"][field].as_object_mut() {
                values.remove(device);
            }
        }
        let document = crate::json_compat::python_json_value(&row.json);
        lease
            .verify_owned()
            .await
            .map_err(|_| AuthFailure::Internal)?;
        transaction
            .execute(
                "UPDATE kinds SET json=?, updated_at=now() WHERE id=?",
                (document.as_str(), row.id),
            )
            .await
            .map_err(|_| AuthFailure::Internal)?;
    }
    Ok(())
}

pub(super) struct LifecycleRequest<'a> {
    pub plugin_id: i64,
    pub slug: &'a str,
    pub action: &'a str,
    pub target: &'a Value,
}

pub(super) async fn exchange_on<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    device_id: &str,
    request: LifecycleRequest<'_>,
) -> Result<Value, AuthFailure> {
    use crate::device_identity::DeviceType;

    let LifecycleRequest {
        plugin_id,
        slug,
        action,
        target,
    } = request;
    connections::coordinate_owner(transaction, lease, user_id).await?;
    let local = super::route::identity_on(transaction, user_id, device_id)
        .await
        .map_err(|_| AuthFailure::Internal)?
        .is_some_and(|identity| {
            matches!(identity.device_type, DeviceType::Local | DeviceType::App)
        });
    if !local {
        return Err(AuthFailure::Refusal("plugin_auth_local_device_required"));
    }
    let plugin = if action == "logout" {
        connections::installed_plugin(transaction, user_id, plugin_id).await?
    } else {
        connections::plugin(transaction, user_id, plugin_id, slug)
            .await?
            .0
    };
    let spec = &plugin.json["spec"];
    let supports_local = spec["components"]["connectors"]
        .as_array()
        .is_some_and(|connectors| {
            connectors.iter().any(|connector| {
                connector["slug"] == slug
                    && crate::json_compat::python_truthy(&connector["localAuth"])
            })
        });
    if action != "logout" && !supports_local {
        return Err(AuthFailure::Refusal("plugin_auth_not_supported"));
    }
    let source = connections::source_identity(&spec["source"]);
    if action == "login" {
        let mut expected_account = target["account_id"].as_str().map(str::to_owned);
        if let Some(name) = target["connection_id"].as_str() {
            let row = connections::find_connection(transaction, user_id, name)
                .await?
                .ok_or(AuthFailure::Refusal("plugin_auth_connection_not_found"))?;
            let connection = &row.json["spec"];
            if connection["installedPluginId"] != plugin_id
                || connection["sourceIdentity"] != source
                || connection["connectorSlug"] != slug
                || expected_account
                    .as_ref()
                    .is_some_and(|account| connection["accountId"] != *account)
            {
                return Err(AuthFailure::Refusal("plugin_auth_account_mismatch"));
            }
            expected_account = connection["accountId"].as_str().map(str::to_owned);
        }
        let binding = super::route::device_binding_on(transaction, user_id, device_id)
            .await
            .map_err(AuthFailure::from_reason)?;
        if replayed_login(
            transaction,
            user_id,
            &source,
            slug,
            &binding,
            target,
            expected_account.as_deref(),
        )
        .await?
        {
            return Ok(json!({"success":true,"status":"ok","replayed":true}));
        }
        set_policy(transaction, lease, user_id, &source, slug, Some(&binding)).await?;
        record_authorization(
            transaction,
            user_id,
            &source,
            slug,
            &binding,
            target,
            expected_account.as_deref(),
        )
        .await?;
        super::migrations::create(
            transaction,
            lease,
            user_id,
            &super::migrations::MigrationCreate {
                installed_plugin_id: plugin_id,
                connector_slug: slug.to_owned(),
                device_id: device_id.to_owned(),
                expected_revision: 0,
                expected_account_id: expected_account,
                operation: super::migrations::MigrationOperation::Export,
            },
            true,
            true,
        )
        .await?;
        return Ok(json!({"success": true, "status": "ok"}));
    }
    if action == "logout" {
        let rows = connections::connection_rows(transaction, user_id, &source, slug, None)
            .await
            .map_err(|_| AuthFailure::Internal)?;
        logout(transaction, lease, user_id, device_id, &source, slug, rows).await?;
        return Ok(json!({"success": true, "status": "ok"}));
    }
    let rows = if let Some(name) = target["connection_id"].as_str() {
        let row = connections::find_connection(transaction, user_id, name)
            .await?
            .ok_or(AuthFailure::Refusal("plugin_auth_connection_not_found"))?;
        if row.json["spec"]["sourceIdentity"] != source
            || row.json["spec"]["connectorSlug"] != slug
            || target["account_id"]
                .as_str()
                .is_some_and(|account| row.json["spec"]["accountId"] != account)
        {
            return Err(AuthFailure::Refusal("plugin_auth_account_mismatch"));
        }
        vec![row]
    } else {
        connections::connection_rows(
            transaction,
            user_id,
            &source,
            slug,
            target["account_id"].as_str(),
        )
        .await
        .map_err(|_| AuthFailure::Internal)?
    };
    if !local_sync_enabled(transaction, user_id, &source, slug)
        .await
        .map_err(|_| AuthFailure::Internal)?
    {
        let mut result = super::lifecycle_state::disabled("plugin_auth_sync_disabled");
        result["success"] = json!(true);
        return Ok(result);
    }
    let binding = super::route::device_binding_on(transaction, user_id, device_id)
        .await
        .map_err(AuthFailure::from_reason)?;
    if rows
        .iter()
        .filter(|row| {
            row.json["spec"]["status"] == "connected"
                && row.json["spec"]["deviceGrants"].get(&binding.logical_device_id)
                    == Some(&binding.document)
        })
        .take(2)
        .count()
        > 1
    {
        return Ok(
            json!({"success":true,"status":"error","managedState":"unavailable","probeOutcome":"confirmed","reasonCode":"plugin_auth_account_selection_required","actionScope":"managed"}),
        );
    }
    for row in &rows {
        let spec = &row.json["spec"];
        if spec["status"] == "connected"
            && spec["deviceGrants"].get(&binding.logical_device_id) == Some(&binding.document)
        {
            connections::current_plugin(transaction, user_id, spec).await?;
            let mut result = super::lifecycle_state::projected_current(
                user_id,
                spec,
                &row.name,
                super::revocations::unix_seconds(),
            )?;
            result["success"] = json!(true);
            return Ok(result);
        }
    }
    if !rows.is_empty() {
        let disconnected = rows
            .iter()
            .any(|row| row.json["spec"]["status"] == "disconnected");
        let mut result = super::lifecycle_state::disabled(if disconnected {
            "plugin_auth_disconnected"
        } else {
            "plugin_auth_device_not_granted"
        });
        result["success"] = json!(true);
        return Ok(result);
    }
    Ok(json!({"success": true, "status": Value::Null}))
}

pub async fn set_policy<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    source: &str,
    slug: &str,
    binding: Option<&super::route::DeviceBinding>,
) -> Result<(), AuthFailure> {
    let name = policy_name(source, slug);
    let row: Option<DeviceKindRow> = transaction
        .fetch_optional(policy_query(), (user_id, name.as_str()))
        .await
        .map_err(|_| AuthFailure::Internal)?;
    let mut pending = serde_json::Map::new();
    if let Some(binding) = binding {
        pending = row
            .as_ref()
            .and_then(|row| row.json["spec"]["pendingLogins"].as_object())
            .cloned()
            .unwrap_or_default();
        pending.insert(binding.logical_device_id.clone(), binding.document.clone());
    }
    let previous = row.as_ref().map(|row| &row.json["spec"]);
    let document = python_json_value(&policy_document(previous, binding.is_some(), pending)?);
    lease
        .verify_owned()
        .await
        .map_err(|_| AuthFailure::Internal)?;
    if let Some(row) = row {
        transaction
            .execute(
                "UPDATE kinds SET json=?,updated_at=now() WHERE id=?",
                (document.as_str(), row.id),
            )
            .await
    } else {
        transaction.execute(
            "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at)
             VALUES (?,'ConnectorLocalAuthPolicy',?,'plugin-auth',?,true,now(),now())",
            (user_id,name.as_str(),document.as_str()),
        ).await
    }
    .map_err(|_| AuthFailure::Internal)?;
    Ok(())
}

fn policy_document(
    previous: Option<&Value>,
    enabled: bool,
    pending: serde_json::Map<String, Value>,
) -> Result<Value, AuthFailure> {
    let mut spec = json!({"enabled":enabled,"pendingLogins":pending});
    if let Some(previous) = previous {
        if let Some(native) = previous.get("pendingNativeLogins") {
            spec["pendingNativeLogins"] = if enabled { native.clone() } else { json!({}) };
        }
        for key in [
            "pendingNativeLoginTargets",
            "pendingAuthorizationAttempts",
            "pendingLoginGenerations",
            "pendingLoginTargets",
        ] {
            if let Some(value) = previous.get(key) {
                spec[key] = if enabled { value.clone() } else { json!({}) };
            }
        }
        for key in [
            "lastNativeAuthorizationAttempts",
            "lastAuthorizationAttempts",
        ] {
            if let Some(value) = previous.get(key) {
                spec[key] = value.clone();
            }
        }
        if let Some(revision) = previous.get("revision") {
            spec["revision"] = json!(
                revision
                    .as_i64()
                    .filter(|v| *v >= 0 && *v < i64::MAX)
                    .ok_or(AuthFailure::Refusal("plugin_auth_revision_conflict"))?
                    + 1
            );
        }
    }
    Ok(json!({"spec":spec}))
}

async fn logout<T: MysqlTransaction>(
    transaction: &mut T,
    lease: &super::automation::Lease<'_>,
    user_id: i64,
    device_id: &str,
    source: &str,
    slug: &str,
    rows: Vec<DeviceKindRow>,
) -> Result<(), AuthFailure> {
    let filter = format!(
        "user_id=? AND namespace='{CONNECTION_NAMESPACE}' AND is_active IS true AND {} AND {}",
        spec_string_equals("source_identity"),
        spec_string_equals("connector_slug")
    );
    let pending: Option<(i64,)> = transaction
        .fetch_optional(
            format!("SELECT id FROM kinds WHERE kind='ConnectorTransfer' AND {filter} LIMIT 1"),
            (user_id, source, slug),
        )
        .await
        .map_err(|_| AuthFailure::Internal)?;
    if pending.is_some() {
        return Err(AuthFailure::Refusal("plugin_auth_transfer_pending"));
    }
    set_policy(transaction, lease, user_id, source, slug, None).await?;
    transaction.execute(
        format!("UPDATE kinds SET is_active=false,updated_at=now() WHERE kind='ConnectorMigration' AND {filter}"),
        (user_id, source, slug),
    ).await.map_err(|_| AuthFailure::Internal)?;
    for row in rows
        .into_iter()
        .filter(|row| row.json["spec"]["status"] == "connected")
    {
        let mut document = row.json;
        let spec = &mut document["spec"];
        super::recovery::retire_pending(transaction, user_id, spec).await?;
        if spec["authRecovery"].is_object() {
            spec["authRecovery"]["state"] = json!("cancelled");
        }
        if spec["credentialType"] == "oauth2" {
            let binding = super::route::device_binding_on(transaction, user_id, device_id)
                .await
                .map_err(AuthFailure::from_reason)?;
            let supports_revoke = spec["authDefinition"]["oauth2"]
                .as_array()
                .is_some_and(|operations| operations.iter().any(|operation| operation == "revoke"));
            spec["oauthRevocation"] = if supports_revoke {
                let mut devices = spec["deviceGrants"]
                    .as_object()
                    .cloned()
                    .ok_or(AuthFailure::Internal)?;
                devices.insert(binding.logical_device_id, binding.document);
                let refresh = &spec["oauthRefresh"];
                let state = refresh["state"].as_str();
                json!({
                    "state": if state == Some("uncertain") { "attention" } else { "pending" },
                    "credential": spec["credential"], "devices": devices, "attempts":0,
                    "nextAttemptAt": super::revocations::unix_seconds() as i64,
                    "refreshOperation": if matches!(state, Some("in_flight" | "uncertain")) { refresh["id"].clone() } else { Value::Null },
                    "waitUntil": if state == Some("in_flight") { refresh["expiresAt"].as_i64().unwrap_or(0) } else { 0 }
                })
            } else {
                json!({"state":"unsupported"})
            };
        }
        connections::revoke_native_fields(spec);
        spec["status"] = json!("disconnected");
        spec["credential"] = Value::Null;
        spec["deviceGrants"] = json!({});
        connections::advance_on(transaction, lease, row.id, &mut document).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn legacy_login_preserves_native_generations_and_logout_invalidates_them() {
        let previous = json!({"enabled":true,"pendingNativeLogins":{"key-a":"login-a","key-b":"login-b"},"revision":7});
        let logged_in = policy_document(Some(&previous), true, serde_json::Map::new()).unwrap();
        assert_eq!(
            logged_in["spec"]["pendingNativeLogins"],
            previous["pendingNativeLogins"]
        );
        assert_eq!(logged_in["spec"]["revision"], 8);
        let logged_out =
            policy_document(Some(&logged_in["spec"]), false, serde_json::Map::new()).unwrap();
        assert_eq!(logged_out["spec"]["pendingNativeLogins"], json!({}));
        assert_eq!(logged_out["spec"]["revision"], 9);
        let later_login =
            policy_document(Some(&logged_out["spec"]), true, serde_json::Map::new()).unwrap();
        assert_eq!(later_login["spec"]["pendingNativeLogins"], json!({}));
    }

    #[test]
    fn legacy_only_policies_keep_their_original_shape() {
        let old = json!({"enabled":true,"pendingLogins":{}});
        for previous in [None, Some(&old)] {
            assert_eq!(
                policy_document(previous, true, serde_json::Map::new()).unwrap(),
                json!({"spec":old})
            );
        }
    }

    #[test]
    fn the_policy_name_hashes_the_source_and_slug_with_a_newline() {
        // Recording 20261105200002 (case d7eae0ca), ledger 40718/40724.
        let source = "{\"catalogItemId\":\"2\",\"marketplace\":\"wework\",\"pluginKey\":\"dingtalk\",\
                      \"providerKey\":\"wegent-market\",\"type\":\"marketplace\"}";
        assert_eq!(
            policy_name(source, "dingtalk-access"),
            "12087f8308265afd8aa3d7d1d61fb25e58da5388ae5ad564d290336863420d62"
        );
    }

    #[test]
    fn synchronization_stays_enabled_without_a_policy_row() {
        assert!(sync_enabled(&json!({"spec": {"enabled": true}})));
        assert!(!sync_enabled(&json!({"spec": {"enabled": false}})));
        // Python's `is True` rejects truthy non-booleans.
        assert!(!sync_enabled(&json!({"spec": {"enabled": 1}})));
        assert!(!sync_enabled(&json!({"spec": {}})));
    }

    #[test]
    fn pending_logins_compare_the_whole_binding_document() {
        let document = json!({
            "spec": {
                "pendingLogins": {
                    "app-record-413598": {
                        "deviceRowId": 413598,
                        "runtimeDeviceId": "app-record-413598",
                        "runtimeInstanceId": "runtime-fdadf46bb2fca3961821c6ff",
                    }
                }
            }
        });
        // Python dict equality ignores key order.
        let binding = json!({
            "runtimeInstanceId": "runtime-fdadf46bb2fca3961821c6ff",
            "deviceRowId": 413598,
            "runtimeDeviceId": "app-record-413598",
        });
        assert!(login_pending(&document, "app-record-413598", &binding));
        assert!(!login_pending(
            &document,
            "app-record-413598",
            &json!({"deviceRowId": 413598})
        ));
        assert!(!login_pending(&document, "app-record-1", &binding));
        assert!(!login_pending(
            &json!({"spec": {}}),
            "app-record-413598",
            &binding
        ));
    }

    #[test]
    fn the_policy_query_keeps_the_recorded_predicates() {
        let sql = policy_query();
        assert!(sql.contains("SELECT kinds.id AS kinds_id"));
        assert!(sql.contains(
            "kinds.user_id = ? AND kinds.namespace = 'plugin-auth' AND kinds.kind = \
             'ConnectorLocalAuthPolicy' AND kinds.name = ? AND kinds.is_active IS true LIMIT 1"
        ));
    }
}

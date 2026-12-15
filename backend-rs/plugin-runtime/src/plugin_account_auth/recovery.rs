//! One durable recovery per credential generation, addressed by its trusted source.

use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::connections::{self, AuthFailure};
use super::{lifecycle_state, migrations, revocations};
use crate::device_identity::DeviceKindRow;

const KIND: &str = "ConnectorRecoveryPending";
const PAGE_SIZE: usize = 64;
const TICKET_SECONDS: i64 = 900;
const CLAIM_SECONDS: i64 = 90;

#[derive(FromMysqlRow)]
struct PendingRow {
    id: i64,
    name: String,
    json: Value,
}

#[derive(FromMysqlRow)]
struct PendingPageRow {
    name: String,
    json: Value,
    connection_json: Option<Value>,
}

pub(super) fn native_source(id: &str) -> Value {
    json!({"kind":"native","id":id})
}

pub(super) fn device_source(binding: &super::route::DeviceBinding) -> Value {
    json!({"kind":"device","id":binding.logical_device_id,"binding":binding.document})
}

pub(super) fn superseded(spec: &Value, request: &Value) -> bool {
    if let Some(expected) = request["credential_generation"].as_i64() {
        return expected != lifecycle_state::generation(spec);
    }
    let now = revocations::unix_seconds();
    spec["credentialType"] == "oauth2"
        && !lifecycle_state::refresh_abandoned(spec, now)
        && spec["credentialExpiresAt"]
            .as_f64()
            .is_some_and(|expiry| expiry > now + 30.0)
}

fn refused(code: &'static str) -> AuthFailure {
    AuthFailure::Refusal(code)
}

fn prefix(user: i64, source: &Value) -> String {
    let key = json!([
        "plugin-auth-recovery-v1",
        user,
        source["kind"],
        source["id"]
    ]);
    let digest = format!("{:x}", Sha256::digest(key.to_string().as_bytes()));
    format!("r{}-", &digest[..31])
}

fn source_for(spec: &Value) -> Option<Value> {
    if spec["preferredAuthSource"].is_object() {
        return Some(spec["preferredAuthSource"].clone());
    }
    // Legacy records have no preferred-source field. Select one recorded source
    // without enumerating every device; claim still verifies its current grant.
    if let Some((id, _)) = spec["nativeAuthSources"]
        .as_object()
        .and_then(|sources| sources.iter().next_back())
    {
        return Some(native_source(id));
    }
    let (id, _) = spec["localAuthSources"].as_object()?.iter().next_back()?;
    let binding = spec["deviceGrants"].get(id)?.clone();
    Some(json!({"kind":"device","id":id,"binding":binding}))
}

fn granted(spec: &Value, source: &Value) -> bool {
    let Some(id) = source["id"].as_str() else {
        return false;
    };
    match source["kind"].as_str() {
        Some("native") => spec["localGrants"][id] == true,
        Some("device") => {
            source["binding"].is_object() && spec["deviceGrants"].get(id) == source.get("binding")
        }
        _ => false,
    }
}

fn summary(slot: &Value) -> Value {
    let mut result = json!({
        "state":slot["state"],"request_id":slot["request_id"],
        "connection_id":slot["connection_id"],"installed_plugin_id":slot["installed_plugin_id"],
        "connector_slug":slot["connector_slug"],"account_id":slot["account_id"],
        "credential_generation":slot["credential_generation"],
        "expected_revision":slot["expected_revision"],"reason":slot["reason"],
        "expires_at":slot["expires_at"]
    });
    if slot["claim_expires_at"].is_number() {
        result["claim_expires_at"] = slot["claim_expires_at"].clone();
    }
    result
}

async fn allowed(
    tx: &mut impl MysqlTransaction,
    user: i64,
    spec: &Value,
) -> Result<(), AuthFailure> {
    super::execution::require_connected(spec)?;
    if !super::automation::enabled(tx, user)
        .await
        .map_err(refused)?
        || !super::local_lifecycle::local_sync_enabled(
            tx,
            user,
            spec["sourceIdentity"]
                .as_str()
                .ok_or(AuthFailure::Internal)?,
            spec["connectorSlug"]
                .as_str()
                .ok_or(AuthFailure::Internal)?,
        )
        .await
        .map_err(|_| AuthFailure::Internal)?
    {
        return Err(refused("plugin_auth_sync_disabled"));
    }
    if matches!(
        spec["oauthRevocation"]["state"].as_str(),
        Some("pending" | "in_flight" | "attention")
    ) {
        return Err(refused("plugin_auth_revocation_pending"));
    }
    Ok(())
}

async fn save_connection(
    tx: &mut impl MysqlTransaction,
    user: i64,
    row: &DeviceKindRow,
    document: &mut Value,
) -> Result<(), AuthFailure> {
    let old = row.json["spec"]["revision"]
        .as_i64()
        .ok_or(AuthFailure::Internal)?;
    document["spec"]["revision"] = json!(old.checked_add(1).ok_or(AuthFailure::Internal)?);
    let changed = tx.execute(
        "UPDATE kinds SET json=?,updated_at=NOW() WHERE id=? AND user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=? AND is_active=1 AND CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED)=?",
        (document.clone(), row.id, user, row.name.as_str(), old),
    ).await.map_err(|_| AuthFailure::Internal)?;
    if changed.rows_affected != 1 {
        return Err(refused("plugin_auth_revision_conflict"));
    }
    Ok(())
}

async fn pending_row(
    tx: &mut impl MysqlTransaction,
    user: i64,
    name: &str,
) -> Result<Option<PendingRow>, AuthFailure> {
    let mut rows: Vec<PendingRow> = tx.fetch_all(
        "SELECT id,name,json FROM kinds WHERE user_id=? AND kind=? AND namespace='plugin-auth' AND name=? LIMIT 2",
        (user, KIND, name),
    ).await.map_err(|_| AuthFailure::Internal)?;
    if rows.len() > 1 {
        return Err(refused("plugin_auth_revision_conflict"));
    }
    Ok(rows.pop())
}

async fn save_pending(
    tx: &mut impl MysqlTransaction,
    user: i64,
    slot: &Value,
) -> Result<(), AuthFailure> {
    let name = slot["queue_name"].as_str().ok_or(AuthFailure::Internal)?;
    let document = json!({"spec":slot});
    if let Some(old) = pending_row(tx, user, name).await? {
        tx.execute("UPDATE kinds SET json=?,is_active=1,updated_at=NOW() WHERE id=? AND user_id=? AND kind=? AND namespace='plugin-auth' AND name=?",(document,old.id,user,KIND,name)).await.map_err(|_| AuthFailure::Internal)?;
    } else {
        tx.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,?,'plugin-auth',?,?,1,NOW(),NOW())",(user,KIND,name,document)).await.map_err(|_| AuthFailure::Internal)?;
    }
    Ok(())
}

async fn remove_pending(
    tx: &mut impl MysqlTransaction,
    user: i64,
    slot: &Value,
) -> Result<(), AuthFailure> {
    let Some(name) = slot["queue_name"].as_str() else {
        return Ok(());
    };
    tx.execute(
        "DELETE FROM kinds WHERE user_id=? AND kind=? AND namespace='plugin-auth' AND name=?",
        (user, KIND, name),
    )
    .await
    .map_err(|_| AuthFailure::Internal)?;
    Ok(())
}

pub(super) async fn retire_pending(
    tx: &mut impl MysqlTransaction,
    user: i64,
    spec: &Value,
) -> Result<(), AuthFailure> {
    remove_pending(tx, user, &spec["authRecovery"]).await
}

/// Persist the recovery before returning a refresh refusal. Disabled policy and
/// revoked grants never start recovery; storage failures still roll back.
pub(super) async fn after_refresh_failure(
    tx: &mut impl MysqlTransaction,
    user: i64,
    row: DeviceKindRow,
) -> Result<(Value, bool), AuthFailure> {
    match request(tx, user, row).await {
        Err(AuthFailure::Refusal(
            "plugin_auth_sync_disabled"
            | "plugin_auth_revocation_pending"
            | "plugin_auth_disconnected",
        )) => Ok((Value::Null, true)),
        result => result,
    }
}

pub(super) fn valid(data: &Value) -> bool {
    let Some(object) = data.as_object() else {
        return false;
    };
    match data["action"].as_str() {
        Some("pending") => {
            super::only_fields(object, &["action", "after_name"])
                && super::nullable_string(object.get("after_name"), 1, 97)
        }
        Some("request") => {
            super::only_fields(
                object,
                &[
                    "action",
                    "installed_plugin_id",
                    "connector_slug",
                    "account_id",
                    "connection_id",
                    "credential_generation",
                    "reason",
                ],
            ) && super::positive_int(object.get("installed_plugin_id"))
                && super::slug(object.get("connector_slug"))
                && super::nullable_string(object.get("account_id"), 1, 256)
                && object
                    .get("connection_id")
                    .is_none_or(|value| super::hex64(Some(value)))
                && object
                    .get("credential_generation")
                    .is_none_or(|value| super::int_at_least(Some(value), 0))
                && super::nullable_string(object.get("reason"), 1, 128)
        }
        Some("claim") => {
            super::only_fields(object, &["action", "connection_id", "request_id"])
                && super::hex64(object.get("connection_id"))
                && super::hex64(object.get("request_id"))
        }
        Some("finish") => {
            super::only_fields(
                object,
                &[
                    "action",
                    "connection_id",
                    "request_id",
                    "claim_id",
                    "state",
                    "reason",
                ],
            ) && super::hex64(object.get("connection_id"))
                && super::hex64(object.get("request_id"))
                && super::hex64(object.get("claim_id"))
                && super::nullable_string(object.get("reason"), 1, 128)
                && matches!(
                    data["state"].as_str(),
                    Some("completed" | "pending" | "needs_auth" | "unavailable")
                )
        }
        _ => false,
    }
}

/// The caller already resolved and authorized this exact connection and holds
/// its installation lease. No credential is placed in the queue or response.
pub(super) async fn request(
    tx: &mut impl MysqlTransaction,
    user: i64,
    row: DeviceKindRow,
) -> Result<(Value, bool), AuthFailure> {
    allowed(tx, user, &row.json["spec"]).await?;
    let spec = &row.json["spec"];
    let generation = lifecycle_state::generation(spec);
    let now = revocations::unix_seconds() as i64;
    let previous = &spec["authRecovery"];
    let same_generation = previous["credential_generation"].as_i64() == Some(generation)
        && previous["request_id"].is_string();
    if same_generation && previous["state"] != "unavailable" {
        return Ok((summary(previous), true));
    }
    if spec["oauthRefresh"]["state"] == "in_flight"
        && spec["oauthRefresh"]["expiresAt"].as_i64().unwrap_or(0) > now
    {
        return Ok((json!({"state":"refreshing","connection_id":row.name}), true));
    }
    let source = source_for(spec).filter(|source| granted(spec, source));
    let mut slot = json!({
        "request_id":migrations::random_token_hex(),"connection_id":row.name,
        "installed_plugin_id":spec["installedPluginId"],"connector_slug":spec["connectorSlug"],
        "account_id":spec["accountId"],"source_identity":spec["sourceIdentity"],
        "auth_definition":spec["authDefinition"],"credential_generation":generation,
        "expected_revision":spec["revision"].as_i64().unwrap_or(0)+1,
        "state":if source.is_some(){"pending"}else{"needs_auth"},
        "reason":if source.is_some(){"plugin_auth_recovery_pending"}else{"plugin_auth_source_unavailable"},
        "expires_at":now+TICKET_SECONDS,"next_attempt_at":now,"attempts":0
    });
    if same_generation {
        slot["request_id"] = previous["request_id"].clone();
    }
    if previous["migration_id"].is_string() {
        slot["migration_id"] = previous["migration_id"].clone();
    }
    if let Some(source) = source {
        slot["queue_name"] = json!(format!("{}{}", prefix(user, &source), row.name));
        slot["source"] = source;
        save_pending(tx, user, &slot).await?;
    }
    let mut document = row.json.clone();
    document["spec"]["authRecovery"] = slot.clone();
    save_connection(tx, user, &row, &mut document).await?;
    Ok((summary(&slot), false))
}

pub(super) async fn pending(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &Value,
    data: &Value,
) -> Result<Value, AuthFailure> {
    let prefix = prefix(user, source);
    let after = data["after_name"].as_str().unwrap_or(&prefix);
    if !after.starts_with(&prefix) || after.len() > 97 {
        return Err(refused("plugin_auth_invalid_request"));
    }
    let upper = format!("{prefix}g");
    // The existing name-leading index serves a bounded range. Completed rows
    // are deleted, so historical attempts cannot turn a page into a table scan.
    let rows: Vec<PendingPageRow> = tx.fetch_all(
        "SELECT p.name,p.json,(SELECT c.json FROM kinds c WHERE c.user_id=? AND c.kind='ConnectorConnection' AND c.namespace='plugin-auth' AND c.name=JSON_UNQUOTE(JSON_EXTRACT(p.json,'$.spec.connection_id')) AND c.is_active=1 LIMIT 1) AS connection_json FROM (SELECT name,json FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active) WHERE user_id=? AND kind=? AND namespace='plugin-auth' AND name>? AND name<? ORDER BY name LIMIT 64) p ORDER BY p.name",
        (user,user,KIND,after,upper.as_str()),
    ).await.map_err(|_| AuthFailure::Internal)?;
    let next = (rows.len() == PAGE_SIZE).then(|| rows.last().expect("full page").name.clone());
    let now = revocations::unix_seconds() as i64;
    let requests: Vec<_> = rows
        .into_iter()
        .filter_map(|row| {
            let slot = &row.json["spec"];
            let current = row.connection_json.as_ref()?.get("spec")?;
            if superseded(current, slot)
                || current["authRecovery"]["request_id"] != slot["request_id"]
            {
                return None;
            }
            if &slot["source"] != source || slot["next_attempt_at"].as_i64().unwrap_or(0) > now {
                return None;
            }
            Some(summary(slot))
        })
        .collect();
    Ok(json!({"requests":requests,"next_cursor":next}))
}

async fn owned_slot(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &Value,
    data: &Value,
) -> Result<(DeviceKindRow, Value, Value), AuthFailure> {
    let connection = data["connection_id"]
        .as_str()
        .ok_or(refused("plugin_auth_invalid_request"))?;
    let row = connections::find_connection(tx, user, connection)
        .await?
        .ok_or(refused("plugin_auth_connection_not_found"))?;
    let slot = row.json["spec"]["authRecovery"].clone();
    if slot["request_id"] != data["request_id"] || &slot["source"] != source {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    allowed(tx, user, &row.json["spec"]).await?;
    if !granted(&row.json["spec"], source) {
        return Err(refused("plugin_auth_device_not_granted"));
    }
    let (plugin, definition) = connections::current_plugin(tx, user, &row.json["spec"]).await?;
    if slot["source_identity"] != row.json["spec"]["sourceIdentity"]
        || slot["auth_definition"] != definition
    {
        return Err(refused("plugin_auth_definition_changed"));
    }
    let package = connections::package_metadata(
        &plugin,
        slot["connector_slug"]
            .as_str()
            .ok_or(AuthFailure::Internal)?,
        definition,
    )?;
    Ok((row, slot, package))
}

async fn issue_migration(
    tx: &mut impl MysqlTransaction,
    user: i64,
    slot: &mut Value,
) -> Result<(), AuthFailure> {
    let old = if let Some(name) = slot["migration_id"].as_str() {
        let mut rows: Vec<PendingRow> = tx.fetch_all("SELECT id,name,json FROM kinds WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=? LIMIT 2", (user,name)).await.map_err(|_| AuthFailure::Internal)?;
        if rows.len() > 1 {
            return Err(refused("plugin_auth_revision_conflict"));
        }
        rows.pop()
    } else {
        None
    };
    let id = migrations::random_token_hex();
    let mut spec = json!({"installed_plugin_id":slot["installed_plugin_id"],"connector_slug":slot["connector_slug"],"source_identity":slot["source_identity"],"auth_definition":slot["auth_definition"],"expected_account_id":slot["account_id"],"expected_revision":slot["expected_revision"],"expires_at":slot["claim_expires_at"],"automatic":true,"operation":"export","loginGeneration":null,"local_login":false,"recovery_connection_id":slot["connection_id"],"recovery_request_id":slot["request_id"],"recovery_claim_id":slot["claim_id"],"recovery_credential_generation":slot["credential_generation"]});
    let source = &slot["source"];
    if source["kind"] == "native" {
        spec["localPrincipal"] = source["id"].clone();
        let policy_name = super::local_lifecycle::policy_name(
            slot["source_identity"]
                .as_str()
                .ok_or(AuthFailure::Internal)?,
            slot["connector_slug"]
                .as_str()
                .ok_or(AuthFailure::Internal)?,
        );
        let policy: Option<PendingRow> = tx.fetch_optional("SELECT id,name,json FROM kinds WHERE user_id=? AND kind='ConnectorLocalAuthPolicy' AND namespace='plugin-auth' AND name=? AND is_active=1 LIMIT 1", (user,policy_name)).await.map_err(|_| AuthFailure::Internal)?;
        spec["recovery_policy_login_generation"] = policy
            .map(|row| {
                row.json["spec"]["pendingNativeLogins"][source["id"].as_str().unwrap_or_default()]
                    .clone()
            })
            .unwrap_or(Value::Null);
    } else {
        spec["device_id"] = source["id"].clone();
        spec["binding"] = source["binding"].clone();
    }
    let document = json!({"spec":spec});
    if let Some(old) = old {
        tx.execute("UPDATE kinds SET name=?,json=?,is_active=1,updated_at=NOW() WHERE id=? AND user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(id.as_str(),document,old.id,user,old.name)).await.map_err(|_| AuthFailure::Internal)?;
    } else {
        tx.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'ConnectorMigration','plugin-auth',?,?,1,NOW(),NOW())",(user,id.as_str(),document)).await.map_err(|_| AuthFailure::Internal)?;
    }
    slot["migration_id"] = json!(id);
    Ok(())
}

/// A late export may only consume the claim that created its intent. This is
/// invoked at prepare and again before activation; ordinary intents add no I/O.
pub(super) async fn validate_intent(
    tx: &mut impl MysqlTransaction,
    user: i64,
    intent: &Value,
) -> Result<(), AuthFailure> {
    let Some(connection) = intent["recovery_connection_id"].as_str() else {
        return Ok(());
    };
    let row = connections::find_connection(tx, user, connection)
        .await?
        .ok_or(refused("plugin_auth_recovery_mismatch"))?;
    let spec = &row.json["spec"];
    let slot = &spec["authRecovery"];
    if slot["request_id"] != intent["recovery_request_id"]
        || slot["claim_id"] != intent["recovery_claim_id"]
        || slot["account_id"] != intent["expected_account_id"]
        || slot["credential_generation"] != intent["recovery_credential_generation"]
        || slot["expected_revision"] != intent["expected_revision"]
    {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    allowed(tx, user, spec).await?;
    if !granted(spec, &slot["source"]) {
        return Err(refused("plugin_auth_device_not_granted"));
    }
    let replaced =
        lifecycle_state::generation(spec) > slot["credential_generation"].as_i64().unwrap_or(0);
    if replaced && slot["state"] == "completed" && intent["state"] == "completed" {
        return Ok(());
    }
    if slot["state"] != "claimed"
        || slot["claim_expires_at"].as_i64().unwrap_or(0) <= revocations::unix_seconds() as i64
        || replaced
        || spec["revision"] != intent["expected_revision"]
    {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    Ok(())
}

pub(super) async fn claim(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &Value,
    data: &Value,
) -> Result<(Value, bool), AuthFailure> {
    let (row, mut slot, package) = match owned_slot(tx, user, source, data).await {
        Err(AuthFailure::Refusal(
            code @ ("plugin_auth_sync_disabled"
            | "plugin_auth_automation_disabled"
            | "plugin_auth_disconnected"
            | "plugin_auth_device_not_granted"
            | "plugin_auth_definition_changed"
            | "plugin_auth_plugin_disabled"
            | "plugin_auth_plugin_mismatch"
            | "plugin_auth_revocation_pending"),
        )) => {
            return cancel_invalid_claim(tx, user, source, data, code).await;
        }
        result => result?,
    };
    let now = revocations::unix_seconds() as i64;
    if row.json["spec"]["oauthRefresh"]["state"] == "in_flight"
        && row.json["spec"]["oauthRefresh"]["expiresAt"]
            .as_i64()
            .unwrap_or(0)
            > now
    {
        return Err(refused("plugin_auth_refresh_in_progress"));
    }
    if lifecycle_state::generation(&row.json["spec"])
        > slot["credential_generation"].as_i64().unwrap_or(0)
    {
        slot["state"] = json!("completed");
    } else if (slot["state"] == "claimed" && slot["claim_expires_at"].as_i64().unwrap_or(0) > now)
        || (slot["state"] == "pending" && slot["next_attempt_at"].as_i64().unwrap_or(0) > now)
    {
        let mut response = summary(&slot);
        response["owns_claim"] = json!(false);
        return Ok((response, true));
    } else if matches!(slot["state"].as_str(), Some("pending" | "claimed")) {
        // Offline sources keep one logical request. Only the online source can
        // renew its work window, after current policy/grant/generation checks.
        slot["expires_at"] = json!(now + TICKET_SECONDS);
        slot["state"] = json!("claimed");
        slot["claim_id"] = json!(migrations::random_token_hex());
        slot["claim_expires_at"] = json!(now + CLAIM_SECONDS);
        slot["attempts"] = json!(slot["attempts"].as_i64().unwrap_or(0) + 1);
        slot["expected_revision"] = json!(row.json["spec"]["revision"].as_i64().unwrap_or(0) + 1);
    } else {
        let mut response = summary(&slot);
        response["owns_claim"] = json!(false);
        return Ok((response, true));
    }
    let claimed = slot["state"] == "claimed";
    if claimed {
        issue_migration(tx, user, &mut slot).await?;
        save_pending(tx, user, &slot).await?;
    } else {
        remove_pending(tx, user, &slot).await?;
    }
    let mut document = row.json.clone();
    document["spec"]["authRecovery"] = slot.clone();
    save_connection(tx, user, &row, &mut document).await?;
    let mut response = summary(&slot);
    response["owns_claim"] = json!(claimed);
    if claimed {
        response["claim_id"] = slot["claim_id"].clone();
        response["migration_id"] = slot["migration_id"].clone();
        response["package"] = package;
    }
    Ok((response, false))
}

async fn cancel_invalid_claim(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &Value,
    data: &Value,
    reason: &'static str,
) -> Result<(Value, bool), AuthFailure> {
    let row = connections::find_connection(
        tx,
        user,
        data["connection_id"]
            .as_str()
            .ok_or(AuthFailure::Internal)?,
    )
    .await?
    .ok_or(refused("plugin_auth_connection_not_found"))?;
    let mut slot = row.json["spec"]["authRecovery"].clone();
    if slot["request_id"] != data["request_id"] || &slot["source"] != source {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    remove_pending(tx, user, &slot).await?;
    slot["state"] = json!("unavailable");
    slot["reason"] = json!(reason);
    let mut document = row.json.clone();
    document["spec"]["authRecovery"] = slot.clone();
    save_connection(tx, user, &row, &mut document).await?;
    let mut response = summary(&slot);
    response["owns_claim"] = json!(false);
    Ok((response, false))
}

pub(super) async fn finish(
    tx: &mut impl MysqlTransaction,
    user: i64,
    source: &Value,
    data: &Value,
) -> Result<(Value, bool), AuthFailure> {
    let (row, mut slot, _) = owned_slot(tx, user, source, data).await?;
    if slot["claim_id"] != data["claim_id"] {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    if !matches!(slot["state"].as_str(), Some("claimed" | "completed")) {
        return Ok((summary(&slot), true));
    }
    let requested = data["state"]
        .as_str()
        .ok_or(refused("plugin_auth_invalid_request"))?;
    let generation = lifecycle_state::generation(&row.json["spec"]);
    let replaced = generation > slot["credential_generation"].as_i64().unwrap_or(0);
    if slot["state"] == "completed" && replaced {
        return Ok((summary(&slot), true));
    }
    if slot["state"] == "claimed"
        && (slot["claim_expires_at"].as_i64().unwrap_or(0) <= revocations::unix_seconds() as i64
            || row.json["spec"]["revision"] != slot["expected_revision"])
    {
        return Err(refused("plugin_auth_recovery_mismatch"));
    }
    if requested == "completed" && !replaced {
        return Err(refused("plugin_auth_recovery_not_completed"));
    }
    let now = revocations::unix_seconds() as i64;
    let state = if replaced {
        "completed"
    } else if requested == "pending" {
        "pending"
    } else if requested == "needs_auth" {
        "needs_auth"
    } else {
        "unavailable"
    };
    slot["state"] = json!(state);
    slot["reason"] = json!(match state {
        "completed" => "",
        "pending" => "plugin_auth_source_retry_pending",
        "needs_auth" => "plugin_auth_reconnect_required",
        _ => "plugin_auth_source_unavailable",
    });
    if state == "pending" {
        let attempts = slot["attempts"].as_i64().unwrap_or(1).clamp(1, 5);
        slot["next_attempt_at"] = json!(now + (30 * attempts).min(120));
        save_pending(tx, user, &slot).await?;
    } else {
        remove_pending(tx, user, &slot).await?;
    }
    let mut document = row.json.clone();
    document["spec"]["authRecovery"] = slot.clone();
    save_connection(tx, user, &row, &mut document).await?;
    Ok((summary(&slot), false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_names_fit_kind_keys_and_never_contain_range_wildcards() {
        let native = native_source("native-secret-free-identity");
        let prefix = prefix(1, &native);
        assert_eq!(prefix.len(), 33);
        assert_eq!(format!("{}{}", prefix, "a".repeat(64)).len(), 97);
        assert_ne!(prefix, super::prefix(2, &native));
        assert_ne!(
            prefix,
            super::prefix(
                1,
                &json!({"kind":"device","id":"native-secret-free-identity"})
            )
        );
        assert!(!prefix.contains(['%', '_']));
    }

    #[test]
    fn pending_summaries_never_include_source_or_credentials() {
        let slot = json!({"request_id":"request","connection_id":"connection","source":{"kind":"native","id":"principal"},"credential":"never-return","claim_id":"owner-only"});
        let result = summary(&slot);
        assert!(result.get("source").is_none());
        assert!(result.get("credential").is_none());
        assert!(result.get("claim_id").is_none());
    }

    #[test]
    fn an_absent_or_null_completion_reason_has_the_same_wire_contract() {
        let mut finish = json!({"action":"finish","connection_id":"a".repeat(64),"request_id":"b".repeat(64),"claim_id":"c".repeat(64),"state":"completed"});
        assert!(valid(&finish));
        finish["reason"] = Value::Null;
        assert!(valid(&finish));
        finish["reason"] = json!(false);
        assert!(!valid(&finish));
    }
}

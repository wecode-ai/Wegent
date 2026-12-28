// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Account mutations share one installation lease and one revision-checked transaction.
use super::*;
use crate::plugins_installed::{
    KindRow, plugin_sync_protocol as protocol,
    write_coordination::{
        business_revision, complete_plugin_write, installation_write_revision, installed_write_name,
    },
};
use brz_mysql::{MysqlTransaction, MysqlTransactionService};
use serde::Deserialize;

#[path = "access_update.rs"]
mod access_update;
#[path = "account_removal.rs"]
pub(super) mod removal;

const BAD_POLICY: &str = "Automatic updates require a marketplace plugin";
const LEGACY: &str = "Legacy plugin cannot use release update";
const CHANGED: &str = "PLUGIN_UPDATE_RELEASE_CHANGED";
const MISSING: &str = "installed_plugin_not_found";

fn conflict() -> MysqlError {
    coordination_error("plugin_write_conflict")
}
fn error(e: MysqlError) -> FastApiError {
    if let MysqlError::InvalidQuery { reason } = &e {
        match reason.as_str() {
            MISSING => return FastApiError::not_found("Installed plugin not found"),
            BAD_POLICY => return FastApiError::detail(StatusCode::BAD_REQUEST, reason),
            LEGACY | CHANGED | "INTENT_SUPERSEDED" | "IDEMPOTENCY_CONFLICT" => {
                return FastApiError::detail(StatusCode::CONFLICT, reason);
            }
            _ => {}
        }
    }
    map_install_error(e)
}

#[derive(Deserialize, serde::Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Patch {
    enabled: Option<bool>,
    component_states: Option<std::collections::BTreeMap<String, bool>>,
    display_name: Option<String>,
    description: Option<String>,
    release_id: Option<i64>,
    expected_current_release_id: Option<i64>,
    confirmed_release: Option<Confirmation>,
    update_policy: Option<Policy>,
}
#[derive(Deserialize, serde::Serialize)]
struct Confirmation {
    version: String,
    sha256: String,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Policy {
    Manual,
    Auto,
}

pub(super) fn validate(body: Value) -> Result<Value, FastApiError> {
    let invalid = |msg: &str| {
        FastApiError::request_validation([
            json!({"type":"value_error","loc":["body"],"msg":msg,"input":body}),
        ])
    };
    let patch: Patch = serde_json::from_value(body.clone())
        .map_err(|_| invalid("Invalid installed plugin update"))?;
    if let Some(expected) = patch.expected_current_release_id {
        if expected <= 0 {
            return Err(invalid("Input should be greater than 0"));
        }
        if patch.release_id.is_none() {
            return Err(invalid("expectedCurrentReleaseId requires releaseId"));
        }
    }
    if let Some(c) = &patch.confirmed_release {
        if patch.release_id.is_none() {
            return Err(invalid("confirmedRelease requires releaseId"));
        }
        legacy::confirmation(
            patch.release_id,
            Some(c.version.clone()),
            Some(c.sha256.clone()),
        )?;
    }
    // Only explicit fields participate in local operation identity, including explicit nulls.
    let mut normalized = serde_json::to_value(patch).map_err(|_| FastApiError::unhandled())?;
    normalized
        .as_object_mut()
        .unwrap()
        .retain(|k, _| body.get(k).is_some());
    Ok(normalized)
}

fn patch_document(mut doc: Value, update: Option<&Value>) -> MysqlResult<Value> {
    let spec = doc
        .get_mut("spec")
        .and_then(Value::as_object_mut)
        .ok_or_else(conflict)?;
    let Some(body) = update else {
        spec.insert("enabled".into(), json!(false));
        spec.insert("installState".into(), json!("uninstalled"));
        return Ok(doc);
    };
    if body["updatePolicy"] == "auto" {
        if spec
            .get("sourcePayload")
            .is_some_and(|v| !v["confirmedRelease"].is_null())
        {
            return Err(coordination_error("PLUGIN_RELEASE_CONFIRMATION_REQUIRED"));
        }
        if !spec
            .get("source")
            .is_some_and(|v| v["type"] == "marketplace")
            || !spec.get("pluginId").is_some_and(Value::is_i64)
        {
            return Err(coordination_error(BAD_POLICY));
        }
    }
    for field in ["enabled", "displayName", "description", "updatePolicy"] {
        if !body[field].is_null() {
            spec.insert(field.into(), body[field].clone());
        }
    }
    if let Some(changes) = body["componentStates"].as_object() {
        let mut merged = spec
            .get("componentStates")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        merged.extend(changes.clone());
        spec.insert("componentStates".into(), Value::Object(merged));
    }
    Ok(doc)
}

async fn release_document(
    tx: &mut MysqlTransactionService,
    app: &PluginState,
    user: i64,
    old: &Value,
    body: &Value,
    id: i64,
) -> MysqlResult<Value> {
    let plugin_id = old["spec"]["pluginId"]
        .as_i64()
        .ok_or_else(|| coordination_error(LEGACY))?;
    let plugin = plugin_row(&mut &mut *tx, plugin_id, false)
        .await?
        .ok_or_else(|| coordination_error("MARKETPLACE_PLUGIN_NOT_FOUND"))?;
    let plugin = published_plugin(&mut &mut *tx, &app.entity_resolvers, user, &plugin).await?;
    if let Some(expected) = body["expectedCurrentReleaseId"].as_i64()
        && (old["spec"]["releaseId"] != expected || id != plugin.latest_release_id)
    {
        return Err(coordination_error(CHANGED));
    }
    let release = installable_release(&mut &mut *tx, &plugin, Some(id).filter(|i| *i != 0)).await?;
    let connection = release.scan_report_json.0.to_value()["connectionBundle"] == true;
    let confirmed = legacy::verified(
        &release,
        body.get("confirmedRelease").filter(|v| !v.is_null()),
        Some(old),
        connection,
    )?;
    let mut doc = installed_release_payload(old, &plugin, &release);
    if old["spec"]["sourcePayload"]["builtinCloud"] == true {
        doc["spec"]["sourcePayload"]["builtinCloud"] = json!(true)
    }
    if connection {
        doc["spec"]["sourcePayload"]["connectionBundle"] = json!(true)
    }
    if let Some(confirmed) = confirmed {
        doc["spec"]["updatePolicy"] = json!("manual");
        doc["spec"]["sourcePayload"]["confirmedRelease"] = confirmed;
    }
    Ok(doc)
}

fn remember(
    state: &mut Value,
    op: &LocalIntentRequest<'_>,
    revision: i64,
    update: bool,
) -> MysqlResult<()> {
    let spec = state
        .get_mut("spec")
        .and_then(Value::as_object_mut)
        .ok_or_else(conflict)?;
    let id = op.target.to_string();
    for (field, value) in [
        ("localIntentOrders", json!(op.order)),
        (
            "localIntents",
            json!({"operationId":op.operation,"requestHash":op.hash,"installedId":op.target,
          "intentOrder":op.order,"installedRevision":revision,"action":if update{"update"}else{"uninstall"}}),
        ),
    ] {
        let map = spec
            .entry(field)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(conflict)?;
        let local = map
            .entry(op.instance)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(conflict)?;
        if field == "localIntentOrders"
            && local
                .get(&id)
                .is_some_and(|n| n.as_i64().is_none_or(|n| n >= op.order))
        {
            return Err(coordination_error("INTENT_SUPERSEDED"));
        }
        local.insert(id.clone(), value);
    }
    Ok(())
}

async fn save(
    tx: &mut MysqlTransactionService,
    row: &InstalledKindRow,
    mut doc: Value,
    delete: bool,
) -> MysqlResult<Value> {
    let old = row.json.0.to_value();
    let revision = business_revision(&old)?;
    let write = installation_write_revision(&old)?;
    doc["spec"]["revision"] = json!(revision + 1);
    doc["spec"]["writeRevision"] = json!(write);
    let active = if delete { ", is_active=false" } else { "" };
    let sql = format!(
        "UPDATE kinds SET json=?{active}, updated_at=now() WHERE kinds.id = ? AND kinds.user_id = ? \
        AND kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.name = ? \
        AND COALESCE(JSON_EXTRACT(kinds.json,'$.spec.revision'),0)=? \
        AND COALESCE(JSON_EXTRACT(kinds.json,'$.spec.writeRevision'),0)=?"
    );
    let changed = tx
        .execute(
            sql,
            (
                crate::json_compat::python_json_value(&doc),
                row.id,
                row.user_id,
                row.name.as_str(),
                revision,
                write,
            ),
        )
        .await?;
    if changed.rows_affected != 1 {
        return Err(conflict());
    }
    Ok(doc)
}

type Lease<'a> = PluginWriteLease<'a, brz_redis::RedisService>;

async fn mutate(
    tx: &mut MysqlTransactionService,
    app: &PluginState,
    lease: &Lease<'_>,
    user: i64,
    request: &Mutation,
    intent: Option<&LocalIntentRequest<'_>>,
) -> MysqlResult<Option<Value>> {
    let id = request.target;
    let revisions = lease.install_revisions(tx).await?;
    if !lease.owns_name(&installed_write_name(tx, user, id).await?)
        || !revisions.iter().any(|r| r.id == id)
    {
        return Err(conflict());
    }
    lease.verify_owned().await?;
    let mut state = lock_plugin_sync_state(&mut &mut *tx, user).await?;
    if let Some(op) = intent {
        if let Some(slot) = lookup_operation(&state.json, op.instance, op.operation)? {
            if slot.request_hash != op.hash {
                return Err(coordination_error("IDEMPOTENCY_CONFLICT"));
            }
            return current_result(&mut &mut *tx, user, &slot).await;
        }
        guard_intent_order(&mut &mut *tx, user, op.instance, id, op.order).await?;
    }
    let row: InstalledKindRow = tx
        .fetch_optional(
            CURRENT_RESULT_QUERY.replace("{cols}", KIND_COLUMNS),
            (id, user),
        )
        .await?
        .ok_or_else(|| coordination_error(MISSING))?;
    if !lease.owns_name(&row.name) {
        return Err(conflict());
    }
    if !row.is_active && request.update.is_some() {
        return Err(coordination_error(MISSING));
    }
    let mut doc = row.json.0.to_value();
    if request.update.is_none() && intent.is_none() {
        removal::stage(tx, user, id, &doc).await?
    }
    if row.is_active {
        let next = match request.update.as_ref() {
            Some(body) if body["releaseId"].is_i64() => {
                release_document(
                    tx,
                    app,
                    user,
                    &doc,
                    body,
                    body["releaseId"].as_i64().unwrap(),
                )
                .await?
            }
            body => patch_document(doc, body)?,
        };
        lease.verify_owned().await?;
        doc = save(tx, &row, next, request.update.is_none()).await?;
    }
    lease.commit_plugin_revisions(tx, revisions).await?;
    if let Some(op) = intent {
        remember(
            &mut state.json,
            op,
            business_revision(&doc)?,
            request.update.is_some(),
        )?;
    }
    if intent.is_none() && row.is_active && state.id.is_some() {
        // Account writes only invalidate desired state. Merge the revision
        // increment so concurrent device acknowledgements remain intact.
        protocol::touch_desired_state(&mut &mut *tx, user).await?;
    } else if intent.is_some() || row.is_active {
        if row.is_active {
            crate::plugins_installed::periodic_policy::advance(&mut state.json)?;
        }
        protocol::write_sync_state_document(
            &mut &mut *tx,
            state.id,
            user,
            &crate::json_compat::python_json_value(&state.json),
            true,
        )
        .await?;
    }
    if request.update.is_none() {
        return Ok(None);
    }
    let item = kind_to_item(&KindRow { id, json: doc }).ok_or_else(conflict)?;
    Ok(Some(item))
}

async fn attempt(
    app: &PluginState,
    user: i64,
    request: &Mutation,
    intent: Option<&LocalIntentRequest<'_>>,
) -> MysqlResult<Option<Value>> {
    let mut held = None;
    let mut operation = None;
    let outcome = app
        .mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::ReadCommitted),
            async |tx| {
                if let Some(op) = intent {
                    let admission = operation.insert(
                        PluginWriteLease::acquire_names(
                            app.redis.as_ref(),
                            user,
                            vec![op.name.to_owned()],
                        )
                        .await?,
                    );
                    admission.install_revisions(tx).await?;
                    admission.verify_owned().await?;
                }
                let name = installed_write_name(tx, user, request.target).await?;
                let lease = held.insert(
                    PluginWriteLease::acquire_names(app.redis.as_ref(), user, vec![name]).await?,
                );
                if let Some(op) = operation.take() {
                    lease.include(op)
                }
                mutate(tx, app, lease, user, request, intent).await
            },
        )
        .await;
    if let Some(lease) = held {
        lease.release().await
    }
    if let Some(lease) = operation {
        lease.release().await
    }
    outcome
}

pub(super) async fn apply(
    state: &PluginState,
    user: i64,
    request: &Mutation,
    intent: Option<&LocalIntentRequest<'_>>,
) -> Result<Option<Value>, FastApiError> {
    let excluded = if request.update.is_none() && intent.is_none() {
        removal::excluded(state, user, request).await?
    } else {
        None
    };
    let app = state.clone();
    let input = request.clone();
    let local = intent.is_some();
    let identity = intent.map(|op| (op.name.to_owned(), op.hash.to_owned()));
    let result = complete_plugin_write(&state.write_tracker, async move {
        if let Some((name, hash)) = identity {
            let instance = input.instance.as_deref().unwrap();
            let operation = input.operation.as_deref().unwrap();
            let order = input.order.unwrap();
            let op = LocalIntentRequest {
                user,
                name: &name,
                instance,
                operation,
                hash: &hash,
                target: input.target,
                order,
            };
            protocol::retry_reconciliation_receipt(|| attempt(&app, user, &input, Some(&op))).await
        } else {
            match protocol::retry_account_write(|| attempt(&app, user, &input, None)).await {
                Err(MysqlError::InvalidQuery { reason })
                    if reason == MISSING && input.update.is_none() =>
                {
                    Ok(None)
                }
                other => other,
            }
        }
    })
    .await
    .map_err(error)?;
    if result.is_none() {
        removal::schedule(state, user, request.target, excluded, local);
        return Ok(None);
    }
    if local {
        marketplace_broadcast::schedule_id(state, user, request.target, request.source.clone());
        return Ok(result);
    }
    let body = request.update.as_ref().unwrap();
    let reset = !body["releaseId"].is_null();
    let force = !body["enabled"].is_null() || !body["componentStates"].is_null();
    legacy::sync::after_update(
        state,
        user,
        request.target,
        result.unwrap(),
        request.device.clone(),
        reset,
        force,
    )
    .await
    .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn component_overrides_merge_and_removal_keeps_identity() {
        let doc = json!({"spec":{"componentStates":{"a":true,"b":false},"releaseId":3}});
        let updated = patch_document(
            doc,
            Some(&json!({"componentStates":{"b":true},"displayName":"new"})),
        )
        .unwrap();
        assert_eq!(
            updated["spec"]["componentStates"],
            json!({"a":true,"b":true})
        );
        let removed = patch_document(updated, None).unwrap();
        assert_eq!(removed["spec"]["installState"], "uninstalled");
        assert_eq!(removed["spec"]["enabled"], false);
        assert_eq!(removed["spec"]["releaseId"], 3);
    }
    #[test]
    fn automatic_updates_require_unrestricted_catalog_source() {
        let auto = json!({"updatePolicy":"auto"});
        assert!(patch_document(json!({"spec":{}}), Some(&auto)).is_err());
        let mut doc = json!({"spec":{"source":{"type":"marketplace"},"pluginId":2}});
        assert!(patch_document(doc.clone(), Some(&auto)).is_ok());
        doc["spec"]["sourcePayload"] = json!({"confirmedRelease":{}});
        assert!(patch_document(doc, Some(&auto)).is_err());
    }
    #[test]
    fn validates_release_and_preserves_explicit_null() {
        assert!(validate(json!({"expectedCurrentReleaseId":1})).is_err());
        assert_eq!(
            validate(json!({"enabled":null,"unknown":4})).unwrap(),
            json!({"enabled":null})
        );
    }
    #[test]
    fn intent_order_and_slot_advance_together() {
        let mut state = json!({"spec":{}});
        let op = LocalIntentRequest {
            user: 3,
            target: 4,
            order: 10,
            instance: "unit",
            operation: "op",
            hash: "hash",
            name: "lock",
        };
        remember(&mut state, &op, 8, false).unwrap();
        assert_eq!(state["spec"]["localIntentOrders"]["unit"]["4"], 10);
        assert_eq!(
            state["spec"]["localIntents"]["unit"]["4"]["installedRevision"],
            8
        );
        assert!(remember(&mut state, &op, 9, true).is_err());
    }
}

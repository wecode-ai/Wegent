// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! A successful plugins-only snapshot can satisfy periodic reconciliation until
//! the device, account, policy or dispatch watermark changes.

use brz_mysql::{FromMysqlRow, MysqlExecutor, MysqlResult};
use serde_json::{Value, json};

use crate::device_identity::DeviceBinding;
use crate::plugins_installed::{periodic_policy, record_sync_result::SyncResult};

const AUDIT_SECONDS: i64 = 24 * 60 * 60;

pub(super) fn desired_revision(document: &Value) -> i64 {
    super::generation_value(document["spec"].get("desiredRevision"))
}

fn identity(binding: &DeviceBinding) -> Value {
    let route = binding.runtime_identity();
    json!([
        binding.record_id(),
        format!("{:?}", route.device_type),
        route.runtime_device_id,
        route.app_device_id,
        route.runtime_instance_id
    ])
}

/// Publish the candidate in the generation CAS. Reserving a newer complete
/// snapshot invalidates the previous success even if dispatch times out.
pub(super) async fn prepare<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    binding: &DeviceBinding,
    generation: i64,
    document: &mut Value,
) {
    let stamp = periodic_policy::stamp(query, user_id, binding, true)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "plugin periodic policy unavailable");
            None
        });
    document["spec"]["devices"][binding.canonical_id()]["periodic"] = json!({
        "binding":identity(binding), "generation":generation, "policy":stamp
    });
}

/// Called only inside the complete reconciliation's strict revision CAS,
/// following the existing ACK validator and desired snapshot comparison.
pub(in crate::plugins_installed) fn acknowledge(
    document: &mut Value,
    result: &SyncResult,
    payload: &Value,
) {
    let Some(binding) = result.device_binding.as_ref() else {
        return;
    };
    let metadata = &payload["plugin_sync"];
    let revision = desired_revision(document);
    let device = &document["spec"]["devices"][binding.canonical_id()];
    let candidate = &device["periodic"];
    if !result.success
        || !result.acknowledged
        || !result.errors.is_empty()
        || result.scope != "plugins"
        || metadata["complete"] != true
        || result.plugin_sync.as_ref() != Some(metadata)
        || result.plugins.iter().any(|item| {
            !matches!(
                item.status.as_str(),
                Some("synced" | "removed" | "source_preserved")
            )
        })
        || payload["desired_revision"] != revision
        || !candidate["policy"].is_string()
        || candidate["binding"] != identity(binding)
        || candidate["generation"] != metadata["generation"]
        || device["latestIntentGeneration"] != metadata["generation"]
        || device["complete_generation"] != metadata["generation"]
    {
        return;
    }
    let candidate = &mut document["spec"]["devices"][binding.canonical_id()]["periodic"];
    candidate["appliedRevision"] = revision.into();
    candidate["appliedAt"] = chrono::Utc::now().timestamp().into();
}

#[derive(FromMysqlRow)]
struct Receipt {
    revision: i64,
    complete: Option<i64>,
    latest: Option<i64>,
    receipt: Option<Value>,
}

#[derive(Default)]
pub(in crate::plugins_installed) struct Report {
    pub applied_revision: Option<String>,
    pub healthy: Option<String>,
}

impl Report {
    pub(in crate::plugins_installed) fn for_trigger(
        trigger: Option<&str>,
        applied_revision: Option<String>,
        healthy: Option<String>,
    ) -> Option<Self> {
        (trigger == Some("periodic")).then_some(Self {
            applied_revision,
            healthy,
        })
    }
    fn validate(&self, revision: i64) -> Result<(), &'static str> {
        match (self.healthy.as_deref(), self.applied_revision.as_deref()) {
            (None, None) => Ok(()),
            (Some("true"), Some(value)) if value.parse() == Ok(revision) => Ok(()),
            (Some("false"), _) => Err("local_unhealthy"),
            _ => Err("local_revision"),
        }
    }
}

impl Receipt {
    fn validate(
        &self,
        binding: &DeviceBinding,
        report: &Report,
        now: i64,
    ) -> Result<&str, &'static str> {
        report.validate(self.revision)?;
        let receipt = self.receipt.as_ref().ok_or("no_receipt")?;
        if receipt["binding"] != identity(binding) {
            return Err("device_changed");
        }
        if receipt["appliedRevision"] != self.revision {
            return Err("revision_or_pending");
        }
        let generation = receipt["generation"]
            .as_i64()
            .filter(|value| *value > 0)
            .ok_or("invalid_generation")?;
        if self.complete != Some(generation) || self.latest != Some(generation) {
            return Err("new_dispatch");
        }
        let age = now.saturating_sub(receipt["appliedAt"].as_i64().unwrap_or_default());
        if !(0..AUDIT_SECONDS).contains(&age) {
            return Err("audit_due");
        }
        receipt["policy"].as_str().ok_or("no_policy")
    }
}

/// Project one device's receipt only. Never transfer the per-plugin maps or
/// unrelated device entries into a periodic request.
async fn check<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    binding: &DeviceBinding,
    report: &Report,
) -> MysqlResult<Result<(), &'static str>> {
    let base = format!(
        "$.spec.devices.{}",
        serde_json::to_string(binding.canonical_id()).expect("device id serializes")
    );
    let rows: Vec<Receipt> = query.fetch_all(
        "SELECT COALESCE(CAST(JSON_EXTRACT(json,'$.spec.desiredRevision') AS SIGNED),0) AS revision,
         CAST(JSON_EXTRACT(json,?) AS SIGNED) AS complete,
         CAST(JSON_EXTRACT(json,?) AS SIGNED) AS latest,
         JSON_EXTRACT(json,?) AS receipt
         FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync'
         AND name='account' AND is_active=true LIMIT 2",
        (
            format!("{base}.complete_generation"),
            format!("{base}.latestIntentGeneration"),
            format!("{base}.periodic"),
            user_id,
        )
    ).await?;
    let [receipt] = rows.as_slice() else {
        return Ok(Err("missing_or_ambiguous"));
    };
    let expected = match receipt.validate(binding, report, chrono::Utc::now().timestamp()) {
        Ok(expected) => expected,
        Err(reason) => return Ok(Err(reason)),
    };
    let stamp = periodic_policy::stamp(query, user_id, binding, false).await?;
    Ok(match stamp {
        Some(value) if value == expected => Ok(()),
        Some(_) => Err("policy_changed"),
        None => Err("policy_or_repair"),
    })
}

pub(in crate::plugins_installed) async fn hit<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    binding: &DeviceBinding,
    report: &Report,
    policy_ready: bool,
) -> bool {
    let decision = if !policy_ready {
        Err("builtin_pending")
    } else if report.healthy.as_deref() == Some("false") {
        Err("local_unhealthy")
    } else {
        check(query, user_id, binding, report)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "plugin periodic check failed");
                Err("check_error")
            })
    };
    let reason = decision.err().unwrap_or("unchanged");
    tracing::info!(
        source = crate::plugins_installed::sync_device::source(),
        hit = decision.is_ok(),
        reason,
        forced_repair = reason == "local_unhealthy",
        "plugin_periodic_reconcile"
    );
    decision.is_ok()
}

pub(in crate::plugins_installed) fn unchanged(device_id: &str) -> Value {
    json!({"reconciled":true,"unchanged":true,"deviceId":device_id,"pendingCount":0,
        "sync":{"success":true,"device_id":device_id,"mode":"merge","skills":[],"plugins":[],
        "mcps":[],"errors":[],"synced":0,"failed":0,"skipped":1,"results":[]}})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_identity::DeviceKindRow;

    fn binding(instance: &str) -> DeviceBinding {
        DeviceBinding::from_owned_record(
            7,
            &DeviceKindRow {
                id: 17,
                name: "device".into(),
                json: json!({"spec":{"deviceId":"device","runtimeInstanceId":instance}}),
            },
        )
        .unwrap()
    }

    #[test]
    fn concurrent_changes_and_out_of_order_receipts_cannot_certify_a_snapshot() {
        let binding = binding("first");
        let metadata = json!({"version":2,"generation":10,"complete":true});
        let payload = json!({"desired_revision":4,"plugin_sync":metadata});
        let ack = json!({"scope":"plugins","success":true,"plugins":[],"plugin_sync":metadata});
        let result = SyncResult::from_ack("device", &ack).with_binding(Some(&binding));
        let original = json!({"spec":{"desiredRevision":4,"devices":{"device":{
            "periodic":{"binding":identity(&binding),"generation":10,"policy":"policy"},
            "complete_generation":10, "latestIntentGeneration":10
        }}}});
        for (path, value) in [
            ("/spec/desiredRevision", 5),
            ("/spec/devices/device/latestIntentGeneration", 11),
            ("/spec/devices/device/complete_generation", 11),
            ("/spec/devices/device/periodic/generation", 11),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(path).unwrap() = value.into();
            let before = changed.clone();
            acknowledge(&mut changed, &result, &payload);
            assert_eq!(changed, before, "stale ACK after changing {path}");
        }
        let mut document = original.clone();
        for patch in [
            json!({"success":false}),
            json!({"plugins":[{"status":"failed"}]}),
            json!({"scope":"plugin_delta"}),
        ] {
            let mut partial = ack.clone();
            partial
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            let failed = SyncResult::from_ack("device", &partial).with_binding(Some(&binding));
            acknowledge(&mut document, &failed, &payload);
            assert_eq!(document, original);
        }
        acknowledge(&mut document, &result, &payload);
        assert_eq!(
            document.pointer("/spec/devices/device/periodic/appliedRevision"),
            Some(&json!(4))
        );
    }

    #[test]
    fn registration_changes_and_audit_deadlines_force_reconciliation() {
        let first = binding("first");
        let receipt = Receipt {
            revision: 4,
            complete: Some(10),
            latest: Some(10),
            receipt: Some(
                json!({"binding":identity(&first),"generation":10,"policy":"policy","appliedRevision":4,"appliedAt":100}),
            ),
        };
        let legacy = Report::default();
        assert_eq!(
            receipt.validate(&first, &legacy, 100 + AUDIT_SECONDS - 1),
            Ok("policy")
        );
        assert_eq!(
            receipt.validate(&first, &legacy, 100 + AUDIT_SECONDS),
            Err("audit_due")
        );
        assert_eq!(
            receipt.validate(&binding("second"), &legacy, 101),
            Err("device_changed")
        );
        let stale =
            Report::for_trigger(Some("periodic"), Some("3".into()), Some("true".into())).unwrap();
        assert_eq!(receipt.validate(&first, &stale, 101), Err("local_revision"));
        for trigger in [Some("registration"), Some("manual"), None] {
            assert!(Report::for_trigger(trigger, None, None).is_none());
        }
    }
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Source `plugin_sync_revision._flush_merge`: the merge-patch watermark flush.
//!
//! A snapshot intent reads the account document, advances the per-device
//! watermarks in memory, and commits a JSON merge patch plus `json_set`
//! watermarks against the live row. Unlike the snapshot's own document CAS,
//! this write carries no revision predicate, so an unrelated plugin write that
//! committed between the read and the flush keeps its changes. The merged
//! document is read back through the same identity and becomes the session's
//! new committed value.

use brz_json::OpaqueJson;
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json, MysqlResult};
use serde_json::{Map, Value};

use crate::json_compat::{python_json_compact, python_json_value};

use super::{PluginSyncState, coordination_error};

/// `Kind.json` of one `PluginSyncState` row (`select(Kind.json)`).
#[derive(Debug, FromMysqlRow)]
struct SyncStateJsonRow {
    #[mysql(rename = "json")]
    json: Json<OpaqueJson>,
}

/// `func.coalesce(Kind.json["spec"]["revision"].as_integer(), 0) + 1`.
const REVISION_INCREMENT_SQL: &str = "coalesce(CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, \
     '$.\"spec\"'), '$.\"revision\"') WHEN 'null' THEN NULL ELSE \
     CAST(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), '$.\"revision\"') AS SIGNED \
     INTEGER) END, 0) + 1";

/// `flush_sync_revision`'s merge branch: write the merged document and read it
/// back through the row identity. The caller's `state` takes the stored value.
///
/// A missing row is the source's `lock_plugin_sync_state` default document: the
/// same transaction persists the advanced document, so there is nothing to
/// patch or read back.
pub(super) async fn flush_merged_sync_state<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    state: &mut PluginSyncState,
    document: &Value,
) -> MysqlResult<()> {
    flush_acknowledgement(query, user_id, state, document, &[]).await
}

/// Merge an ACK only if neither a complete snapshot nor a newer dispatch for
/// this plugin has advanced the target's watermark.
pub(in crate::plugins_installed) async fn flush_acknowledgement<Q: MysqlExecutor>(
    query: &mut Q,
    user_id: i64,
    state: &mut PluginSyncState,
    document: &Value,
    ack: &[(&str, i64, i64)],
) -> MysqlResult<()> {
    let Some(state_id) = state.id else {
        super::write_sync_state_document(query, None, user_id, &python_json_value(document), true)
            .await?;
        state.json = document.clone();
        return Ok(());
    };
    let mut changes = merged_document_patch(&state.json, document)?;
    let watermarks = pop_watermarks(&mut changes)?;
    let patch = python_json_compact(&changes);
    let mut statement = merged_update_statement(state_id, user_id, &patch, &watermarks);
    for &(device, id, generation) in ack {
        append_ack_guard(&mut statement, device, id, generation);
    }
    let updated = query.execute(statement, ()).await?;
    if updated.rows_affected != 1 {
        return Err(coordination_error("plugin_write_conflict"));
    }
    let statement = merged_readback_statement(state_id, user_id);
    let row: SyncStateJsonRow = query
        .fetch_optional(statement, ())
        .await?
        .ok_or_else(|| coordination_error("plugin_write_conflict"))?;
    state.json = row.json.0.to_value();
    Ok(())
}

fn append_ack_guard(sql: &mut String, device: &str, id: i64, generation: i64) {
    let base = format!("$.spec.devices.{}", json_path_key(device));
    for key in [
        format!("{base}.complete_generation"),
        format!("{base}.plugins.{}", json_path_key(&id.to_string())),
    ] {
        let path = crate::plugins_installed::sql_text::quote(&key);
        sql.push_str(&format!(" AND coalesce(CAST(json_extract(kinds.json, {path}) AS SIGNED INTEGER), 0) <= {generation}"));
    }
}

/// Source `_merge_patch`: removed keys first, then every changed key in the
/// mutated document's order, recursing into objects on both sides.
fn merged_document_patch(original: &Value, mutated: &Value) -> MysqlResult<Value> {
    match (original.as_object(), mutated.as_object()) {
        (Some(before), Some(after)) => Ok(Value::Object(merge_patch(before, after))),
        _ => Err(coordination_error("plugin_write_conflict")),
    }
}

fn merge_patch(before: &Map<String, Value>, after: &Map<String, Value>) -> Map<String, Value> {
    let mut patch = Map::new();
    for key in before.keys() {
        if !after.contains_key(key) {
            patch.insert(key.clone(), Value::Null);
        }
    }
    for (key, value) in after {
        match before.get(key) {
            Some(previous) if previous == value => {}
            Some(previous) => match (previous.as_object(), value.as_object()) {
                (Some(previous), Some(nested)) => {
                    patch.insert(key.clone(), Value::Object(merge_patch(previous, nested)));
                }
                _ => {
                    patch.insert(key.clone(), value.clone());
                }
            },
            None => {
                patch.insert(key.clone(), value.clone());
            }
        }
    }
    patch
}

/// Source `_pop_watermarks`: protocol counters are merged with `greatest()`
/// against the live row, never written as stale document values.
fn pop_watermarks(changes: &mut Value) -> MysqlResult<Vec<(String, i64)>> {
    let mut counters = Vec::new();
    let Some(spec) = changes.get_mut("spec").and_then(Value::as_object_mut) else {
        return Ok(counters);
    };
    take_counter(
        spec,
        "generation",
        "$.spec.generation".to_string(),
        &mut counters,
    )?;
    let Some(devices) = spec.get_mut("devices").and_then(Value::as_object_mut) else {
        return Ok(counters);
    };
    for (device_id, device) in devices.iter_mut() {
        let path = format!("$.spec.devices.{}", json_path_key(device_id));
        let Some(device) = device.as_object_mut() else {
            continue;
        };
        take_counter(
            device,
            "complete_generation",
            format!("{path}.complete_generation"),
            &mut counters,
        )?;
        take_counter(
            device,
            "latestIntentGeneration",
            format!("{path}.latestIntentGeneration"),
            &mut counters,
        )?;
        let Some(plugins) = device.get_mut("plugins").and_then(Value::as_object_mut) else {
            continue;
        };
        for installed_id in plugins.keys().cloned().collect::<Vec<_>>() {
            take_counter(
                plugins,
                &installed_id,
                format!("{path}.plugins.{}", json_path_key(&installed_id)),
                &mut counters,
            )?;
        }
    }
    Ok(counters)
}

fn take_counter(
    document: &mut Map<String, Value>,
    key: &str,
    path: String,
    counters: &mut Vec<(String, i64)>,
) -> MysqlResult<()> {
    let Some(value) = document.remove(key) else {
        return Ok(());
    };
    // `type(value) is not int or value < 0`: booleans, floats and negatives
    // conflict instead of silently advancing a watermark.
    let Some(value) = value.as_i64().filter(|value| *value >= 0) else {
        return Err(coordination_error("plugin_write_conflict"));
    };
    counters.push((path, value));
    Ok(())
}

/// `json.dumps(device_id)` inside a JSON path: the double-quoted key form.
fn json_path_key(value: &str) -> String {
    python_json_value(&Value::String(value.to_string()))
}

/// Source `db.query(Kind).filter(identity).update({Kind.json: json_set(...)})`.
fn merged_update_statement(
    state_id: i64,
    user_id: i64,
    patch: &str,
    watermarks: &[(String, i64)],
) -> String {
    let mut assignments = String::new();
    for (path, value) in watermarks {
        let path = crate::plugins_installed::sql_text::quote(path);
        assignments.push_str(&format!(
            ", {path}, greatest(coalesce(CAST(json_extract(kinds.json, {path}) AS SIGNED \
             INTEGER), 0), {value})"
        ));
    }
    format!(
        "UPDATE kinds SET json=json_set(json_merge_patch(kinds.json, {}), '$.spec.revision', \
         {REVISION_INCREMENT_SQL}{assignments}), updated_at=now() WHERE kinds.id = {} AND \
         kinds.user_id = {} AND kinds.kind = 'PluginSyncState' AND kinds.namespace = \
         'plugin-sync' AND kinds.name = 'account' AND kinds.is_active IS true",
        crate::plugins_installed::sql_text::quote(patch),
        state_id,
        user_id
    )
}

/// Source `select(Kind.json).where(*identity)`: the merged document read back
/// through the same identity the update used.
fn merged_readback_statement(state_id: i64, user_id: i64) -> String {
    format!(
        "SELECT kinds.json \nFROM kinds \nWHERE kinds.id = {} AND kinds.user_id = {} \
         AND kinds.kind = 'PluginSyncState' AND kinds.namespace = 'plugin-sync' \
         AND kinds.name = 'account' AND kinds.is_active IS true",
        state_id, user_id
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn acknowledgement_fences_both_watermarks() {
        let mut sql = String::new();
        append_ack_guard(&mut sql, "node", 9, 18);
        assert!(sql.contains("complete_generation"));
        assert!(sql.contains(r#"plugins.\"9\""#));
        assert_eq!(sql.matches("<= 18").count(), 2);
    }
    #[test]
    fn the_patch_carries_only_changed_paths_in_document_order() {
        let original = json!({
            "apiVersion": "agent.wecode.io/v1",
            "kind": "PluginSyncState",
            "metadata": {"name": "account", "namespace": "plugin-sync"},
            "spec": {
                "generation": 432,
                "revision": 3415,
                "devices": {"other": {"complete_generation": 7, "plugins": {"1": 7}}}
            }
        });
        let mut mutated = original.clone();
        super::super::advance_plugin_snapshot_watermark(
            &mut mutated,
            "app-record-2771018",
            432,
            true,
            &[494564, 494568],
        );
        let mut changes = merged_document_patch(&original, &mutated).unwrap();
        let watermarks = pop_watermarks(&mut changes).unwrap();
        assert_eq!(
            python_json_compact(&changes),
            r#"{"spec":{"devices":{"app-record-2771018":{"plugins":{}}}}}"#
        );
        assert_eq!(
            watermarks,
            vec![
                (
                    "$.spec.devices.\"app-record-2771018\".complete_generation".to_string(),
                    432
                ),
                (
                    "$.spec.devices.\"app-record-2771018\".plugins.\"494564\"".to_string(),
                    432
                ),
                (
                    "$.spec.devices.\"app-record-2771018\".plugins.\"494568\"".to_string(),
                    432
                ),
            ]
        );
    }

    #[test]
    fn the_update_renders_the_source_text_statement() {
        let patch = r#"{"spec":{"devices":{"app-record-2771018":{"plugins":{}}}}}"#;
        let watermarks = vec![
            (
                "$.spec.devices.\"app-record-2771018\".complete_generation".to_string(),
                432,
            ),
            (
                "$.spec.devices.\"app-record-2771018\".plugins.\"494564\"".to_string(),
                432,
            ),
        ];
        let statement = merged_update_statement(2769652, 2399, patch, &watermarks);
        assert_eq!(
            statement,
            r#"UPDATE kinds SET json=json_set(json_merge_patch(kinds.json, '{\"spec\":{\"devices\":{\"app-record-2771018\":{\"plugins\":{}}}}}'), '$.spec.revision', coalesce(CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$."spec"'), '$."revision"') WHEN 'null' THEN NULL ELSE CAST(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$."spec"'), '$."revision"') AS SIGNED INTEGER) END, 0) + 1, '$.spec.devices.\"app-record-2771018\".complete_generation', greatest(coalesce(CAST(json_extract(kinds.json, '$.spec.devices.\"app-record-2771018\".complete_generation') AS SIGNED INTEGER), 0), 432), '$.spec.devices.\"app-record-2771018\".plugins.\"494564\"', greatest(coalesce(CAST(json_extract(kinds.json, '$.spec.devices.\"app-record-2771018\".plugins.\"494564\"') AS SIGNED INTEGER), 0), 432)), updated_at=now() WHERE kinds.id = 2769652 AND kinds.user_id = 2399 AND kinds.kind = 'PluginSyncState' AND kinds.namespace = 'plugin-sync' AND kinds.name = 'account' AND kinds.is_active IS true"#
        );
        assert!(!statement.contains('?'));
    }

    #[test]
    fn the_readback_uses_the_merge_identity() {
        let statement = merged_readback_statement(2769652, 2399);
        assert_eq!(
            statement,
            "SELECT kinds.json \nFROM kinds \nWHERE kinds.id = 2769652 AND kinds.user_id = \
             2399 AND kinds.kind = 'PluginSyncState' AND kinds.namespace = 'plugin-sync' AND \
             kinds.name = 'account' AND kinds.is_active IS true"
        );
        assert!(!statement.contains('?'));
    }

    #[test]
    fn a_non_integer_watermark_conflicts() {
        let original = json!({"spec": {"devices": {"d": {"complete_generation": 1}}}});
        let mutated = json!({"spec": {"devices": {"d": {"complete_generation": true}}}});
        let mut changes = merged_document_patch(&original, &mutated).unwrap();
        assert_eq!(
            crate::plugins_installed::write_coordination::plugin_write_error_code(
                &pop_watermarks(&mut changes).unwrap_err()
            ),
            Some("plugin_write_conflict")
        );
    }
}

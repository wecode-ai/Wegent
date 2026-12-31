// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the marketplace-install local-intent protocol.

use std::sync::{Arc, Mutex};

use brz_mysql::{FromMysqlRow, MysqlArgs, MysqlExecution, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};

use super::*;

#[test]
fn validates_local_identifiers() {
    assert!(valid_identifier("adc55c907bca"));
    assert!(valid_identifier("instance:1"));
    assert!(valid_identifier("a-b_c.d:e"));
    for bad in ["", "../x", " x", "a/b", "-lead", ".dot"] {
        assert!(!valid_identifier(bad), "{bad:?} must be rejected");
    }
    let long = "a".repeat(129);
    assert!(!valid_identifier(&long));
}

#[test]
fn local_delivery_mode_requires_both_identifiers() {
    assert!(!validate_local_request(None, None, None).unwrap());
    assert!(validate_local_request(Some("local_pull_v1"), Some("inst"), Some("op")).unwrap());
    let unsupported = validate_local_request(Some("other"), Some("inst"), Some("op")).unwrap_err();
    assert_eq!(unsupported.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let missing = validate_local_request(Some("local_pull_v1"), Some("inst"), None).unwrap_err();
    assert_eq!(missing.status(), StatusCode::UNPROCESSABLE_ENTITY);
}

#[test]
fn request_hash_matches_the_recorded_source_slot() {
    // The recorded `PluginSyncState.localIntents[adc55c…][2769336]` slot stores
    // this `requestHash` for `action=install`, `target=36`, no release, order 10.
    assert_eq!(
        request_hash(None, 36, None, false, 10),
        "5cad457c88b7ca503d3f298fdf2cb54088e884f208e8f91aced76fe0d8c010d0"
    );
}

#[test]
fn request_hash_python_json_encoding() {
    // `json.dumps(..., sort_keys=True, separators=(",", ":"))` puts the top
    // level in `action,intentOrder,payload,target` order.
    use sha2::{Digest, Sha256};
    let expected = format!(
        "{:x}",
        Sha256::digest(
            br#"{"action":"install","intentOrder":3,"payload":{"releaseId":131,"restoreDeleted":true},"target":7}"#
        )
    );
    assert_eq!(request_hash(None, 7, Some(131), true, 3), expected);
}

fn recorded_state() -> Value {
    json!({
        "kind": "PluginSyncState",
        "spec": {
            "localIntents": {
                "adc55c907bcae71967f9f98d7051d699df5ae1f8aebee3654206a27fc6831527": {
                    "2769336": {
                        "action": "install",
                        "installedId": 2769336,
                        "intentOrder": 10,
                        "operationId": "411e29bf-fb41-4f03-af8c-41f0f3ee0a28",
                        "requestHash": "5cad457c88b7ca503d3f298fdf2cb54088e884f208e8f91aced76fe0d8c010d0",
                        "installedRevision": 1
                    }
                }
            }
        }
    })
}

const INSTANCE: &str = "adc55c907bcae71967f9f98d7051d699df5ae1f8aebee3654206a27fc6831527";
const OPERATION: &str = "411e29bf-fb41-4f03-af8c-41f0f3ee0a28";

#[test]
fn lookup_operation_reads_the_recorded_slot() {
    let slot = lookup_operation(&recorded_state(), INSTANCE, OPERATION)
        .unwrap()
        .expect("the recorded operation is present");
    assert_eq!(slot.installed_id, 2769336);
    assert_eq!(slot.installed_revision, 1);
    assert_eq!(slot.action, "install");
    assert_eq!(
        slot.request_hash,
        "5cad457c88b7ca503d3f298fdf2cb54088e884f208e8f91aced76fe0d8c010d0"
    );
}

#[test]
fn lookup_operation_rejects_duplicates_and_non_object_slots() {
    let mut state = recorded_state();
    let slots = state["spec"]["localIntents"][INSTANCE]
        .as_object_mut()
        .unwrap();
    slots.insert("111".to_string(), slots["2769336"].clone());
    let error = lookup_operation(&state, INSTANCE, OPERATION).unwrap_err();
    assert_eq!(dispatch_reason(&error), Some("plugin_write_conflict"));

    let mut bad = recorded_state();
    bad["spec"]["localIntents"][INSTANCE] = json!("not-an-object");
    let error = lookup_operation(&bad, INSTANCE, OPERATION).unwrap_err();
    assert_eq!(dispatch_reason(&error), Some("plugin_write_conflict"));
}

/// The `InvalidQuery` reason string of a coordination error.
fn dispatch_reason(error: &brz_mysql::MysqlError) -> Option<&str> {
    match error {
        brz_mysql::MysqlError::InvalidQuery { reason } => Some(reason.as_str()),
        _ => None,
    }
}

/// Record one transaction's statements in call order.
#[derive(Clone, Default)]
struct RecordingTransaction {
    statements: Arc<Mutex<Vec<String>>>,
}

impl RecordingTransaction {
    fn statements(&self) -> Vec<String> {
        self.statements.lock().unwrap().clone()
    }

    fn record(&self, sql: &str) {
        self.statements
            .lock()
            .unwrap()
            .push(sql.split_whitespace().collect::<Vec<_>>().join(" "));
    }
}

impl MysqlTransaction for RecordingTransaction {
    async fn execute<S, A>(&mut self, sql: S, _: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        self.record(sql.as_ref());
        Ok(MysqlExecution {
            rows_affected: 1,
            last_insert_id: 1,
        })
    }

    async fn fetch_optional<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql.as_ref());
        Ok(None)
    }

    async fn fetch_one<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<T>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql.as_ref());
        panic!("the resolution path never reads a single row")
    }

    fn fetch<'transaction, S, A, T>(
        &'transaction mut self,
        _: S,
        _: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'transaction
    where
        S: AsRef<str> + Send + 'transaction,
        A: MysqlArgs + Send + 'transaction,
        T: FromMysqlRow + Send + 'transaction,
    {
        futures_util::stream::empty()
    }

    async fn fetch_all<S, A, T>(&mut self, sql: S, _: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        self.record(sql.as_ref());
        Ok(Vec::new())
    }
}

#[tokio::test]
async fn the_new_operation_reads_revisions_then_account_state() {
    let mut transaction = RecordingTransaction::default();
    let mut query = &mut transaction;
    let outcome = resolve_operation(
        &mut query,
        91,
        "@operation:i:o",
        None,
        INSTANCE,
        OPERATION,
        "hash",
    )
    .await
    .expect("the empty account state resolves to a new operation");
    assert!(matches!(outcome, LocalResolution::Fresh(_)));
    let statements = transaction.statements();
    assert_eq!(statements.len(), 2, "{statements:#?}");
    // `_acquire_plugin_write_lock`: `read_plugin_revisions` on the operation name.
    assert!(statements[0].contains("SELECT kinds.id, kinds.json FROM kinds"));
    assert!(statements[0].contains("kinds.name = '@operation:i:o'"));
    assert!(
        statements
            .iter()
            .all(|s| s.contains("kinds.user_id = 91") && !s.contains('?'))
    );
    // `_replay_operation` -> `lock_plugin_sync_state`.
    assert!(statements[1].contains("kinds.kind = 'PluginSyncState'"));
}

#[test]
fn empty_source_device_is_optional_but_required_ids_stay_strict() {
    assert!(valid_source_device(None));
    assert!(valid_source_device(Some("")));
    assert!(valid_source_device(Some("device:1")));
    assert!(!valid_source_device(Some(" ")));
    assert!(!valid_source_device(Some("../x")));
    assert!(!valid_identifier(""));
}

#[tokio::test]
async fn disabled_mutation_checks_the_existing_order_without_advancing_it() {
    let mut transaction = RecordingTransaction::default();
    let operation = local_mutation::LocalIntentRequest {
        user: 91,
        name: "@operation:i:o",
        instance: "i",
        operation: "o",
        hash: "hash",
        target: 7,
        order: 11,
    };
    let error = operation
        .lookup(&mut &mut transaction, None)
        .await
        .unwrap_err();
    let http = map_local_error(error);
    assert_eq!(http.status(), StatusCode::CONFLICT);
    assert_eq!(http.body_json(), json!({"detail":"LOCAL_SYNC_DISABLED"}));
    let sql = transaction.statements();
    assert_eq!(sql.len(), 3);
    assert!(sql[0].contains("kinds.name = '@operation:i:o'"));
    assert!(sql[1].contains("kinds.kind = 'PluginSyncState'"));
    assert_eq!(sql[1], sql[2]);
}

#[test]
fn install_slot_uses_persisted_revision_before_public_projection() {
    let mut row = super::super::KindRow {
        id: 85,
        json: crate::plugins_installed::test_support::installed_document(85),
    };
    row.json["spec"]["revision"] = json!(7);
    let mut state = json!({"spec":{}});
    let item = remember_install(&mut state, &row, "device", "op", 3, "hash", "install").unwrap();
    assert!(item["spec"].get("revision").is_none());
    assert_eq!(
        state["spec"]["localIntents"]["device"]["85"]["installedRevision"],
        7
    );
    assert_eq!(state["spec"]["localIntentOrders"]["device"]["85"], 3);
    assert!(remember_install(&mut state, &row, "device", "older", 2, "hash", "install").is_err());
}

#[test]
fn missing_release_or_plugin_is_a_terminal_local_rejection() {
    for reason in [
        "MARKETPLACE_PLUGIN_NOT_FOUND",
        "INSTALLABLE_RELEASE_NOT_FOUND",
    ] {
        assert_eq!(
            map_local_error(coordination_error(reason)).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            map_install_error(coordination_error(reason)).status(),
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        map_local_error(coordination_error("plugin_write_unavailable")).status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}

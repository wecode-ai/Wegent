// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the queue runner annotation chain.

use super::*;
use serde_json::json;

// Source seq 4851268: the recorded `_device_candidates` fixed-device
// authority exchange (project 273190/2561863, device 930784, actor 2).
const RECORDED_DEVICE_CANDIDATES_SQL: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at \nFROM kinds \nWHERE (kinds.id IN (273190, 2561863) OR kinds.id = 930784 AND kinds.user_id = 2) AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active IS true AND kinds.id = 930784";

#[test]
fn device_candidates_statement_matches_the_recorded_exchange() {
    let allowed = [273190, 2561863].into_iter().collect::<SetOrder>();
    let fixed = json!({"mode":"fixed","environment_id":"930784"});
    assert_eq!(
        device_candidates_sql(&allowed, &fixed, 2, true),
        RECORDED_DEVICE_CANDIDATES_SQL,
    );
}

// The recorded grant predicate keeps the Source role order.
#[test]
fn device_grant_role_list_keeps_the_source_order() {
    assert_eq!(DEVICE_GRANT_ROLES, "('Owner', 'Maintainer', 'Developer')");
}

#[test]
fn personal_owner_skips_workspace_devices() {
    assert_eq!(personal_owner(&device_row(json!({"spec": {}}))), Some(2));
}

fn device_row(document: Value) -> KindRow {
    KindRow {
        id: 930784,
        user_id: 2,
        kind: "Device".to_string(),
        name: "executor".to_string(),
        namespace: "default".to_string(),
        json: Json(document),
        is_active: 1,
        created_at: None,
        updated_at: None,
    }
}

// Source seqs 4851176 / 4851237: the workspace and project Device grants.
#[tokio::test]
async fn device_grants_render_the_recorded_entity_predicates() {
    use crate::sql_test_support::KindQueryCapture;
    let mysql = KindQueryCapture::default();
    let _ = device_grants(&mysql, "workspace", "353932")
        .await
        .expect("captured");
    let _ = device_grants(&mysql, "project", "5049883596412196850")
        .await
        .expect("captured");
    let queries: Vec<String> = mysql.queries().into_iter().map(|q| q.sql).collect();
    assert!(queries[0].contains(
        "WHERE resource_members.resource_type = 'Device' AND \
         resource_members.entity_type = 'workspace' AND \
         resource_members.entity_id = '353932' AND \
         resource_members.status = 'approved' AND \
         resource_members.`role` IN ('Owner', 'Maintainer', 'Developer')"
    ));
    assert!(queries[1].contains(
        "resource_members.entity_type = 'project' AND \
         resource_members.entity_id = '5049883596412196850'"
    ));
}

// Source seq 4851256: the agent's legacy reference is read from the full
// loop_items projection scoped to the project and the agent id.
#[tokio::test]
async fn legacy_agent_read_matches_the_recorded_statement() {
    use crate::sql_test_support::KindQueryCapture;
    let mysql = KindQueryCapture::default();
    let ids = legacy_project_environment_ids(
        &mysql,
        5049883596412196850,
        353932,
        None,
        "7186182149807537445",
    )
    .await
    .expect("captured");
    assert!(ids.is_empty());
    let sql = mysql.queries()[0].sql.clone();
    assert!(sql.contains("loop_items.cloud_project_id = '5049883596412196850'"));
    assert!(sql.contains("loop_items.id = '7186182149807537445'"));
    assert!(sql.contains("loop_items.resource_type IN ('chat_agent')"));
}

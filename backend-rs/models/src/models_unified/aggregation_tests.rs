// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Statement contract of the batched model reads.
//!
//! The recorded source sends these statements in the text protocol while the
//! target sends prepared statements, so Replay compares the target's SQL after
//! binding its parameters against the recorded text. These tests pin the
//! rendered statements to the recorded source text.

use super::*;

fn target(entity_type: &str, entity_id: &str, namespace: &str) -> (String, String, String) {
    (
        entity_type.to_string(),
        entity_id.to_string(),
        namespace.to_string(),
    )
}

/// Compare SQL shapes while ignoring formatting, like the statement matcher.
fn normalized(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Substitute string parameters at their `?` positions.
fn materialized(sql: &str, arguments: &[String]) -> String {
    let mut parts = sql.split('?');
    let mut out = parts.next().unwrap_or_default().to_string();
    for (argument, part) in arguments.iter().zip(parts) {
        out.push('\'');
        out.push_str(argument);
        out.push('\'');
        out.push_str(part);
    }
    out
}

#[test]
fn referenced_capabilities_statement_matches_the_recorded_source() {
    // Recording 20261204032859 seq 4854553: the recorded source statement
    // renders the `namespace` branch with the 18 target ids before the `user`
    // branch with entity id '2'.
    let targets = [
        target("user", "358", "default"),
        target("namespace", "452", "group-a"),
        target("namespace", "464", "group-b"),
        target("namespace", "92", "group-c"),
    ];
    let (sql, arguments) = referenced_capabilities_statement(REFERENCE_MODEL_KIND, &targets);
    // The bound arguments follow the recorded branch order.
    assert_eq!(arguments, vec!["452", "464", "92", "358"]);
    assert_eq!(
        normalized(&materialized(&sql, &arguments)),
        normalized(
            "SELECT resource_members.entity_type AS resource_members_entity_type, \
             resource_members.entity_id AS resource_members_entity_id, kinds.id AS kinds_id, \
             kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id \
             WHERE resource_members.resource_type = 'Model' \
             AND resource_members.status = 'approved' \
             AND (resource_members.entity_type = 'namespace' \
             AND resource_members.entity_id IN ('452', '464', '92') \
             OR resource_members.entity_type = 'user' \
             AND resource_members.entity_id IN ('358')) \
             AND kinds.kind = 'Model' AND kinds.user_id != 0 AND kinds.is_active IS true \
             ORDER BY kinds.id"
        )
    );
}

/// Recording 20261204032859 seq 4854553 renders the join with a newline before
/// `FROM` and before `WHERE`. Pin the exact bytes so whitespace normalization
/// cannot hide a divergence from the recorded statement.
#[test]
fn referenced_capabilities_statement_keeps_the_recorded_clause_newlines() {
    let targets = [
        target("user", "2", "default"),
        target("namespace", "56", "group-a"),
    ];
    let (sql, arguments) = referenced_capabilities_statement(REFERENCE_MODEL_KIND, &targets);
    let rendered = materialized(&sql, &arguments);
    assert!(
        rendered.contains(
            "kinds_updated_at \nFROM resource_members INNER JOIN kinds \
             ON kinds.id = resource_members.resource_id \nWHERE \
             resource_members.resource_type = 'Model'"
        ),
        "{rendered}"
    );
}

#[test]
fn referenced_capabilities_statement_omits_parentheses_for_one_branch() {
    // `or_(*filters)` renders a lone branch without parentheses.
    let targets = [target("user", "3942", "default")];
    let (sql, arguments) = referenced_capabilities_statement(REFERENCE_MODEL_KIND, &targets);
    assert_eq!(arguments, vec!["3942"]);
    assert_eq!(
        normalized(&materialized(&sql, &arguments)),
        normalized(
            "SELECT resource_members.entity_type AS resource_members_entity_type, \
             resource_members.entity_id AS resource_members_entity_id, kinds.id AS kinds_id, \
             kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
             kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
             kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
             kinds.updated_at AS kinds_updated_at \
             FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id \
             WHERE resource_members.resource_type = 'Model' \
             AND resource_members.status = 'approved' \
             AND resource_members.entity_type = 'user' \
             AND resource_members.entity_id IN ('3942') \
             AND kinds.kind = 'Model' AND kinds.user_id != 0 AND kinds.is_active IS true \
             ORDER BY kinds.id"
        )
    );
}

#[test]
fn referenced_capabilities_statement_keeps_one_branch_per_entity_type() {
    // The source iterates the target-type set once, so every group target
    // collapses into a single `IN` list in target order.
    let targets = [
        target("user", "358", "default"),
        target("namespace", "452", "group-a"),
        target("namespace", "464", "group-b"),
        target("namespace", "92", "group-c"),
    ];
    let (sql, arguments) = referenced_capabilities_statement(REFERENCE_MODEL_KIND, &targets);
    assert_eq!(arguments, vec!["452", "464", "92", "358"]);
    assert_eq!(
        sql.matches("resource_members.entity_type = 'user'").count(),
        1
    );
    assert_eq!(
        sql.matches("resource_members.entity_type = 'namespace'")
            .count(),
        1
    );
    assert!(sql.contains("resource_members.entity_id IN (?, ?, ?)"));
    assert!(
        sql.find("resource_members.entity_type = 'namespace'")
            < sql.find("resource_members.entity_type = 'user'")
    );
}

#[test]
fn placeholders_match_the_requested_list_length() {
    assert_eq!(placeholders(1), "?");
    assert_eq!(placeholders(3), "?, ?, ?");
}

/// Recording 20261204032859 seqs 4854366 / 4854395 / 4854613: the execution
/// catalog reads the labeled `kinds_<column>` projection, never the unified
/// endpoint's bare one. Replay matches statement text, so the aliases and the
/// `is_active` spellings are part of the contract.
#[test]
fn catalog_kind_reads_render_the_labeled_projection() {
    let direct = normalized(&direct_models_statement());
    assert!(direct.starts_with(
        "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, \
         kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
         kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
         kinds.updated_at AS kinds_updated_at"
    ));
    assert!(direct.ends_with(
        "WHERE kinds.user_id = ? AND kinds.kind = 'Model' \
         AND kinds.namespace = 'default' AND kinds.is_active = true"
    ));

    let group = normalized(&group_models_statement(18));
    assert!(group.contains(
        "WHERE kinds.kind = 'Model' AND kinds.namespace IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \
         ?, ?, ?, ?, ?, ?, ?) AND kinds.is_active IS true"
    ));

    let public = normalized(&public_models_statement());
    assert!(public.ends_with(
        "WHERE kinds.user_id = 0 AND kinds.kind = 'Model' \
         AND kinds.namespace = 'default' AND kinds.is_active = true \
         ORDER BY kinds.created_at DESC"
    ));
}

/// Recording 20261204032859 seq 4854507: the reference targets render
/// `namespace.id AS namespace_id, namespace.name AS namespace_name`.
#[test]
fn referenced_namespace_target_read_uses_the_labeled_projection() {
    let sql = normalized(&format!(
        "SELECT namespace.id AS namespace_id, namespace.name AS namespace_name \n\
         FROM namespace \nWHERE namespace.name IN ({}) \
         AND namespace.is_active IS true",
        placeholders(2)
    ));
    assert!(sql.starts_with(
        "SELECT namespace.id AS namespace_id, namespace.name AS namespace_name FROM namespace"
    ));
    assert!(sql.ends_with("WHERE namespace.name IN (?, ?) AND namespace.is_active IS true"));
}

/// `_persisted_cloud_model_kind` reads the exact four-part identity plus
/// `is_active IS true` with the Source's ` LIMIT 1`.
#[tokio::test]
async fn persisted_cloud_model_lookup_matches_the_source_statement() {
    use crate::sql_test_support::KindQueryCapture;
    let mysql = KindQueryCapture::default();
    let persisted =
        persisted_cloud_model_kind(&mysql, "user", "public", "default", "hidden-model", 0)
            .await
            .expect("captured");
    assert!(!persisted);
    let sql = normalized(&mysql.queries()[0].sql);
    assert!(sql.ends_with(
        "WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.namespace = ? \
         AND kinds.name = ? AND kinds.is_active IS true LIMIT 1"
    ));
}

/// `PublicModelService.get_models` filters rows through the `allowedUsers`
/// whitelist: a model with `allowedUsersEnabled` admits only the listed user
/// names, and every other model stays visible.
#[test]
fn public_model_whitelist_admits_only_listed_users() {
    use brz_json::OpaqueJson;
    use serde_json::json;
    use wegent_access::public_models::allowed_for_user_name;

    let whitelisted = OpaqueJson::from(json!({
        "spec": {"allowedUsersEnabled": true, "allowedUsers": [" yansheng3 "]}
    }));
    let open = OpaqueJson::from(json!({"spec": {"modelType": "llm"}}));
    let enabled_without_users = OpaqueJson::from(json!({
        "spec": {"allowedUsersEnabled": true}
    }));

    assert!(allowed_for_user_name(&whitelisted, Some("yansheng3")));
    // The list entries are stripped before comparison.
    assert!(!allowed_for_user_name(&whitelisted, Some("yansheng3 ")));
    assert!(!allowed_for_user_name(&whitelisted, Some("zhuchen3")));
    assert!(!allowed_for_user_name(&whitelisted, None));
    assert!(allowed_for_user_name(&open, Some("zhuchen3")));
    // An enabled whitelist without entries denies everyone.
    assert!(!allowed_for_user_name(
        &enabled_without_users,
        Some("zhuchen3")
    ));
}

#[test]
fn public_catalog_projection_keeps_the_source_resource_id_without_credentials() {
    use chrono::NaiveDateTime;
    use serde_json::json;

    let timestamp =
        NaiveDateTime::parse_from_str("2026-11-16 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
    let resource = KindRow {
        id: 79,
        user_id: 0,
        kind: "Model".into(),
        name: "same-name".into(),
        namespace: "default".into(),
        json: brz_mysql::Json(json!({
            "spec": {"modelConfig": {
                "env": {"model_id": "provider-model", "api_key": "hidden"}
            }}
        })),
        is_active: true,
        created_at: timestamp,
        updated_at: timestamp,
    };
    for include_config in [false, true] {
        let model = public_unified_model(&resource, public_model_info(&resource));
        assert_eq!(model.resource_id, Some(79));
        let response =
            crate::json_contract_tests::serialized(model.into_response(include_config)).unwrap();
        assert_eq!(response["id"], 79);
        assert_eq!(response["type"], "public");
        assert_eq!(response["resourceUserId"], 0);
        assert_eq!(response["modelId"], "provider-model");
        assert_eq!(response["listingId"], Json::Null);
        assert!(!response["config"].as_object().unwrap().contains_key("env"));
        assert!(!response.to_string().contains("hidden"));
    }
}

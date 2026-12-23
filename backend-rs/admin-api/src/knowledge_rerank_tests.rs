// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::model_policy::allowed_origins_from;
use super::*;

fn kind(spec: Value) -> KindRow {
    KindRow {
        id: 7,
        user_id: 0,
        kind: "Model".to_string(),
        name: "rerank-a".to_string(),
        namespace: "default".to_string(),
        json: Json(json!({"metadata": {"displayName": "Rerank A"}, "spec": spec})),
        is_active: 1,
        updated_at: None,
    }
}

#[test]
fn routes_are_registered_in_the_admin_router() {
    let routes = crate::registered_routes();
    assert!(routes.contains(&("/api/admin/system-config/knowledge-rerank", 1 << 1)));
    assert!(routes.contains(&("/api/admin/system-config/knowledge-rerank", 1 << 6)));
    assert!(routes.contains(&("/api/knowledge-bases/rerank-options", 1 << 1)));
}

#[test]
fn origin_scope_requires_exact_normalized_origin() {
    let mut scope = allowed_origins_from(vec!["http://rerank.local".to_string()]);
    assert!(scope.contains(&("http".into(), "rerank.local".into(), 80)));
    scope = allowed_origins_from(vec!["https://rerank.local:443/".to_string()]);
    assert!(scope.contains(&("https".into(), "rerank.local".into(), 443)));
    let disallowed = allowed_origins_from(vec!["http://rerank.local/path".to_string()]);
    assert!(disallowed.is_empty());
}

#[test]
fn update_input_is_strict_about_fields_and_bounds() {
    assert!(parse_update(&json!({"enabled": true})).is_ok());
    assert!(parse_update(&json!({"enabled": 1})).is_err());
    assert!(parse_update(&json!({"enabled": true, "extra": 1})).is_err());
    assert!(parse_update(&json!({"enabled": true, "expected_version": -1})).is_err());
    assert!(parse_update(&json!({"enabled": false, "approved_models": [{"id": 1, "name": "a", "namespace": " "}]})).is_err());
}

#[test]
fn fingerprint_changes_with_identity_version_and_endpoint() {
    let base = kind(json!({
        "modelType": "rerank",
        "modelConfig": {"env": {"model_id": "m", "base_url": "http://rerank.local/v1"}},
        "rerankConfig": {"top_n": 10}
    }));
    let first = model_fingerprint(&base);
    let mut changed = base.clone();
    changed.json = Json(json!({
        "metadata": {"displayName": "Rerank A"},
        "spec": {
            "modelType": "rerank",
            "modelConfig": {"env": {"model_id": "m2", "base_url": "http://rerank.local/v1"}},
            "rerankConfig": {"top_n": 10}
        }
    }));
    assert_ne!(first, model_fingerprint(&changed));
}

#[test]
fn approved_models_use_batch_query_and_report_untrusted_targets() {
    let model = kind(json!({
        "modelType": "rerank",
        "modelConfig": {"env": {"model_id": "m", "base_url": "http://public.example/v1"}}
    }));
    assert!(endpoint_validation_reason(&model, "x").is_some());
    assert!(!is_public_allowed_for_user(
        &json!({"spec": {"allowedUsersEnabled": true, "allowedUsers": ["alice"]}}),
        "bob"
    ));
    assert!(is_public_allowed_for_user(
        &json!({"spec": {"allowedUsersEnabled": true, "allowedUsers": ["alice"]}}),
        "alice"
    ));
}

#[test]
fn team_options_default_only_uses_filtered_visible_models() {
    let policy = StoredPolicy {
        enabled: true,
        default_model: Some(ModelRef {
            id: 7,
            name: "rerank-private".into(),
            namespace: "private-rerank".into(),
        }),
        approved_models: vec![ApprovedRecord {
            id: 7,
            name: "rerank-private".into(),
            namespace: "private-rerank".into(),
            fingerprint: "fingerprint".into(),
            approved_at: "2026-01-01T00:00:00Z".into(),
            approved_by: None,
        }],
    };
    let other = ModelRefView {
        id: 8,
        name: "rerank-visible".into(),
        namespace: "default".into(),
        display_name: Some("Rerank Visible".into()),
    };
    let default = ModelRefView {
        id: 7,
        name: "rerank-private".into(),
        namespace: "private-rerank".into(),
        display_name: Some("Rerank Private".into()),
    };
    let hidden = build_team_options_response(&policy, vec![other.clone()]);
    assert!(hidden.default_model.is_none());
    assert!(!hidden.default_model_valid);
    assert_eq!(
        wegent_backend_test_support::serialized(hidden).expect("serializes"),
        json!({
            "system_enabled": true,
            "default_model": null,
            "default_model_valid": false,
            "models": [{
                "id": 8,
                "name": "rerank-visible",
                "namespace": "default",
                "display_name": "Rerank Visible"
            }]
        })
    );

    let visible = build_team_options_response(&policy, vec![default, other]);
    assert_eq!(
        visible.default_model.as_ref().map(|model| model.id),
        Some(7)
    );
    assert!(visible.default_model_valid);
    assert_eq!(visible.models.len(), 2);
}

#[tokio::test]
async fn team_options_hide_allowlist_excluded_default_from_response_json() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};

    let model = KindRow {
        id: 7,
        user_id: 0,
        kind: "Model".into(),
        name: "rerank-private".into(),
        namespace: "private-rerank".into(),
        json: Json(json!({
            "metadata": {"displayName": "Rerank Private"},
            "spec": {
                "modelType": "rerank",
                "allowedUsersEnabled": true,
                "allowedUsers": ["alice"],
                "modelConfig": {
                    "env": {
                        "model_id": "m",
                        "base_url": "http://rerank.local/v1"
                    }
                }
            }
        })),
        is_active: 1,
        updated_at: None,
    };
    let stored = json!({
        "enabled": true,
        "default_model": {
            "id": 7,
            "name": "rerank-private",
            "namespace": "private-rerank"
        },
        "approved_models": [{
            "id": 7,
            "name": "rerank-private",
            "namespace": "private-rerank",
            "fingerprint": model_fingerprint(&model),
            "approved_at": "2026-01-01T00:00:00Z"
        }]
    });
    let config_columns = vec![
        ("system_configs_id", I64(1)),
        (
            "system_configs_config_key",
            Text("knowledge_rerank_policy".into()),
        ),
        ("system_configs_config_value", Text(stored.to_string())),
        ("system_configs_version", I64(1)),
    ];
    let kind_columns = vec![
        ("kinds_id", I64(7)),
        ("kinds_user_id", I64(0)),
        ("kinds_kind", Text("Model".into())),
        ("kinds_name", Text("rerank-private".into())),
        ("kinds_namespace", Text("private-rerank".into())),
        ("kinds_json", Text(model.json.0.to_string())),
        ("kinds_is_active", I8(1)),
        ("kinds_updated_at", Null),
    ];
    let db = MysqlRows::start_results(move |sql| {
        if sql.contains("FROM system_configs") {
            (config_columns.clone(), vec![config_columns.clone()])
        } else {
            (kind_columns.clone(), vec![kind_columns.clone()])
        }
    })
    .await;
    let response = team_options(&db.mysql, "bob").await.expect("team options");
    assert_eq!(
        wegent_backend_test_support::serialized(response).expect("serializes"),
        json!({
            "system_enabled": true,
            "default_model": null,
            "default_model_valid": false,
            "models": []
        })
    );
}

#[test]
fn response_field_order_matches_python_models() {
    let response = PolicyResponse {
        version: 0,
        enabled: false,
        default_model: None,
        default_model_valid: false,
        approved_models: Vec::new(),
        available_models: Vec::new(),
    };
    let rendered = wegent_backend_test_support::serialized(response).expect("serializes");
    let keys: Vec<&str> = rendered
        .as_object()
        .expect("object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "version",
            "enabled",
            "default_model",
            "default_model_valid",
            "approved_models",
            "available_models",
        ]
    );
}

fn compatibility_vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../shared/knowledge_module/rerank_compat_vectors.json"
    ))
    .expect("shared rerank compatibility vectors")
}

#[test]
fn shared_fingerprint_vectors_match_python() {
    let vectors = compatibility_vectors();
    for entry in vectors["fingerprints"]
        .as_array()
        .expect("fingerprint vectors")
    {
        let model = &entry["model"];
        let updated_at = model["updated_at"].as_str().map(|value| {
            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
                .or_else(|_| chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S"))
                .expect("fixture timestamp")
        });
        let kind = KindRow {
            id: model["id"].as_i64().expect("id"),
            user_id: model["user_id"].as_i64().expect("user id"),
            kind: model["kind"].as_str().expect("kind").to_string(),
            name: model["name"].as_str().expect("name").to_string(),
            namespace: model["namespace"].as_str().expect("namespace").to_string(),
            json: Json(model["json"].clone()),
            is_active: 1,
            updated_at,
        };
        assert_eq!(
            model_fingerprint(&kind),
            entry["expected"].as_str().expect("expected fingerprint"),
            "fingerprint vector {}",
            entry["name"].as_str().unwrap_or("")
        );
    }
}

#[test]
fn shared_origin_vectors_normalize_identically() {
    let vectors = compatibility_vectors();
    for entry in vectors["origins"].as_array().expect("origin vectors") {
        let raw = entry["entry"].as_str().expect("origin entry");
        let expected = entry["origin"].as_array().expect("origin parts");
        let scope = allowed_origins_from(vec![raw.to_string()]);
        assert_eq!(
            scope,
            vec![(
                expected[0].as_str().unwrap_or("").to_string(),
                expected[1].as_str().unwrap_or("").to_string(),
                expected[2].as_u64().unwrap_or(0) as u16,
            )],
            "origin vector {raw}"
        );
    }
    for invalid in vectors["invalid_origin_entries"]
        .as_array()
        .expect("invalid origins")
    {
        let raw = invalid.as_str().expect("invalid origin");
        assert!(
            allowed_origins_from(vec![raw.to_string()]).is_empty(),
            "invalid origin {raw} must not be trusted"
        );
    }
}

#[test]
fn shared_capacity_and_version_vectors_match_policy_contract() {
    let vectors = compatibility_vectors();
    let max_chars = vectors["capacity"]["max_chars"].as_u64().expect("max") as usize;
    let accepted = "x".repeat(vectors["capacity"]["accepted_length"].as_u64().unwrap() as usize);
    let rejected = "x".repeat(vectors["capacity"]["rejected_length"].as_u64().unwrap() as usize);
    assert_eq!(accepted.chars().count(), max_chars);
    assert!(policy_within_capacity(&accepted));
    assert!(!policy_within_capacity(&rejected));
    for check in vectors["version_checks"]
        .as_array()
        .expect("version checks")
    {
        let expected = check["expected"].as_i64();
        let version = check["version"].as_i64().expect("version");
        assert_eq!(
            expected_version_conflict(expected, version),
            check["conflict"].as_bool().expect("conflict")
        );
    }
}

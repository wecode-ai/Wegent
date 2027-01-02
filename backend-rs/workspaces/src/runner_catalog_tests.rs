// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for `GET /api/v1/resources/execution-environments`.
use super::*;
use brz_http_server::StatusCode;
use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as MysqlValue};

fn normalize(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn owned_devices_statement_matches_the_recorded_rendering() {
    assert_eq!(
        normalize(&owned_devices_sql(2065)),
        normalize(
            "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at FROM kinds WHERE kinds.user_id = 2065 AND kinds.namespace = 'default' AND kinds.kind = 'Device' AND kinds.is_active = true"
        )
    );
}

#[test]
fn readable_workspace_statement_matches_the_recorded_rendering() {
    assert_eq!(
        normalize(&readable_workspace_ids_sql(2065)),
        normalize(
            "SELECT anon_1.id FROM (SELECT kinds.id AS id FROM kinds WHERE kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND kinds.user_id = 2065 UNION ALL SELECT kinds.id AS id FROM kinds INNER JOIN (SELECT resource_members.resource_id AS resource_id, CASE resource_members.`role` WHEN 'Owner' THEN 'Maintainer' WHEN 'Reporter' THEN 'Viewer' ELSE resource_members.`role` END AS `role` FROM resource_members WHERE resource_members.resource_type = 'Workspace' AND resource_members.entity_type = 'user' AND resource_members.entity_id = '2065' AND resource_members.status = 'approved' AND resource_members.`role` IN ('Owner', 'Maintainer', 'Developer', 'Viewer', 'Reporter')) AS anon_2 ON anon_2.resource_id = kinds.id WHERE kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true AND kinds.user_id != 2065) AS anon_1"
        )
    );
}

#[test]
fn device_grants_statement_binds_the_workspace_and_roles() {
    let sql = workspace_device_grants_sql(201);
    assert!(sql.contains("resource_members.resource_type = 'Device'"));
    assert!(sql.contains("resource_members.entity_type = 'workspace'"));
    assert!(sql.contains("resource_members.entity_id = '201'"));
    assert!(sql.contains("resource_members.status = 'approved'"));
    assert!(sql.contains("resource_members.`role` IN ('Owner', 'Maintainer', 'Developer')"));
}

#[test]
fn devices_statement_keeps_the_membership_guard_and_active_filter() {
    let (sql, arguments) = devices_by_ids_sql(&[2772466, 2772467, 2772451]);
    assert!(sql.contains("WHERE kinds.id IN (?, ?, ?) AND kinds.is_active IS true"));
    assert_eq!(arguments.len(), 3);
    let (empty, arguments) = devices_by_ids_sql(&[]);
    assert!(empty.contains("kinds.id IN (NULL) AND (1 != 1)"));
    assert!(empty.contains("kinds.is_active IS true"));
    assert!(arguments.is_empty());
}

#[test]
fn locked_document_statement_matches_the_recorded_rendering() {
    assert_eq!(
        locked_document_sql(2772451),
        "SELECT kinds.json \nFROM kinds \nWHERE kinds.id = 2772451 FOR UPDATE"
    );
}

#[test]
fn device_identity_routes_follow_the_source_fallbacks() {
    let app = json!({"deviceType": "app", "deviceId": "device-electron-x"});
    assert_eq!(
        runtime_device_route_id(7, "tingting43", &app),
        "app-record-7"
    );
    assert_eq!(connection_route_id(7, "tingting43", &app), "app-record-7");

    let cloud = json!({"deviceType": "cloud", "deviceId": " "});
    // A whitespace-only logical id survives `str(...).strip()`.
    assert_eq!(runtime_device_route_id(8, "name-8", &cloud), "");
    // `device_connection_route_id` keeps the raw value for cloud devices.
    assert_eq!(connection_route_id(8, "name-8", &cloud), " ");

    let named = json!({"deviceType": "cloud", "cloudConfig": {"deviceId": "cloud-9"}});
    assert_eq!(runtime_device_route_id(9, "name-9", &named), "cloud-9");
    assert_eq!(connection_route_id(9, "name-9", &named), "cloud-9");

    let local = json!({"name": "legacy"});
    assert_eq!(runtime_device_route_id(10, "legacy", &local), "legacy");
    assert_eq!(connection_route_id(10, "legacy", &local), "legacy");

    assert_eq!(
        device_kind_type(&json!({"deviceType": 5})),
        DeviceKindType::Local
    );
    assert_eq!(device_kind_type(&json!({})), DeviceKindType::Local);
    assert_eq!(
        device_kind_type(&json!({"deviceType": "remote"})),
        DeviceKindType::Remote
    );
}

#[test]
fn matching_online_info_enforces_runtime_identity() {
    let matching = json!({"runtime_instance_id": "runtime-1"});
    let stale = json!({"runtime_instance_id": "runtime-2"});
    let unpinned = json!({"deviceType": "local"});
    assert!(
        matching_online_info(&json!({"runtimeInstanceId": "runtime-1"}), Some(&matching)).is_some()
    );
    assert!(
        matching_online_info(&json!({"runtimeInstanceId": "runtime-1"}), Some(&stale)).is_none()
    );
    assert!(matching_online_info(&unpinned, Some(&stale)).is_some());
    let app = json!({"deviceType": "app"});
    assert!(matching_online_info(&app, Some(&stale)).is_none());
    assert!(
        matching_online_info(
            &json!({"deviceType": "app", "runtimeInstanceId": "r"}),
            Some(&stale)
        )
        .is_none()
    );
}

#[test]
fn raw_status_matches_the_python_default_only_when_the_key_is_absent() {
    assert_eq!(raw_status(None), None);
    assert_eq!(raw_status(Some(&json!({}))), Some("online"));
    assert_eq!(raw_status(Some(&json!({"status": "busy"}))), Some("busy"));
    assert_eq!(raw_status(Some(&json!({"status": null}))), None);
}

#[test]
fn catalog_validation_defaults_and_field_order() {
    let catalog = validated_catalog(&json!({})).expect("missing report defaults");
    assert_eq!(catalog["errors"], json!([]));
    assert_eq!(catalog["runtimes"], json!([]));
    assert_eq!(catalog["models"], json!([]));

    let report = json!({
        "runtimes": ["codex"],
        "models": [{
            "runtime": "codex",
            "provider": "openai",
            "model_id": "gpt-6.2-sol",
            "label": "GPT-6.2-Sol",
            "local_model_id": "gpt-6.2-sol",
            "is_default": true,
        }],
    });
    let catalog = validated_catalog(&json!({"runnerCatalog": report})).expect("report validates");
    assert_eq!(catalog["runtimes"], json!(["codex"]));
    assert_eq!(catalog["errors"], json!([]));
    assert_eq!(
        catalog["models"][0],
        json!({
            "runtime": "codex",
            "provider": "openai",
            "model_id": "gpt-6.2-sol",
            "source": null,
            "cloud_model": null,
            "label": "GPT-6.2-Sol",
            "local_model_id": "gpt-6.2-sol",
            "account_label": "",
            "is_default": true,
            "default_reasoning_effort": null,
            "supported_reasoning_efforts": null,
        })
    );
    assert!(
        validated_catalog(&json!({"runnerCatalog": {"models": [{"runtime": "codex"}]}})).is_none()
    );
}

#[test]
fn catalog_entry_renders_the_source_row_shape() {
    let document = json!({
        "kind": "Device",
        "spec": {
            "deviceType": "app",
            "displayName": "tingting43",
            "runtimeInstanceId": "runtime-1",
            "runnerCatalog": {
                "errors": [],
                "runtimes": ["codex"],
                "models": [],
            },
        },
    });
    let device = DeviceKindRow {
        id: 2772451,
        user_id: 2065,
        name: "device-electron".to_string(),
        json: Json(Value::Object(Map::new())),
    };
    let entry = catalog_entry(&device, &document, "online", None).unwrap();
    assert_eq!(
        serde_json::to_value(&entry).unwrap(),
        json!({
            "id": "2772451",
            "device_key": "app-record-2772451",
            "name": "tingting43",
            "owner_type": "user",
            "owner_id": "2065",
            "status": "online",
            "project_authorized": false,
            "catalog_error": null,
            "models": [],
            "runtimes": ["codex"],
        })
    );

    let workspace_owned = json!({
        "spec": {
            "displayName": "shared",
            "workspaceOwnerId": 44,
            "runnerCatalog": {"errors": ["codex unreachable"]},
        },
    });
    let entry = catalog_entry(
        &device,
        &workspace_owned,
        "offline",
        Some(&HashSet::from([2772451])),
    )
    .unwrap();
    let value = serde_json::to_value(&entry).unwrap();
    assert_eq!(value["owner_type"], "workspace");
    assert_eq!(value["owner_id"], "44");
    assert_eq!(value["name"], "shared");
    assert_eq!(value["device_key"], "device-electron");
    assert_eq!(value["project_authorized"], true);
    assert_eq!(value["catalog_error"], "codex unreachable");

    let invalid = json!({"spec": {"runnerCatalog": {"models": [{"runtime": "codex"}]}}});
    assert!(catalog_entry(&device, &invalid, "offline", None).is_err());
}

struct Presence(HashMap<String, Value>);

#[async_trait::async_trait]
impl DevicePresence for Presence {
    async fn prepare_environment(
        &self,
        _owner: i64,
        _logical: &str,
        _route: &str,
        _environment: &str,
        _request: Value,
    ) -> Result<Value, crate::http_compat::FastApiError> {
        unreachable!("catalog reads cannot initialize devices")
    }
    async fn disconnect_runner(&self, _owner: i32, _device: &str) -> Result<(), String> {
        unreachable!("catalog reads cannot disconnect devices")
    }
    async fn refresh_catalog(&self, owner: i32, route: &str) -> Result<Value, String> {
        assert_eq!((owner, route), (2065, "app-record-7"));
        Ok(json!({"errors":[],"runtimes":["codex"],"models":[]}))
    }
    async fn online_info(&self, devices: &[(i32, String)]) -> Vec<Option<Value>> {
        devices
            .iter()
            .map(|(owner, route)| {
                self.0
                    .get(&format!("device:online:{owner}:{route}"))
                    .cloned()
            })
            .collect()
    }
}

struct NoProjects;

#[async_trait::async_trait]
impl ProjectEnvironments for NoProjects {
    async fn readable_project_environment_ids(
        &self,
        _transaction: &mut brz_mysql::MysqlTransactionService,
        _user_id: i32,
        _project_id: &str,
    ) -> Result<Option<HashSet<i64>>, brz_mysql::MysqlError> {
        Ok(None)
    }
}

/// The endpoint's required statement chain ends with the row lock read and
/// its transaction commit; the response renders the locked document.
#[tokio::test]
async fn manual_picker_excludes_workspace_devices_registered_by_the_actor() {
    let database = MysqlRows::start_results(|sql: &str| {
        assert_eq!(normalize(sql), normalize(&owned_devices_sql(2065)));
        let row = |id, spec: Value| {
            vec![
                ("kinds_id", MysqlValue::I64(id)),
                ("kinds_user_id", MysqlValue::I32(2065)),
                ("kinds_name", MysqlValue::Text(format!("device-{id}"))),
                (
                    "kinds_json",
                    MysqlValue::Text(json!({"spec":spec}).to_string()),
                ),
            ]
        };
        (
            row(7, json!({})),
            vec![row(7, json!({})), row(8, json!({"workspaceOwnerId":"99"}))],
        )
    })
    .await;
    let choices = personal_selection_environments(&database.mysql, 2065)
        .await
        .unwrap();
    assert_eq!(choices.len(), 1);
    assert_eq!(choices[0]["id"], "7");
    assert_eq!(choices[0]["project_authorized"], false);
}

#[tokio::test]
async fn catalog_reads_the_locked_report_and_renders_the_arrays() {
    let online = json!({
        "kind": "Device",
        "spec": {
            "deviceType": "app",
            "displayName": "workstation",
            "runtimeInstanceId": "runtime-1",
            "runnerCatalog": {
                "errors": [],
                "runtimes": ["codex"],
                "models": [],
            },
        },
    });
    let offline = json!({
        "kind": "Device",
        "spec": {"deviceType": "cloud", "displayName": "executor"},
    });
    let database = MysqlRows::start_results({
        let online = online.clone();
        let offline = offline.clone();
        move |sql: &str| {
            let row = |columns: Vec<(&'static str, MysqlValue)>| columns;
            if sql.contains("kinds.user_id = 2065 AND kinds.namespace = 'default'") {
                (
                    row(vec![("kinds_id", MysqlValue::I64(7))]),
                    vec![
                        row(vec![("kinds_id", MysqlValue::I64(7))]),
                        row(vec![("kinds_id", MysqlValue::I64(8))]),
                    ],
                )
            } else if sql.starts_with("SELECT anon_1.id FROM (SELECT kinds.id AS id") {
                (
                    row(vec![("id", MysqlValue::I64(7))]),
                    vec![
                        row(vec![("id", MysqlValue::I64(7))]),
                        row(vec![("id", MysqlValue::I64(10))]),
                    ],
                )
            } else if sql.contains("resource_members.entity_type = 'workspace'") {
                (
                    row(vec![("resource_members_resource_id", MysqlValue::I64(7))]),
                    Vec::new(),
                )
            } else if sql.contains("kinds.id IN") {
                (
                    row(vec![
                        ("kinds_id", MysqlValue::I64(7)),
                        ("kinds_user_id", MysqlValue::I32(2065)),
                        ("kinds_name", MysqlValue::Text("device-app".into())),
                        ("kinds_json", MysqlValue::Text(online.to_string())),
                    ]),
                    vec![
                        row(vec![
                            ("kinds_id", MysqlValue::I64(7)),
                            ("kinds_user_id", MysqlValue::I32(2065)),
                            ("kinds_name", MysqlValue::Text("device-app".into())),
                            ("kinds_json", MysqlValue::Text(online.to_string())),
                        ]),
                        row(vec![
                            ("kinds_id", MysqlValue::I64(8)),
                            ("kinds_user_id", MysqlValue::I32(2065)),
                            ("kinds_name", MysqlValue::Text("device-cloud".into())),
                            ("kinds_json", MysqlValue::Text(offline.to_string())),
                        ]),
                    ],
                )
            } else if sql.contains("FOR UPDATE") {
                (
                    row(vec![("json", MysqlValue::Text(online.to_string()))]),
                    vec![row(vec![("json", MysqlValue::Text(online.to_string()))])],
                )
            } else {
                (Vec::new(), Vec::new())
            }
        }
    })
    .await;
    let presence = Presence(HashMap::from([(
        "device:online:2065:app-record-7".to_string(),
        json!({"status": "online", "runtime_instance_id": "runtime-1"}),
    )]));

    let mut captured = None;
    database
        .mysql
        .with_transaction(async |transaction| {
            captured = Some(
                runner_catalog_rows(transaction, &presence, &NoProjects, 2065, None, None).await,
            );
            Ok::<(), brz_mysql::MysqlError>(())
        })
        .await
        .unwrap();
    let entries = captured.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&entries).unwrap(),
        json!([
            {
                "id": "7",
                "device_key": "app-record-7",
                "name": "workstation",
                "owner_type": "user",
                "owner_id": "2065",
                "status": "online",
                "project_authorized": false,
                "catalog_error": null,
                "models": [],
                "runtimes": ["codex"],
            },
            {
                "id": "8",
                "device_key": "device-cloud",
                "name": "executor",
                "owner_type": "user",
                "owner_id": "2065",
                "status": "offline",
                "project_authorized": false,
                "catalog_error": null,
                "models": [],
                "runtimes": [],
            },
        ])
    );
    let statements = database.queries();
    let grants: Vec<_> = statements
        .iter()
        .filter(|s| s.contains("resource_members.entity_type = 'workspace'"))
        .collect();
    assert_eq!(grants.len(), 2);
    assert!(grants[0].contains("entity_id = '10'"));
    assert!(grants[1].contains("entity_id = '7'"));
    // The row lock read is the last device statement before the
    // transaction's commit (`with_transaction` sends `COMMIT`, which the
    // fixture answers without recording).
    assert_eq!(
        statements.last().map(String::as_str),
        Some("SELECT kinds.json \nFROM kinds \nWHERE kinds.id = 7 FOR UPDATE"),
        "{statements:?}"
    );
}

#[test]
fn the_route_is_registered_for_the_gateway_table() {
    let registered = crate::registered_routes()
        .into_iter()
        .any(|(path, methods)| {
            path == "/api/v1/resources/execution-environments" && methods & (1 << 1) != 0
        });
    assert!(registered);
}

#[tokio::test]
async fn project_ids_extend_visibility_and_mark_the_rows() {
    struct OneProject;
    #[async_trait::async_trait]
    impl ProjectEnvironments for OneProject {
        async fn readable_project_environment_ids(
            &self,
            _transaction: &mut brz_mysql::MysqlTransactionService,
            _user_id: i32,
            _project_id: &str,
        ) -> Result<Option<HashSet<i64>>, brz_mysql::MysqlError> {
            Ok(Some(HashSet::from([8])))
        }
    }
    let offline = json!({"spec": {"deviceType": "cloud", "displayName": "executor"}});
    let database = MysqlRows::start_results({
        let offline = offline.clone();
        move |sql: &str| {
            let row = |columns: Vec<(&'static str, MysqlValue)>| columns;
            if sql.contains("kinds.user_id = 2065 AND kinds.namespace = 'default'")
                || sql.starts_with("SELECT anon_1.id FROM (SELECT kinds.id AS id")
            {
                (row(vec![("kinds_id", MysqlValue::I64(7))]), Vec::new())
            } else if sql.contains("kinds.id IN") {
                (
                    row(vec![
                        ("kinds_id", MysqlValue::I64(8)),
                        ("kinds_user_id", MysqlValue::I32(2065)),
                        ("kinds_name", MysqlValue::Text("device-cloud".into())),
                        ("kinds_json", MysqlValue::Text(offline.to_string())),
                    ]),
                    vec![row(vec![
                        ("kinds_id", MysqlValue::I64(8)),
                        ("kinds_user_id", MysqlValue::I32(2065)),
                        ("kinds_name", MysqlValue::Text("device-cloud".into())),
                        ("kinds_json", MysqlValue::Text(offline.to_string())),
                    ])],
                )
            } else {
                (Vec::new(), Vec::new())
            }
        }
    })
    .await;
    let presence = Presence(HashMap::new());
    let mut captured = None;
    database
        .mysql
        .with_transaction(async |transaction| {
            captured = Some(
                runner_catalog_rows(transaction, &presence, &OneProject, 2065, Some("42"), None)
                    .await,
            );
            Ok::<(), brz_mysql::MysqlError>(())
        })
        .await
        .unwrap();
    let entries = captured.unwrap().unwrap();
    assert_eq!(entries.len(), 1);
    assert!(entries[0].project_authorized);
    assert_eq!(entries[0].id, "8");
}

#[tokio::test]
async fn unreadable_project_returns_not_found_before_any_device_read() {
    let database = MysqlRows::start_results(|_: &str| (Vec::new(), Vec::new())).await;
    let presence = Presence(HashMap::new());
    let mut captured = None;
    database
        .mysql
        .with_transaction(async |transaction| {
            captured = Some(
                runner_catalog_rows(transaction, &presence, &NoProjects, 2065, Some("42"), None)
                    .await,
            );
            Ok::<(), brz_mysql::MysqlError>(())
        })
        .await
        .unwrap();
    let error = captured.unwrap().expect_err("unreadable project");
    assert_eq!(error.status(), StatusCode::NOT_FOUND);
    assert!(database.queries().is_empty(), "{:?}", database.queries());
}

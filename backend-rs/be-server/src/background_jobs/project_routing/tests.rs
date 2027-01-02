// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const DEVICE_CANDIDATES_SQL: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, kinds.name AS kinds_name, kinds.json AS kinds_json \nFROM kinds \nWHERE (kinds.id IN (273190, 2561863) OR kinds.id = 930784 AND kinds.user_id = 2) AND kinds.kind = 'Device' AND kinds.namespace = 'default' AND kinds.is_active IS true AND kinds.id = 930784";

#[tokio::test]
async fn personal_snapshot_candidates_recheck_current_owner_without_sharing() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Col};
    let runner = DeviceKindRow {
        id: 42,
        name: "runner".into(),
        json: json!({"spec":{"runnerCatalog":{"models":[{"runtime":"codex","provider":"p","model_id":"m"}]}}}),
    };
    let database = MysqlRows::start_results(move |sql| {
        if sql.contains("AS workspace_id") {
            let row = vec![("workspace_id", Col::I64(9))];
            return (row.clone(), vec![row]);
        }
        if sql.contains("FROM resource_members") {
            return (
                vec![
                    ("resource_id", Col::I64(0)),
                    ("status", Col::Text(String::new())),
                    ("role", Col::Text(String::new())),
                ],
                vec![],
            );
        }
        panic!("unexpected query: {sql}")
    })
    .await;
    let mut snapshot = json!({"execution_policy":{"mode":"fixed","environment_id":"42"},"model":{"runtime":"codex","provider":"p","model_id":"m"}});
    for (actor, automatic, owner, expected) in [
        (7, false, 7, true),
        (8, false, 7, false),
        (7, true, 7, false),
        (7, false, 8, false),
    ] {
        assert_eq!(
            runner_matches_snapshot_on(
                &mut &database.mysql,
                "project",
                "",
                &snapshot,
                actor,
                automatic,
                (owner, &runner)
            )
            .await
            .unwrap(),
            expected
        );
    }
    snapshot["execution_policy"] = json!({"mode":"project_pool"});
    assert!(
        !runner_matches_snapshot_on(
            &mut &database.mysql,
            "project",
            "",
            &snapshot,
            7,
            false,
            (7, &runner)
        )
        .await
        .unwrap()
    );
    snapshot["execution_policy"] = json!({"mode":"fixed","environment_id":"42"});
    snapshot["model"]["provider"] = json!("other-provider");
    assert!(
        !runner_matches_snapshot_on(
            &mut &database.mysql,
            "project",
            "",
            &snapshot,
            7,
            false,
            (7, &runner)
        )
        .await
        .unwrap()
    );
}

#[test]
fn runner_identity_accepts_absent_optional_fields_from_socket_clients() {
    let selected = json!({"runtime":"codex","provider":"openai","model_id":"model"});
    let mut stored = selected.clone();
    stored["source"] = Value::Null;
    stored["cloud_model"] = Value::Null;
    assert_eq!(identity(&selected), identity(&stored));
    stored["model_id"] = json!("different-model");
    assert_ne!(identity(&selected), identity(&stored));
}

#[test]
fn native_selection_uses_the_local_id_without_persisting_credentials() {
    let catalog = json!({"spec": {"runnerCatalog": {"models": [{
        "runtime": "codex", "provider": "openai", "model_id": "catalog-1",
        "local_model_id": "local-1", "account_label": "work", "api_key": "ignored",
    }]}}});
    let model = json!({"runtime": "codex", "provider": "openai", "model_id": "catalog-1"});
    assert_eq!(
        native_model_selection(&catalog, &model),
        Some(json!({
            "model": "local-1", "model_type": "runtime",
            "model_options": {"runnerModelProvider": "openai"}, "account_label": "work",
        }))
    );
    let wrong_runtime =
        json!({"runtime": "claude_code", "provider": "openai", "model_id": "catalog-1"});
    assert!(native_model_selection(&catalog, &wrong_runtime).is_none());
}

#[test]
fn native_models_match_full_identity_while_cloud_uses_runtime_support() {
    let device = json!({"spec":{"runnerCatalog":{"models":[{"runtime":"codex","provider":"a","model_id":"m"}],"runtimes":["claude_code"]}}});
    assert!(supports(
        &device,
        &json!({"runtime":"codex","provider":"a","model_id":"m","source":"native"})
    ));
    assert!(!supports(
        &device,
        &json!({"runtime":"codex","provider":"b","model_id":"m","source":"native"})
    ));
    assert!(supports(
        &device,
        &json!({"runtime":"claude_code","source":"cloud"})
    ));
}

#[test]
fn acp_selection_preserves_the_instance_for_overlapping_native_model_ids() {
    let catalog = json!({"spec": {"runnerCatalog": {"models": [
        {"runtime": "acp", "provider": "antigravity", "model_id": "test", "local_model_id": "a"},
        {"runtime": "acp", "provider": "acp-opencode", "model_id": "test", "local_model_id": "b"},
    ]}}});
    let model = json!({"runtime": "acp", "provider": "acp-opencode", "model_id": "test"});
    let selected = native_model_selection(&catalog, &model).unwrap();
    assert_eq!(selected["model"], "b");
    assert_eq!(
        selected["model_options"]["providerInstanceId"],
        "acp-opencode"
    );
}

#[test]
fn device_candidates_select_only_routing_fields_with_authority_checks() {
    let allowed = BTreeSet::from([273190, 2561863]);
    let fixed = json!({"mode":"fixed","environment_id":"930784"});
    assert_eq!(
        device_candidates_sql(&allowed, &fixed, 2, true),
        DEVICE_CANDIDATES_SQL
    );
    assert!(
        device_candidates_sql(&allowed, &fixed, 2, false)
            .contains("WHERE kinds.id IN (273190, 2561863) AND kinds.kind = 'Device'")
    );
    assert!(
        device_candidates_sql(&BTreeSet::new(), &fixed, 2, false)
            .contains("WHERE kinds.id IN (NULL) AND (1 != 1) AND kinds.kind = 'Device'")
    );
    assert!(
        device_candidates_sql(&allowed, &json!({"mode":"project_pool"}), 2, false)
            .ends_with("AND kinds.is_active IS true")
    );
}

#[tokio::test]
async fn resolve_sends_the_device_candidate_statement_to_mysql() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Col};
    let database = MysqlRows::start_results(|sql| {
        if sql.contains("anon_1_priority") {
            let row = vec![("anon_1_priority", Col::I64(2))];
            return (row.clone(), vec![row]);
        }
        if sql.contains("AS workspace_id") {
            let row = vec![("workspace_id", Col::I64(9))];
            return (row.clone(), vec![row]);
        }
        if sql.contains("FROM resource_members") {
            let grant = |id: i64| {
                vec![
                    ("resource_id", Col::I64(id)),
                    ("status", Col::Text("approved".into())),
                    ("role", Col::Text("Developer".into())),
                ]
            };
            return (grant(0), vec![grant(273190), grant(2561863)]);
        }
        if sql.contains("loop_item_executions") {
            return (
                vec![
                    ("owner_id", Col::I64(0)),
                    ("alias", Col::Text(String::new())),
                ],
                vec![],
            );
        }
        assert!(
            sql.contains("kinds.id AS kinds_id"),
            "unexpected query: {sql}"
        );
        let pool = device_candidates_sql(&BTreeSet::from([273190,2561863]), &json!({"mode":"project_pool"}), 2, true);
        assert!(sql == DEVICE_CANDIDATES_SQL || sql == pool, "{sql}");
        let row = vec![
            ("kinds_id", Col::I64(if sql == pool {273190} else {930784})),
            ("kinds_name", Col::Text("runner".into())),
            ("kinds_user_id", Col::I64(2)),
            (
                "kinds_json",
                Col::Text(
                    r#"{"spec":{"runnerCatalog":{"models":[{"runtime":"codex","provider":"p","model_id":"m","is_default":true}]}}}"#
                        .into(),
                ),
            ),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let state = crate::app_test_support::app(database.mysql.clone());
    let mut issue = Node {
        id: "issue-1".into(),
        resource_type: "issue".into(),
        cloud_project_id: "project".into(),
        parent_id: String::new(),
        loop_item_id: String::new(),
        name: String::new(),
        project_key: String::new(),
        next_item_number: 1,
        local_project_id: 0,
        assignee_user_id: 0,
        assignee_team_id: 0,
        priority: String::new(),
        title: String::new(),
        description: String::new(),
        status: "open".into(),
        source: String::new(),
        created_by_user_id: 2,
        user_id: 2,
        task_user_id: 0,
        task_id: String::new(),
        task_title: String::new(),
        device_id: String::new(),
        backend_task_id: 0,
        assignee_agent_id: String::new(),
        metadata: brz_mysql::Json(json!({})),
        due_at: None,
        version: 1,
    };
    let model = json!({"runtime":"codex","provider":"p","model_id":"m","source":"native"});
    let policy = json!({"mode":"fixed","environment_id":"930784"});
    let config = json!({
        "runtime":"codex",
        "execution_policy": policy.clone(),
        "model_policy":{"mode":"fixed","model":model.clone()},
    });
    let selection = json!({"execution_policy":policy,"model":model});
    let _ = resolve(
        state.resource_lookup(),
        &config,
        "",
        "1",
        &issue,
        2,
        &selection,
        false,
        None,
        false,
    )
    .await
    .expect("the recorded routing inputs resolve");
    let deferred = json!({"runtime":"codex","execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}});
    let error = resolve(
        state.resource_lookup(),
        &deferred,
        "",
        "1",
        &issue,
        2,
        &json!({}),
        false,
        None,
        false,
    )
    .await
    .err()
    .expect("a device account requires a fixed environment");
    assert_eq!(
        error
            .downcast_ref::<DeferredChoice>()
            .unwrap()
            .devices
            .iter()
            .map(|d| d.id)
            .collect::<Vec<_>>(),
        vec![273190]
    );
    let fixed = json!({"runtime":"claude_code","execution_policy":policy,
        "model_policy":{"mode":"user_select"}});
    let missing = resolve(
        state.resource_lookup(),
        &fixed,
        "",
        "1",
        &issue,
        2,
        &json!({}),
        false,
        None,
        false,
    )
    .await
    .err()
    .expect("fixed device without a matching default must prompt for a model");
    let choice = missing.downcast_ref::<DeferredChoice>().unwrap();
    assert_eq!(
        choice.devices.iter().map(|d| d.id).collect::<Vec<_>>(),
        vec![930784]
    );
    assert_eq!(choice.execution_policy, policy);
    assert_eq!(choice.model_policy["mode"], "user_select");
    issue.metadata.0["runner_binding_conflict"] = json!(true);
    let (route, ids) = resolve(
        state.resource_lookup(),
        &deferred,
        "",
        "1",
        &issue,
        2,
        &json!({"model":{"runtime":"codex","provider":"p","model_id":"m"}}),
        false,
        None,
        false,
    )
    .await
    .unwrap();
    assert_eq!(ids.collect::<BTreeSet<_>>(), BTreeSet::from([273190]));
    assert_eq!(route["execution_policy"], json!({"mode":"project_pool"}));
    assert_eq!(route["model"]["model_id"], "m");
    for session in [None, Some("930784")] {
        let choices = if session.is_none() {
            selection.clone()
        } else {
            json!({"model":model})
        };
        let (route, ids) = resolve(
            state.resource_lookup(),
            &deferred,
            "",
            "1",
            &issue,
            2,
            &choices,
            false,
            session,
            false,
        )
        .await
        .unwrap();
        assert_eq!(ids.collect::<BTreeSet<_>>(), BTreeSet::from([930784]));
        assert_eq!(route["execution_policy"], policy);
    }
    assert!(
        database
            .queries()
            .iter()
            .any(|query| query.as_str() == DEVICE_CANDIDATES_SQL),
        "device statement not sent: {:#?}",
        database.queries()
    );

    assert!(
        database
            .queries()
            .iter()
            .all(|q| !q.contains("loop_item_executions"))
    );
    issue.metadata.0["runner_binding"] = json!({"environment_id":"273190"});
    let error = resolve(
        state.resource_lookup(),
        &config,
        "",
        "1",
        &issue,
        2,
        &json!({}),
        false,
        None,
        false,
    )
    .await
    .err()
    .unwrap();
    let choice = error.downcast_ref::<DeferredChoice>().unwrap();
    assert_eq!(choice.detail().0, "ISSUE_RUNNER_CONFLICT");
    assert_eq!(choice.recovery_from.as_deref(), Some("273190"));
    assert_eq!(
        choice.devices.iter().map(|d| d.id).collect::<Vec<_>>(),
        vec![930784]
    );
    let confirmed = json!({"recovery_from_environment_id":"273190"});
    let (route, _) = resolve(
        state.resource_lookup(),
        &config,
        "",
        "1",
        &issue,
        2,
        &confirmed,
        false,
        None,
        false,
    )
    .await
    .unwrap();
    assert_eq!(route["recovery_from_environment_id"], "273190");
    assert_eq!(route["execution_policy"]["environment_id"], "930784");
}

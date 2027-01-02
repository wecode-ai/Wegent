// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the queue eligibility and Team readiness chain.

use super::*;
use serde_json::json;

#[test]
fn cloud_model_support_checks_reported_runtimes_before_catalog_models() {
    let device = device_row(json!({"spec": {"runnerCatalog": {"models": [{"runtime": "codex"}]}}}));
    assert!(supports_model(
        &device,
        &json!({"source": "cloud", "runtime": "codex"})
    ));
    assert!(!supports_model(
        &device,
        &json!({"source": "cloud", "runtime": "claude_code"})
    ));
}

#[tokio::test]
async fn only_agent_claims_bind_their_own_issue_without_history_queries() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let issue = |metadata| IssueMeta {
        cloud_project_id: "1".into(),
        metadata,
    };
    let issues = HashMap::from([
        (
            "personal".into(),
            issue(json!({"runner_binding_conflict": true})),
        ),
        ("fresh".into(), issue(json!({}))),
        (
            "claimed".into(),
            issue(json!({"runner_binding":{"environment_id":"42"}})),
        ),
    ]);
    for id in ["fresh", "personal"] {
        assert_eq!(
            issue_binding(&mysql, id, Some(&issues)).await.unwrap(),
            IssueBinding::Unbound
        );
    }
    assert_eq!(
        issue_binding(&mysql, "claimed", Some(&issues))
            .await
            .unwrap(),
        IssueBinding::Device("42".into())
    );
    assert!(mysql.queries().is_empty());
}

// Source seq 4852260: the recovery availability probe.
#[tokio::test]
async fn recovery_probe_matches_the_recorded_statement() {
    use crate::sql_test_support::KindQueryCapture;
    let mysql = KindQueryCapture::default();
    let available = recovery_available(&mysql, "WEWORK116DFF-37", 473)
        .await
        .expect("captured");
    assert!(available);
    let sql = mysql.queries()[0].sql.clone();
    assert!(sql.contains("loop_item_executions.loop_item_id = 'WEWORK116DFF-37'"));
    assert!(sql.contains("loop_item_executions.status IN ('queued', 'pending_approval'"));
    assert!(sql.contains("loop_item_executions.id != 473"));
}

// Source seq 4852025 / 4852114: the batched personal and public Shell
// lookups share one lowercase-keyed subquery form.
#[test]
fn personal_shell_lookup_matches_the_recorded_statement() {
    let personal = personal_shell_sql("Codex", 2, "default");
    assert!(personal.starts_with("SELECT anon_1.name AS anon_1_name, kinds.id AS kinds_id"));
    assert!(personal.contains(
        "FROM (SELECT 'Codex' AS name) AS anon_1 INNER JOIN kinds ON kinds.name = anon_1.name"
    ));
    assert!(personal.contains("kinds.kind = 'Shell' AND kinds.user_id = 2"));
    assert!(personal.ends_with("ORDER BY kinds.id"));
    let public = personal_shell_sql("Codex", 0, "default");
    assert!(public.contains("kinds.user_id = 0"));
}

// Source seq 4852079: the referenced Shell lookup joins approved user
// grants before the personal/public resolution continues.
#[test]
fn referenced_shell_lookup_matches_the_recorded_statement() {
    let sql = referenced_shell_sql("2");
    assert!(sql.contains(
        "FROM resource_members INNER JOIN kinds ON kinds.id = resource_members.resource_id"
    ));
    assert!(sql.contains("resource_members.resource_type = 'Shell'"));
    assert!(sql.contains("resource_members.entity_type = 'user'"));
    assert!(sql.contains("resource_members.entity_id IN ('2')"));
    assert!(sql.contains("kinds.user_id != 0"));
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

#[tokio::test]
async fn invalid_explicit_binding_does_not_fall_back_to_any_device() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let issues = HashMap::from([(
        "example".to_owned(),
        IssueMeta {
            cloud_project_id: "1".into(),
            metadata: json!({"runner_binding":{"environment_id":0}}),
        },
    )]);
    assert_eq!(
        issue_binding(&mysql, "example", Some(&issues))
            .await
            .unwrap(),
        IssueBinding::Unavailable
    );
    assert!(mysql.queries().is_empty());
}

#[tokio::test]
async fn unshare_reuses_device_reads_but_never_another_executions_consent() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    let db = MysqlRows::start_results(|sql| {
        if sql.contains("FROM kinds") {
            let device = vec![
                ("kinds_id", Cell::I64(88)),
                ("kinds_name", Cell::Text("desktop".into())),
                ("kinds_json", Cell::Text("{}".into())),
            ];
            (device.clone(), vec![device])
        } else {
            (
                vec![
                    ("resource_members_role", Cell::Text("Developer".into())),
                    ("resource_members_status", Cell::Text("approved".into())),
                ],
                vec![],
            )
        }
    })
    .await;
    let access = ExecutionGrant {
        role: "Developer".into(),
        workspace: Some(7).into(),
        default_issue_security: "open",
        membership_mode: "inherit".into(),
        revoked_devices: BTreeSet::new(),
    };
    let mut task = QueueExecution {
        id: 1,
        loop_item_id: "i".into(),
        cloud_project_id: "9".into(),
        agent_id: None,
        team_id: None,
        assigner_user_id: 12,
        status: "running".into(),
        execution_environment: "local".into(),
        executor_owner_user_id: 12,
        execution_device_id: Some("desktop".into()),
        runtime_device_id: None,
        automation_run_id: None,
        selection: json!({"runner_routing":{"execution_policy":{"mode":"fixed","environment_id":"88"}}}),
        origin: Value::Null,
        runtime_request: Value::Null,
    };
    let mut cache = super::super::revocation::DeviceChecks::default();
    for i in 0..128 {
        let agent = ChatAgentRow {
            id: format!("agent-{i}"),
            cloud_project_id: task.cloud_project_id.clone(),
            status: "active".into(),
            created_by_user_id: Some(12),
            deleted_at: None,
            metadata: Some(Json(
                json!({"device_id":"desktop","authorization_version":if i%8==7 {0}else{2}}),
            )),
            name: None,
            title: None,
        };
        task.agent_id = Some(agent.id.clone());
        task.id = i + 1;
        task.assigner_user_id = if i % 2 == 0 { 12 } else { 13 };
        task.automation_run_id = (i % 4 == 2).then(|| "automated".to_owned());
        let authorized = execution_device_authorized(
            &db.mysql,
            &task,
            "desktop",
            &access,
            Some(&agent),
            Some(&mut cache),
        )
        .await
        .unwrap();
        assert_eq!(authorized, i % 4 == 0 || i % 8 == 7);
        if i == 1 || i == 127 {
            assert_eq!(db.queries().len(), 2);
        }
    }
}

#[test]
fn member_runner_is_scoped_to_the_admitted_assignment_and_parent() {
    use crate::project_runner_recovery::Assignment;
    let mut origin = json!({
        "dispatch_protocol_version":2,"dispatch_kind":"collaboration_group","dispatch_role":"member",
        "dispatch_task_id":"P-1","dispatch_id":"d","coordination_round_id":"r","assignment_id":"a"
    });
    let choice = json!({
        "runner_routing":{"source":"fixed","execution_policy":{"mode":"fixed","environment_id":"12"}},
        "assignment_runner":{"project":"p","issue":"P-1","agent":"qa","actor":7,"dispatch":"d",
          "round":"r","assignment":"a","issue_environment_id":"11","environment_id":"12"}
    });
    let binding = |context: &Value, selection: &Value, parent| {
        Assignment {
            project: "p",
            issue: "P-1",
            agent: "qa",
            actor: 7,
            origin: context,
        }
        .binding(selection, parent)
        .map(|id| id.map(str::to_owned))
    };
    assert_eq!(
        binding(&origin, &choice, Some("11")).unwrap().as_deref(),
        Some("12")
    );
    assert_eq!(
        binding(&origin, &json!({}), Some("11")).unwrap().as_deref(),
        Some("11")
    );
    assert!(binding(&origin, &choice, Some("13")).is_err());
    for (field, value) in [
        ("actor", json!(8)),
        ("agent", json!("dev")),
        ("project", json!("q")),
        ("issue", json!("P-2")),
        ("environment_id", json!("14")),
        ("assignment", json!("b")),
    ] {
        let mut changed = choice.clone();
        changed["assignment_runner"][field] = value;
        assert!(binding(&origin, &changed, Some("11")).is_err(), "{field}");
    }
    for key in [
        "dispatch_id",
        "coordination_round_id",
        "dispatch_role",
        "dispatch_task_id",
    ] {
        let saved = origin[key].take();
        assert!(binding(&origin, &choice, Some("11")).is_err(), "{key}");
        origin[key] = saved;
    }
}

#[tokio::test]
async fn sweep_reuses_only_matching_grants_and_rechecks_agents_and_new_sweeps() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use std::sync::atomic::{AtomicBool, Ordering};

    let first = AtomicBool::new(true);
    let db = MysqlRows::start_results(move |sql| {
        if sql.contains("workspace_owner") {
            let grant = vec![
                ("workspace_id", Cell::I64(7)),
                ("workspace_owner", Cell::I32(12)),
                (
                    "workspace_kind",
                    Cell::Text("CollaborationWorkspace".into()),
                ),
                ("priority", Cell::I64(2)),
                (
                    "metadata",
                    Cell::Text(r#"{"default_issue_security":"related"}"#.into()),
                ),
            ];
            let rows = first.swap(false, Ordering::Relaxed).then(|| grant.clone());
            return (grant, rows.into_iter().collect());
        }
        let status = if sql.contains("'disabled'") {
            "rejected"
        } else {
            "approved"
        };
        let row = vec![
            ("resource_members_role", Cell::Text("Developer".into())),
            ("resource_members_status", Cell::Text(status.into())),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let mut roles = super::super::revocation::SweepRoles::default();
    for _ in 0..50 {
        assert!(roles.lookup(&db.mysql, 9, 12).await.unwrap().is_some());
    }
    let access = roles.lookup(&db.mysql, 9, 12).await.unwrap().unwrap();
    assert_eq!(access.role, "Developer");
    assert_eq!(access.default_issue_security, "related");
    for (id, allowed) in [("active", true), ("disabled", false)] {
        let agent = ChatAgentRow {
            id: id.into(),
            cloud_project_id: "9".into(),
            status: "active".into(),
            created_by_user_id: Some(12),
            deleted_at: None,
            metadata: None,
            name: None,
            title: None,
        };
        assert_eq!(
            require_project_agent(&db.mysql, "9", access.workspace, &agent, 12)
                .await
                .unwrap()
                .is_some(),
            allowed
        );
    }
    assert_eq!(db.queries().len(), 3);
    for (project, user) in [(9, 13), (10, 12), (9, 13)] {
        assert!(
            roles
                .lookup(&db.mysql, project, user)
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(db.queries().len(), 5);
    assert!(
        super::super::revocation::SweepRoles::default()
            .lookup(&db.mysql, 9, 12)
            .await
            .unwrap()
            .is_none()
    );
}

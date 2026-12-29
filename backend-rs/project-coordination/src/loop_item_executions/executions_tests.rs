// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the project execution queue read.

use chrono::NaiveDateTime;
use serde_json::json;

use super::*;
use crate::sql_test_support::KindQueryCapture;

fn normalize(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn query_defaults_to_active_statuses_and_the_recorded_order() {
    let filters = parse_filters(&ExecutionListQuery::default()).unwrap();
    let sql = normalize(&queue_statement(4712514671486395195, &filters));
    assert_eq!(
        sql,
        normalize(&format!(
            "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
             WHERE loop_item_executions.cloud_project_id = '4712514671486395195' \
             AND loop_item_executions.status IN ('waiting_runtime', 'pending_approval', \
             'queued', 'claimed', 'running', 'cancel_requested') \
             ORDER BY loop_item_executions.priority_weight DESC, \
             loop_item_executions.queued_at ASC, loop_item_executions.id ASC \n LIMIT 200"
        ))
    );
}

#[test]
fn include_terminal_omits_the_active_status_filter() {
    let filters = parse_filters(&ExecutionListQuery {
        include_terminal: Some("true".to_string()),
        ..Default::default()
    })
    .unwrap();
    let sql = normalize(&queue_statement(4712514671486395195, &filters));
    assert_eq!(
        sql,
        normalize(&format!(
            "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
             WHERE loop_item_executions.cloud_project_id = '4712514671486395195' \
             ORDER BY loop_item_executions.priority_weight DESC, \
             loop_item_executions.queued_at ASC, loop_item_executions.id ASC \n LIMIT 200"
        ))
    );
}

#[test]
fn filters_render_agent_assigner_and_status() {
    let filters = parse_filters(&ExecutionListQuery {
        loop_item_id: Some("PROJECT-1".into()),
        agent_id: Some("agent-1".to_string()),
        assigner_user_id: Some("6177".to_string()),
        status: Some("queued".to_string()),
        include_terminal: Some("false".to_string()),
    })
    .unwrap();
    let sql = normalize(&queue_statement(1, &filters));
    assert!(sql.contains(
        "AND loop_item_executions.loop_item_id = 'PROJECT-1' AND loop_item_executions.agent_id"
    ));
    assert!(sql.contains("AND loop_item_executions.agent_id = 'agent-1'"));
    assert!(sql.contains("AND loop_item_executions.assigner_user_id = 6177"));
    assert!(sql.contains("AND loop_item_executions.status = 'queued'"));
    assert!(!sql.contains("status IN"));
}

#[test]
fn empty_agent_and_status_values_do_not_filter() {
    let filters = parse_filters(&ExecutionListQuery {
        agent_id: Some(String::new()),
        status: Some(String::new()),
        ..Default::default()
    })
    .unwrap();
    assert!(filters.agent_id.is_none());
    assert!(filters.status.is_none());
    let sql = queue_statement(1, &filters);
    assert!(!sql.contains("agent_id ="));
    assert!(!sql.contains("status ="));
    assert!(sql.contains("status IN"));
}

#[test]
fn query_validation_matches_pydantic_errors() {
    let bad_int = parse_filters(&ExecutionListQuery {
        assigner_user_id: Some("abc".to_string()),
        ..Default::default()
    })
    .unwrap_err();
    assert_eq!(
        bad_int.status(),
        brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(bad_int.body_json()["errors"][0]["type"], "int_parsing");

    let bad_bool = parse_filters(&ExecutionListQuery {
        include_terminal: Some(String::new()),
        ..Default::default()
    })
    .unwrap_err();
    assert_eq!(bad_bool.body_json()["errors"][0]["type"], "bool_parsing");
}

fn row(payload: &str) -> ExecutionRow {
    ExecutionRow {
        id: 1,
        loop_item_id: Some("PRJD26304-1".to_string()),
        cloud_project_id: Some("4712514671486395195".to_string()),
        executor_owner_user_id: Some(6177),
        agent_id: Some("agent-1".to_string()),
        team_id: Some(0),
        backend_task_id: Some(0),
        automation_run_id: Some(String::new()),
        execution_environment: Some("local".to_string()),
        execution_device_id: Some(String::new()),
        runtime_instance_id: Some(String::new()),
        assigner_user_id: Some(6177),
        status: Some("queued".to_string()),
        priority_weight: Some(10),
        queued_at: Some(NaiveDateTime::default()),
        started_at: Some(NaiveDateTime::default()),
        completed_at: Some(NaiveDateTime::default()),
        lease_expires_at: Some(NaiveDateTime::default()),
        heartbeat_at: Some(NaiveDateTime::default()),
        claimed_at: Some(NaiveDateTime::default()),
        start_requested_at: Some(NaiveDateTime::default()),
        observed_at: Some(NaiveDateTime::default()),
        cancel_requested_at: Some(NaiveDateTime::default()),
        attempt_no: Some(1),
        previous_execution_id: Some(0),
        execution_scope: Some(String::new()),
        observed_state: Some("unconfirmed".to_string()),
        sync_state: Some("pending".to_string()),
        last_event_seq: Some(0),
        termination_reason: Some(String::new()),
        retry_attempt: Some(0),
        error_message: Some(String::new()),
        execution_note: Some(String::new()),
        approval_status: Some(String::new()),
        approved_by_user_id: Some(0),
        rejected_reason: Some(String::new()),
        runtime_device_id: Some(String::new()),
        runtime_task_id: Some(String::new()),
        execution_payload: Some(payload.to_string()),
        version: Some(1),
        created_at: Some(NaiveDateTime::default()),
        updated_at: Some(NaiveDateTime::default()),
    }
}

#[test]
fn view_projects_the_source_optional_fields() {
    let limits = HashMap::new();
    let view = ExecutionView::project(&row(""), Some(353932), &limits, 6177);
    assert_eq!(view.workspace_id.as_deref(), Some("353932"));
    assert_eq!(view.agent_id.as_deref(), Some("agent-1"));
    assert_eq!(view.team_id, None);
    assert_eq!(view.backend_task_id, None);
    assert_eq!(view.execution_device_id, None);
    assert_eq!(view.approval_status, None);
    assert_eq!(view.previous_execution_id, None);
    assert_eq!(view.approved_by_user_id, None);
    assert_eq!(view.executor_type, "project_robot");
    assert_eq!(view.display_state, "queued");
    assert_eq!(view.queued_at, None);
    assert_eq!(view.created_at.as_deref(), Some("1970-01-01T00:00:00"));
    assert_eq!(view.agent_max_concurrent_executions, 1);
    assert!(view.can_select_runtime);
    assert!(view.runner_routing.is_none());
}

#[test]
fn project_pool_view_includes_unpinned_environment() {
    let payload =
        r#"{"runtime_selection":{"runner_routing":{"execution_policy":{"mode":"project_pool"}}}}"#;
    let view = ExecutionView::project(&row(payload), None, &HashMap::new(), 6177);
    assert_eq!(
        view.runner_routing.unwrap()["runner_routing"]["execution_policy"],
        json!({"mode":"project_pool","environment_id":null})
    );
}

#[test]
fn view_reads_the_runtime_selection_and_routed_queue_state() {
    let payload = r#"{"runtime_selection":{"executor_kind":"collaboration_group_dispatch","runner_routing":{"execution_policy":{"mode":"auto"}},"runtime_profile_id":"7","runtime_source":"user"}}"#;
    let mut limits = HashMap::new();
    limits.insert("agent-1".to_string(), 4);
    let view = ExecutionView::project(&row(payload), None, &limits, 6177);
    assert_eq!(view.executor_type, "collaboration_group_dispatch");
    assert_eq!(view.runtime_profile_id.as_deref(), Some("7"));
    assert_eq!(view.runtime_source.as_deref(), Some("user"));
    assert_eq!(view.agent_max_concurrent_executions, 4);
    assert!(!view.can_select_runtime);
    assert_eq!(
        view.runner_routing,
        Some(json!({"executor_kind": "collaboration_group_dispatch",
                    "runner_routing": {"execution_policy": {"mode": "auto"}},
                    "runtime_profile_id": "7",
                    "runtime_source": "user"}))
    );
}

#[test]
fn v1_payloads_use_the_whole_intent_as_the_selection() {
    let payload = r#"{"runtime_selection":"legacy","executor_kind":"generic_robot"}"#;
    let view = ExecutionView::project(&row(payload), None, &HashMap::new(), 1);
    assert_eq!(view.executor_type, "generic_robot");
    assert!(view.runner_routing.is_none());
}

#[test]
fn view_serializes_source_camel_case_aliases() {
    // `LoopItemExecutionView` inherits the source `ProjectChatSchema`
    // `alias_generator=_to_camel`, so the wire keys are lower-camel.
    let view = ExecutionView::project(&row(""), Some(353932), &HashMap::new(), 6177);
    let value = serde_json::to_value(&view).unwrap();
    assert_eq!(value["workspaceId"], json!("353932"));
    assert_eq!(value["runnerRouting"], json!(null));
    assert_eq!(value["executorType"], json!("project_robot"));
    assert_eq!(value["agentMaxConcurrentExecutions"], json!(1));
    assert_eq!(value["canSelectRuntime"], json!(true));
    assert!(
        value.get("workspace_id").is_none(),
        "snake_case field leaked"
    );
    assert!(
        value.get("runner_routing").is_none(),
        "snake_case field leaked"
    );
}

#[tokio::test]
async fn agent_limits_match_the_source_query() {
    let mysql = KindQueryCapture::default();
    let rows = vec![row("")];
    let limits = agent_limits(&mysql, &rows).await.expect("captured");
    assert!(limits.is_empty());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(
        queries[0].sql,
        normalize(&format!(
            "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
             WHERE loop_items.id IN ('agent-1') \
             AND loop_items.resource_type IN ('chat_agent')"
        ))
    );
}

#[tokio::test]
async fn agent_limits_render_the_cpython_set_order() {
    // Recording 20261204032859, admission 4850697: the Source's
    // `{execution.agent_id for execution in rows}` is a Python `set[str]`, so
    // the chat-agent read renders that set's slot order.
    let mysql = KindQueryCapture::default();
    let agent_ids = [
        "7186182149807537445",
        "4758071190315184120",
        "1958673411797241651",
    ];
    let rows: Vec<ExecutionRow> = agent_ids
        .iter()
        .map(|agent_id| {
            let mut row = row("");
            row.agent_id = Some((*agent_id).to_string());
            row
        })
        .collect();
    let _ = agent_limits(&mysql, &rows).await.expect("captured");
    let sql = normalize(&mysql.queries()[0].sql);
    assert!(sql.contains(
        "loop_items.id IN ('7186182149807537445', '4758071190315184120', \
         '1958673411797241651')"
    ));
}

#[tokio::test]
async fn local_annotation_matches_the_source_query() {
    let mysql = KindQueryCapture::default();
    let rows = task_annotation_rows(&mysql, &["PRJD26304-1".to_string()], None)
        .await
        .expect("captured");
    assert!(rows.is_empty());
    let queries = mysql.queries();
    assert_eq!(
        queries[0].sql,
        normalize(&format!(
            "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
             WHERE loop_items.id IN ('PRJD26304-1') \
             AND loop_items.resource_type IN ('task')"
        ))
    );

    let mysql = KindQueryCapture::default();
    let visibility = visible_item_filter_sql(6177, "open");
    let _ = task_annotation_rows(&mysql, &["PRJD26304-1".to_string()], Some(&visibility))
        .await
        .expect("captured");
    let sql = mysql.queries()[0].sql.clone();
    assert!(sql.contains("coalesce(CASE JSON_EXTRACT(loop_items.metadata"));
    assert!(sql.ends_with("AND loop_items.resource_type IN ('task')"));
}

#[test]
fn execution_get_matches_the_recorded_full_entity_read() {
    // Recorded seq 4850941, connection ...bc6475 qs7298: the 46-column
    // `loop_item_executions` projection with its `id` literal.
    assert_eq!(
        normalize(&execution_get_statement(478)),
        normalize(&format!(
            "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
             WHERE loop_item_executions.id = 478"
        ))
    );
}

#[tokio::test]
async fn annotate_queue_reloads_every_queue_row_in_order() {
    let mysql = KindQueryCapture::default();
    let mut items: Vec<ExecutionView> = [478_i64, 473, 474, 504]
        .into_iter()
        .map(|id| {
            let mut item = ExecutionView::project(&row(""), None, &HashMap::new(), 6177);
            item.id = id;
            item
        })
        .collect();
    annotate_queue(
        &mysql,
        &NoPresence,
        None,
        &NoCloudModels,
        &mut items,
        &HashMap::new(),
        &viewer(),
    )
    .await
    .expect("captured");
    let queries: Vec<String> = mysql.queries().into_iter().map(|q| q.sql).collect();
    assert_eq!(
        queries,
        [478_i64, 473, 474, 504]
            .into_iter()
            .map(|id| normalize(&execution_get_statement(id)))
            .collect::<Vec<_>>()
    );
}

/// A presence probe with no online device; non-queued rows never reach it.
struct NoPresence;

/// Cloud-model authorization that admits every reference; the reload tests
/// stop before the routed model checks.
struct NoCloudModels;

fn viewer() -> wegent_identity::auth::UserRow {
    wegent_identity::auth::UserRow {
        id: 6177,
        user_name: "viewer".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from(json!({}))),
        is_active: 1,
        role: "user".into(),
        auth_source: "password".into(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    }
}

#[async_trait::async_trait]
impl crate::RunnerCloudModels for NoCloudModels {
    async fn selection_options(
        &self,
        _: &crate::loop_item_executions::TransactionView<'_>,
        _: &wegent_identity::auth::UserRow,
        _: &[i64],
        _: &std::collections::HashSet<i64>,
    ) -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>), crate::http_compat::FastApiError>
    {
        unreachable!("queue processing does not request interactive choices")
    }

    async fn require_cloud_model_on(
        &self,
        _tx: &mut brz_mysql::MysqlTransactionService,
        _viewer: &wegent_identity::auth::UserRow,
        _model: &serde_json::Value,
        _allow_hidden: bool,
    ) -> Result<(), crate::CloudModelDenial> {
        Ok(())
    }

    async fn require_cloud_model(
        &self,
        _user_id: i32,
        _model: &serde_json::Value,
        _viewer: Option<&wegent_identity::auth::UserRow>,
        _project_model_id: Option<i64>,
    ) -> Result<(), crate::CloudModelDenial> {
        Ok(())
    }
}

#[async_trait::async_trait]
impl crate::DevicePresence for NoPresence {
    async fn online_statuses(&self, _devices: &[(i32, String)]) -> Vec<Option<String>> {
        Vec::new()
    }
}

#[tokio::test]
async fn annotate_projects_only_the_routed_intent_of_a_non_queued_row() {
    let mysql = KindQueryCapture::default();
    let mut completed = row(
        r#"{"runtime_selection":{"executor_kind":"project_robot","runner_routing":{"execution_policy":{"mode":"auto"}}}}"#,
    );
    completed.status = Some("completed".to_string());
    let annotation = super::super::runner_annotation::annotate(
        &mysql,
        None,
        &NoCloudModels,
        &QueueExecution::from_row(&completed),
        &HashMap::new(),
        &viewer(),
    )
    .await
    .expect("projected");
    assert_eq!(
        annotation.runner_routing,
        Some(json!({"executor_kind": "project_robot",
                    "runner_routing": {"execution_policy": {"mode": "auto"}}}))
    );

    // A non-routed non-queued row leaves the view untouched.
    let mut plain = row("");
    plain.status = Some("completed".to_string());
    let annotation = super::super::runner_annotation::annotate(
        &mysql,
        None,
        &NoCloudModels,
        &QueueExecution::from_row(&plain),
        &HashMap::new(),
        &viewer(),
    )
    .await
    .expect("projected");
    assert!(annotation.runner_routing.is_none());
}

#[tokio::test]
async fn private_agent_scan_repeats_the_chat_agent_read() {
    let limits_mysql = KindQueryCapture::default();
    let rows = vec![row("")];
    let _ = agent_limits(&limits_mysql, &rows).await.expect("captured");
    let items = vec![ExecutionView::project(
        &row(""),
        None,
        &HashMap::new(),
        6177,
    )];

    let owners_mysql = KindQueryCapture::default();
    let _ = private_agent_owners(&owners_mysql, &items)
        .await
        .expect("captured");

    // `_agent_limits` and the private visibility scan issue the identical
    // statement; the recorded request shows the same chat-agent read twice.
    assert_eq!(limits_mysql.queries()[0].sql, owners_mysql.queries()[0].sql);
    assert!(
        owners_mysql.queries()[0]
            .sql
            .contains("loop_items.resource_type IN ('chat_agent')")
    );
}

#[test]
fn redaction_clears_private_agent_details_for_non_owners() {
    fn private_item() -> ExecutionView {
        let mut item = ExecutionView::project(&row(""), None, &HashMap::new(), 6177);
        item.agent_id = Some("private-agent".to_string());
        item.execution_device_id = Some("device-1".to_string());
        item.runtime_profile_id = Some("7".to_string());
        item.runtime_source = Some("user".to_string());
        item.error_message = "boom".to_string();
        item.execution_note = "note".to_string();
        item.termination_reason = "failed".to_string();
        item
    }
    let mut owners = HashMap::new();
    owners.insert("private-agent".to_string(), 7000_i64);

    // A non-owning viewer loses the run details.
    let mut items = vec![private_item()];
    items[0].executor_owner_user_id = 9001;
    redact_private_agents(&mut items, &owners, 6177);
    assert_eq!(items[0].execution_device_id, None);
    assert_eq!(items[0].runtime_profile_id, None);
    assert_eq!(items[0].runtime_source, None);
    assert!(items[0].error_message.is_empty());
    assert!(items[0].execution_note.is_empty());
    assert!(items[0].termination_reason.is_empty());

    // The execution owner keeps the details.
    let mut items = vec![private_item()];
    items[0].executor_owner_user_id = 6177;
    redact_private_agents(&mut items, &owners, 6177);
    assert_eq!(items[0].execution_device_id.as_deref(), Some("device-1"));

    // A creator keeps them.
    let mut items = vec![private_item()];
    items[0].executor_owner_user_id = 9001;
    redact_private_agents(&mut items, &owners, 7000);
    assert_eq!(items[0].execution_device_id.as_deref(), Some("device-1"));
}

#[test]
fn invalid_item_filters_never_fall_back_to_the_whole_project() {
    for item in [String::new(), "测".repeat(65)] {
        assert!(
            parse_filters(&ExecutionListQuery {
                loop_item_id: Some(item),
                ..Default::default()
            })
            .is_err()
        );
    }
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Focused tests for the cloud-context `response_values` projection helpers.
use super::*;

fn metadata(value: serde_json::Value) -> ItemMetadata {
    serde_json::from_value(value).expect("metadata decodes")
}

#[test]
fn owner_permissions_match_the_source_hierarchy() {
    let permissions = issue_permissions("Owner", false);
    assert!(permissions.edit_content);
    assert!(permissions.comment);
    assert!(permissions.assign);
    assert!(permissions.execute);
}

#[test]
fn restricted_analyst_permissions_follow_the_role_only() {
    // The role gates every action; the issue creator gets no override.
    let permissions = issue_permissions("RestrictedAnalyst", false);
    assert!(!permissions.edit_content && !permissions.comment && !permissions.execute);
    assert!(!permissions.assign);
}

#[test]
fn reporter_cannot_edit_or_comment() {
    let permissions = issue_permissions("Reporter", false);
    assert!(!permissions.edit_content);
    assert!(!permissions.comment);
    assert!(!permissions.execute);
    assert!(!permissions.assign);
}

#[test]
fn developer_holds_every_action_including_assign() {
    let developer = issue_permissions("Developer", false);
    assert!(developer.edit_content && developer.comment && developer.execute);
    assert!(developer.assign);
}

#[test]
fn issue_invitation_grants_management_without_execution() {
    let permissions = issue_permissions("Developer", true);
    assert!(permissions.edit_content);
    assert!(permissions.comment);
    assert!(permissions.assign);
    assert!(!permissions.execute);
}

#[test]
fn resource_participants_reserialize_to_the_schema_fields() {
    let item = metadata(json!({
        "resource_participants": [
            {
                "kind": "agent",
                "id": 5,
                "name": "Reviewer",
                "instructions": "Private configuration",
                "team_id": 7
            },
            {"kind": "group", "id": "9", "name": "Reviewers"},
            "text"
        ]
    }));
    // The response field is `list[IssueResourceParticipant]`, so only the
    // declared `kind`/`id`/`name` members survive serialization.
    assert_eq!(
        resource_participants(&item, true),
        vec![
            json!({"kind": "agent", "id": 5, "name": "Reviewer"}),
            json!({"kind": "group", "id": 9, "name": "Reviewers"}),
        ]
    );
    // A viewer who cannot see the detail gets no invitation list.
    assert!(resource_participants(&item, false).is_empty());
    assert!(
        resource_participants(
            &metadata(json!({"resource_participants": {"kind": "agent"}})),
            true
        )
        .is_empty()
    );
}

#[test]
fn issue_badges_keep_only_identified_entries() {
    let badges = issue_badges(&metadata(json!({
        "badges": [
            {"id": "https://example.invalid/pr/1", "label": "#1", "url": "u"},
            {"id": "x"},
            "text",
            {"label": "no id"}
        ]
    })));
    // The response field is `list[IssueBadge]`, so pydantic fills every unset
    // member from the schema defaults before serialization.
    assert_eq!(
        badges,
        vec![json!({
            "id": "https://example.invalid/pr/1",
            "label": "#1",
            "url": "u",
            "icon": "",
            "tone": "neutral",
            "tooltip": "",
        })]
    );
    assert!(issue_badges(&metadata(json!({"badges": {"id": "x", "label": "y"}}))).is_empty());
}

#[test]
fn execution_processing_actor_requires_a_running_named_agent() {
    let mut row = execution("running", None, Some("running"));
    assert_eq!(
        execution_processing_actor(&row, Some(&json!({"agent_name": " qindi "}))),
        Some(json!({"kind": "agent", "name": "qindi"}))
    );
    assert_eq!(
        execution_processing_actor(&row, Some(&json!({"agent_name": "   "}))),
        None
    );
    assert_eq!(execution_processing_actor(&row, Some(&json!({}))), None);
    row.status = Some("completed".to_string());
    assert_eq!(
        execution_processing_actor(&row, Some(&json!({"agent_name": "qindi"}))),
        None
    );
}

#[test]
fn human_waiting_since_marks_a_finished_attempt() {
    let mut row = execution("completed", None, None);
    row.completed_at =
        NaiveDateTime::parse_from_str("2026-11-07 06:54:59.070083", "%Y-%m-%d %H:%M:%S%.f").ok();
    assert_eq!(
        execution_human_waiting_since(&row),
        Some("2026-11-07T06:54:59.070083+00:00".to_string())
    );
    row.status = Some("running".to_string());
    assert_eq!(execution_human_waiting_since(&row), None);
    row.status = Some("failed".to_string());
    row.completed_at =
        NaiveDateTime::parse_from_str("1970-01-01 00:00:00", "%Y-%m-%d %H:%M:%S").ok();
    assert_eq!(execution_human_waiting_since(&row), None);
}

#[test]
fn executor_type_follows_the_persisted_intent() {
    let mut row = execution("running", None, None);
    assert_eq!(row.executor_type(), "generic_robot");
    row.team_id = Some(42);
    assert_eq!(row.executor_type(), "wegent_team");
    row.agent_id = Some("agent-1".to_string());
    assert_eq!(row.executor_type(), "project_robot");
    row.execution_payload = Some(
        json!({
            "runtime_selection": {"executor_kind": "collaboration_group_dispatch"}
        })
        .to_string(),
    );
    assert_eq!(row.executor_type(), "collaboration_group_dispatch");
    // A truncated or otherwise malformed Text payload must fall back to the
    // agent-derived role instead of failing the row decode.
    row.execution_payload = Some("{\"runtime_selection\":{\"executor_kind\":".to_string());
    assert_eq!(row.executor_type(), "project_robot");
}

#[test]
fn content_revision_defaults_to_one() {
    assert_eq!(content_revision(&metadata(json!({}))), 1);
    assert_eq!(
        content_revision(&metadata(json!({"content_revision": 3}))),
        3
    );
    assert_eq!(
        content_revision(&metadata(json!({"content_revision": 0}))),
        1
    );
    assert_eq!(
        content_revision(&metadata(json!({"content_revision": "3"}))),
        1
    );
}

#[test]
fn is_unread_tracks_the_read_revision() {
    assert!(is_unread(&metadata(json!({})), 14));
    assert!(is_unread(
        &metadata(json!({"read_revisions": {"14": 0}})),
        14
    ));
    assert!(!is_unread(
        &metadata(json!({"content_revision": 2, "read_revisions": {"14": 2}})),
        14
    ));
}

#[test]
fn normalize_tags_trims_dedupes_and_caps() {
    let value = json!([" b ", "b", "a", ""]);
    assert_eq!(normalize_tags(Some(&value)), vec!["b", "a"]);
    assert!(normalize_tags(Some(&json!("not-a-list"))).is_empty());
    let long: Vec<serde_json::Value> = (0..30).map(|i| json!(format!("t{i}"))).collect();
    assert_eq!(normalize_tags(Some(&json!(long))).len(), 20);
}

#[test]
fn isoformat_matches_pydantic_serialization() {
    let value = NaiveDateTime::parse_from_str("2026-08-13 16:23:38", "%Y-%m-%d %H:%M:%S").ok();
    assert_eq!(isoformat(value), Some("2026-08-13T16:23:38".to_string()));
    assert_eq!(
        utc_datetime_string(value),
        Some("2026-08-13T08:23:38Z".to_string())
    );
    assert_eq!(utc_datetime_string(None), None);
    assert_eq!(
        isoformat_model_unset(Some(chrono::DateTime::UNIX_EPOCH.naive_utc())),
        None
    );
    assert_eq!(
        isoformat_model_unset(
            NaiveDateTime::parse_from_str("1970-01-01 00:00:01", "%Y-%m-%d %H:%M:%S").ok()
        ),
        None
    );
}

fn execution(status: &str, sync: Option<&str>, observed: Option<&str>) -> ExecutionFullRow {
    ExecutionFullRow {
        id: 1,
        loop_item_id: Some("WEWORK2D8526-118".to_string()),
        agent_id: None,
        team_id: None,
        status: Some(status.to_string()),
        observed_state: observed.map(str::to_string),
        sync_state: sync.map(str::to_string),
        attempt_no: None,
        last_event_seq: None,
        queued_at: None,
        started_at: None,
        completed_at: None,
        lease_expires_at: None,
        heartbeat_at: None,
        error_message: None,
        execution_note: None,
        approval_status: None,
        approved_by_user_id: None,
        approved_at: None,
        rejected_reason: None,
        runtime_device_id: None,
        runtime_task_id: None,
        execution_payload: None,
        updated_at: None,
    }
}

#[test]
fn display_state_follows_the_execution_truth() {
    assert_eq!(
        display_state(&execution("completed", None, None)),
        "succeeded"
    );
    assert_eq!(display_state(&execution("failed", None, None)), "failed");
    assert_eq!(
        display_state(&execution("running", Some("stale"), None)),
        "unknown"
    );
    assert_eq!(
        display_state(&execution("running", None, Some("running"))),
        "running"
    );
    assert_eq!(
        display_state(&execution("claimed", None, Some("unconfirmed"))),
        "starting"
    );
    assert_eq!(display_state(&execution("claimed", None, None)), "starting");
    assert_eq!(display_state(&execution("queued", None, None)), "queued");
}

#[tokio::test]
async fn page_execution_state_uses_the_batch_team_lookup() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let repository = LoopItemRepository::new(&mysql);
    let mut row = execution("running", None, None);
    row.team_id = Some(12);
    let mut context = SharedContext::default();
    context.teams.insert(12, "Release team".into());

    let state = execution_ai_state(&repository, None, Some(&context), &row, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(state["agent_name"], "Release team");

    row.team_id = Some(13);
    let state = execution_ai_state(&repository, None, Some(&context), &row, None)
        .await
        .unwrap()
        .unwrap();
    assert!(state["agent_name"].is_null());
    assert!(mysql.queries().is_empty());
}

/// Recording 20261203073332, seq 48500: `execution_ai_state_from_resources`
/// renders an empty stored `runtime_device_id`/`runtime_task_id` as null
/// (`execution.runtime_device_id or None`,
/// `app/services/loop_item_executions/service.py:370-371`), so the page
/// response must not carry an empty string there.
#[tokio::test]
async fn execution_state_renders_empty_runtime_ids_as_null() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let repository = LoopItemRepository::new(&mysql);
    let mut row = execution("running", None, None);
    row.runtime_device_id = Some(String::new());
    row.runtime_task_id = Some(String::new());

    let state = execution_ai_state(&repository, None, None, &row, None)
        .await
        .unwrap()
        .unwrap();
    assert!(state["runtime_device_id"].is_null());
    assert!(state["runtime_task_id"].is_null());

    row.runtime_device_id = Some("local-device".to_string());
    row.runtime_task_id = Some("runtime-1".to_string());
    let state = execution_ai_state(&repository, None, None, &row, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(state["runtime_device_id"], json!("local-device"));
    assert_eq!(state["runtime_task_id"], json!("runtime-1"));
}

#[test]
fn approval_view_sets_only_the_active_status_fields() {
    let mut row = execution("running", None, None);
    row.approval_status = Some("pending".to_string());
    let view = approval_view(&row).expect("approval view");
    assert_eq!(view["status"], "pending");
    assert!(view.get("requested_at").is_some());
    assert!(view.get("approved_by_user_id").is_none());

    row.approval_status = Some("rejected".to_string());
    row.rejected_reason = Some("nope".to_string());
    let view = approval_view(&row).expect("approval view");
    assert_eq!(view["rejected_reason"], "nope");
    assert!(view.get("requested_at").is_none());

    row.approval_status = Some(String::new());
    assert!(approval_view(&row).is_none());
}

fn response_fixture() -> LoopItemResponse {
    LoopItemResponse {
        milestone_id: None,
        id: "REMOTEHI2E7B57-2".to_string(),
        cloud_project_id: "4132140824159326414".to_string(),
        sequence_number: 2,
        parent_id: None,
        title: "t".to_string(),
        description: "d".to_string(),
        status: "in_review".to_string(),
        assignee_user_id: Some(14),
        assignee_group_id: None,
        assignee_group_name: None,
        assignee_name: Some("xiaozhou5".to_string()),
        assignee_agent_id: None,
        assignee_agent_name: None,
        assignee_team_id: None,
        assignee_team_name: None,
        resource_participants: Vec::new(),
        ai_state: None,
        processing_actor: None,
        human_waiting_since: None,
        human_requests: Vec::new(),
        personal_task_assignment_at: None,
        execution_id: None,
        execution_state: None,
        execution_control_state: None,
        execution_observed_state: None,
        execution_sync_state: None,
        execution_attempt_no: None,
        execution_last_event_seq: None,
        can_approve: false,
        assignment_history: Vec::new(),
        status_history: Vec::new(),
        approval: None,
        human_task_binding: None,
        coordination: None,
        queued_at: None,
        execution_note: None,
        execution_error: None,
        automation: None,
        workflow: None,
        execution_config: None,
        priority: "none".to_string(),
        start_at: None,
        due_at: None,
        sort_order: 0,
        tags: Vec::new(),
        created_by_user_id: 14,
        created_by_user_name: None,
        invited_only: false,
        can_view_detail: true,
        security_level: "open",
        can_edit: true,
        permissions: Permissions {
            edit_content: true,
            comment: true,
            assign: true,
            execute: true,
        },
        detail_loaded: true,
        badges: Vec::new(),
        content_revision: 1,
        activity_read_sequence: 0,
        is_unread: true,
        current_delivery_id: None,
        version: 2,
        created_at: "2026-08-13T16:23:38".to_string(),
        updated_at: "2026-08-13T17:56:14".to_string(),
        completed_at: None,
    }
}

#[test]
fn response_serializes_all_fields_with_nulls() {
    let value = serde_json::to_value(response_fixture()).expect("serializes");
    assert_eq!(value["assignee_user_id"], 14);
    assert_eq!(value["assignee_name"], "xiaozhou5");
    assert_eq!(value["detail_loaded"], true);
    assert_eq!(value["permissions"]["assign"], true);
    assert_eq!(value["human_task_binding"], Value::Null);
    assert_eq!(value["milestone_id"], Value::Null);
    assert_eq!(value["processing_actor"], Value::Null);
    assert_eq!(value["human_waiting_since"], Value::Null);
    assert_eq!(value["human_requests"], json!([]));
    assert_eq!(value["resource_participants"], json!([]));
    assert_eq!(value["personal_task_assignment_at"], Value::Null);
    assert_eq!(value["badges"], json!([]));
    assert!(value.get("human_work").is_none());
    // The shared Issue schema includes the project milestone reference plus
    // the human-intervention, coordination, and badge projections.
    assert_eq!(value["invited_only"], false);
    assert_eq!(value["coordination"], Value::Null);
    assert_eq!(value.as_object().expect("object").len(), 63);
}

/// `app.schemas.delivery.LoopItemResponse` declares `coordination` between
/// `assignee_group_id` and `assignee_group_name`; the recorded board-snapshot
/// body keeps that order. The typed struct serializes in declaration order,
/// so the field must not drift to the later coordination/human-binding block.
#[test]
fn response_serializes_coordination_in_schema_position() {
    let serialized = serde_json::to_string(&response_fixture()).expect("serializes");
    let group = serialized.find("\"assignee_group_id\"").expect("field");
    let coordination = serialized.find("\"coordination\"").expect("field");
    let group_name = serialized.find("\"assignee_group_name\"").expect("field");
    assert!(
        group < coordination && coordination < group_name,
        "coordination must sit between assignee_group_id and assignee_group_name"
    );
}

#[test]
fn detail_response_appends_the_schema_defaults() {
    // Recording 20261203073332: `LoopItemDetailResponse` emits the 63
    // `LoopItemResponse` fields followed by `edit_context: null` and
    // `related_issues: []`.
    let value = serde_json::to_value(LoopItemDetailResponse {
        item: response_fixture(),
        edit_context: None,
        related_issues: Vec::new(),
    })
    .expect("serializes");
    let object = value.as_object().expect("object");
    assert_eq!(object.len(), 65);
    assert_eq!(value["edit_context"], Value::Null);
    assert_eq!(value["related_issues"], json!([]));
    assert_eq!(value["id"], "REMOTEHI2E7B57-2");
}

#[test]
fn milestones_are_exposed_in_runtime_cloud_context() {
    let stored = metadata(json!({"milestone_id": "ms-release"}));
    let mut response = response_fixture();
    response.milestone_id = stored.milestone_id;
    let value = serde_json::to_value(response).expect("serializes");
    assert_eq!(value["milestone_id"], "ms-release");
}

#[test]
fn workflow_view_aliases_workspace_binding_and_defaults_execution_error() {
    // The stored metadata keeps snake_case `workspace_binding` keys and omits
    // the defaulted node `execution_error`; the schema re-serialization emits
    // the `ProjectChatWorkspaceBinding` camel-case aliases and the null.
    let workflow = json!({
        "version": 7,
        "nodes": [{
            "id": "step-1",
            "collectors": {},
            "execution_config": {
                "model": "deepseek",
                "workspace_binding": {
                    "type": "standalone",
                    "device_id": null,
                    "project_id": null,
                    "device_workspace_id": null,
                    "runtime_project_key": null
                }
            }
        }]
    });
    let view = workflow_view(&workflow);
    let node = &view["nodes"][0];
    let binding = &node["execution_config"]["workspace_binding"];
    assert_eq!(binding["type"], json!("standalone"));
    for key in [
        "projectId",
        "deviceWorkspaceId",
        "deviceId",
        "runtimeProjectKey",
    ] {
        assert!(binding.get(key).is_some(), "{key} must be present");
        assert!(binding[key].is_null(), "{key} must be null");
    }
    assert!(binding.get("device_id").is_none());
    assert!(node.get("execution_error").is_some());
    assert!(node["execution_error"].is_null());
}

#[test]
fn workflow_view_materializes_defaults_for_sparse_execution_configuration() {
    let view = workflow_view(&json!({
        "execution_config": {"system_prompt": "saved prompt"},
        "nodes": [{"id": "step-1", "execution_config": {}}]
    }));
    for config in [
        &view["execution_config"],
        &view["nodes"][0]["execution_config"],
    ] {
        assert_eq!(config.as_object().unwrap().len(), 20);
        assert_eq!(config["model_options"], json!({}));
        assert_eq!(config.get("runtime"), Some(&Value::Null));
        assert_eq!(config.get("mcp_servers"), Some(&Value::Null));
    }
    assert_eq!(view["execution_config"]["system_prompt"], "saved prompt");
    assert_eq!(
        view["nodes"][0]["execution_config"].get("system_prompt"),
        Some(&Value::Null)
    );
}

#[test]
fn workflow_view_preserves_alias_keys_and_stored_execution_error() {
    let workflow = json!({
        "execution_config": {
            "workspace_binding": {"type": "backend_project", "projectId": 5}
        },
        "nodes": [{
            "id": "step-1",
            "execution_error": "boom",
            "execution_config": {
                "workspace_binding": {"type": "device_project", "deviceId": "d"}
            }
        }]
    });
    let view = workflow_view(&workflow);
    assert_eq!(
        view["execution_config"]["workspace_binding"]["projectId"],
        json!(5)
    );
    assert_eq!(
        view["nodes"][0]["execution_config"]["workspace_binding"]["deviceId"],
        json!("d")
    );
    assert_eq!(view["nodes"][0]["execution_error"], json!("boom"));
}

#[test]
fn batch_user_ids_render_the_cpython_set_order() {
    // Recording 20261126105452, dependency 3188: the page's first item
    // assigns 554 and the second assigns 218, so the Source's `set[int]`
    // (`read_context.py:63-65`) inserts 554 then 218 and Python iterates
    // `users.id IN (218, 554)`.
    let items = [user_id_item(554, 554), user_id_item(218, 218)];
    assert_eq!(batch_user_ids(&items), vec![218, 554]);
}

#[test]
fn batch_agent_ids_render_the_cpython_set_order() {
    // Recording 20261204032859, admission 79658: the Source's `set[str]`
    // (`read_context.py:67-71`) renders
    // `loop_items.id IN ('7186...', '4758...', '1958...')`.
    let agents = [
        "7186182149807537445",
        "4758071190315184120",
        "1958673411797241651",
    ];
    let mut items = Vec::new();
    for agent_id in agents {
        let mut item = user_id_item(0, 0);
        item.assignee_agent_id = Some(agent_id.to_string());
        items.push(item);
    }
    let executions = agents
        .iter()
        .map(|agent_id| {
            let mut row = execution("completed", None, None);
            row.agent_id = Some((*agent_id).to_string());
            row
        })
        .collect::<Vec<_>>();
    assert_eq!(batch_agent_ids(&items, &executions), agents.to_vec());
}

fn user_id_item(assignee: i32, created_by: i32) -> TaskItemFullRow {
    TaskItemFullRow {
        id: String::new(),
        cloud_project_id: String::new(),
        parent_id: None,
        title: None,
        description: None,
        sequence_number: None,
        status: None,
        priority: None,
        start_at: None,
        due_at: None,
        sort_order: 0,
        created_by_user_id: Some(created_by),
        assignee_user_id: Some(assignee),
        assignee_agent_id: None,
        assignee_team_id: None,
        current_delivery_id: None,
        version: 0,
        created_at: None,
        updated_at: None,
        completed_at: None,
        metadata: None,
    }
}

fn security_item(id: &str, project: &str, security_level: Option<&str>) -> TaskItemFullRow {
    let mut item = user_id_item(0, 0);
    item.id = id.to_string();
    item.cloud_project_id = project.to_string();
    item.metadata = security_level.map(|level| {
        brz_mysql::Json(brz_json::JsonProjection::from(
            json!({ "security_level": level }),
        ))
    });
    item
}

#[test]
fn open_items_need_no_related_item_read() {
    // Recording 20261126105452, board-snapshot at 2823: every page item is
    // `open`, so the Source's `restricted_ids` is empty and `_visible_ids`
    // issues no related-item read.
    let items = [
        security_item("AI2DFED7-12", "620986051711810164", Some("open")),
        security_item("AI2DFED7-5", "620986051711810164", None),
        security_item("AI2DFED7-10", "620986051711810164", Some("related")),
    ];
    assert_eq!(
        restricted_item_ids(&items, "Viewer", "open"),
        vec!["AI2DFED7-10".to_string()]
    );
    assert_eq!(
        restricted_item_ids(&items, "Viewer", "related"),
        vec!["AI2DFED7-10".to_string(), "AI2DFED7-5".to_string()]
    );
    // Maintainers see every item; non-project items are never restricted.
    assert!(restricted_item_ids(&items, "Maintainer", "related").is_empty());
    assert!(restricted_item_ids(&[security_item("X", "", None)], "Viewer", "related").is_empty());
}

#[test]
fn response_exposes_the_new_binding_contract_in_every_issue_status() {
    let identity = json!({
        "humanAssignmentId": "0cc4f520-a9bf-560e-a89a-422ae4dc4b05",
        "dispatchId": "direct-human:1000000000000000003",
        "dispatchRoundId": "direct",
        "assignmentId": "1000000000000000003",
    });
    for status in ["inbox", "pending", "in_progress", "in_review", "completed"] {
        let mut response = response_fixture();
        response.status = status.to_string();
        response.human_task_binding = Some(identity.clone());
        let value = serde_json::to_value(response).expect("serializes");
        assert_eq!(value["human_task_binding"], identity);
        assert_eq!(value["status"], status);
        assert!(value.get("human_work").is_none());
    }
}

#[tokio::test]
async fn status_change_projections_share_the_writer_connection() {
    use crate::loop_item_executions::TransactionView;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use brz_mysql::{MysqlService, MysqlServiceOptions, MysqlTransaction};
    use wegent_identity::user_reader::PublicUserReader;
    let server = MysqlRows::start_results_with_text_updates(|sql| {
        if sql.starts_with("UPDATE ") {
            return (vec![], vec![]);
        }
        (vec![("id", Cell::I64(1))], vec![])
    })
    .await;
    let pool = MysqlService::connect_lazy_with_options(
        &server.url,
        MysqlServiceOptions::default().with_max_connections(1),
    )
    .unwrap();
    let user_reader = PublicUserReader::new(pool.clone());
    let actor = writer();
    let project = ProjectFacts {
        number: 1,
        visibility: "private",
        provider_is_local: true,
        default_issue_security: "open",
    };
    let mut item = security_item("sample-1", "1", Some("open"));
    item.created_by_user_id = Some(actor.id);
    item.assignee_user_id = Some(actor.id);
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        pool.with_transaction(async |tx| {
            for status in ["pending", "completed"] {
                if status == "completed" {
                    tx.execute(
                        "UPDATE loop_items SET status='completed' WHERE id='sample-1'",
                        (),
                    )
                    .await?;
                }
                item.status = Some(status.into());
                let reads = LoopItemReads {
                    mysql: &TransactionView::new(tx, &pool),
                    user_reader: &user_reader,
                };
                let rows = response_values_many_with_role(
                    &reads,
                    std::slice::from_ref(&item),
                    &actor,
                    &project,
                    "Developer",
                )
                .await
                .unwrap();
                assert_eq!(rows[0].status, status);
            }
            Ok(())
        }),
    )
    .await
    .expect("projection must not wait for another connection")
    .unwrap();
    let sql = server.queries();
    assert_eq!(sql.len(), 7);
    assert!(sql[3].starts_with("UPDATE loop_items"));
    for offset in [0, 4] {
        assert!(sql[offset].contains("FROM loop_item_executions"));
        assert!(sql[offset + 1].contains("FROM users"));
        assert!(sql[offset + 2].contains("FROM loop_items"));
    }
}

fn writer() -> UserRow {
    UserRow {
        id: 7,
        user_name: "writer".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: brz_mysql::Json(brz_json::OpaqueJson::from(json!({}))),
        is_active: 1,
        role: "user".into(),
        auth_source: String::new(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    }
}

#[tokio::test]
async fn personal_detail_reads_context_then_relatives_and_participants_without_a_project() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
    use brz_mysql::{MysqlService, MysqlServiceOptions};
    use wegent_identity::user_reader::PublicUserReader;
    let server =
        MysqlRows::start_results_with_text_updates(|_| (vec![("id", Cell::I64(1))], vec![])).await;
    let pool = MysqlService::connect_lazy_with_options(
        &server.url,
        MysqlServiceOptions::default().with_max_connections(1),
    )
    .unwrap();
    let reader = PublicUserReader::new(pool.clone());
    let reads = LoopItemReads {
        mysql: &pool,
        user_reader: &reader,
    };
    let user = writer();
    let mut item = user_id_item(user.id, user.id);
    item.id = "personal".into();
    item.parent_id = Some(String::new());
    item.description = Some("Private details".into());
    item.metadata = Some(brz_mysql::Json(brz_json::JsonProjection::from(
        json!({"share":{}}),
    )));
    let detail = unlinked_detail(&reads, &item, &user).await.unwrap();
    let sql = server.queries();
    assert_eq!(sql.len(), 4);
    assert!(sql[0].contains("FROM loop_item_executions"));
    assert!(sql[1].contains("FROM users"));
    assert!(
        sql[2]
            .contains("(loop_items.cloud_project_id IS NULL OR loop_items.cloud_project_id = '')")
    );
    assert!(sql[3].contains("LEFT OUTER JOIN users"));
    assert_eq!(detail.item.description, "Private details");
    assert!(
        detail.item.can_view_detail && detail.item.can_edit && !detail.item.permissions.execute
    );
    assert_eq!(detail.item.security_level, "related");
    assert_eq!(detail.edit_context.unwrap()["has_shared_source"], true);
    item.created_by_user_id = Some(8);
    let error = unlinked_detail(&reads, &item, &user)
        .await
        .unwrap_err()
        .into_fastapi();
    assert_eq!(error.status(), StatusCode::NOT_FOUND);
    assert_eq!(server.queries().len(), 7);
}

#[tokio::test]
async fn cross_project_hierarchy_uses_the_relative_own_access_in_bounded_batches() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    let server = MysqlRows::start_results(|sql| {
        if sql.contains("anon_1_priority") {
            let project = |id: &str, priority| {
                vec![
                    ("id", Cell::Text(id.into())),
                    ("name", Cell::Text(format!("Project {id}"))),
                    ("priority", Cell::I64(priority)),
                    ("default_security", Cell::Text("related".into())),
                ]
            };
            (
                project("", 0),
                vec![project("2", 4), project("3", 2), project("4", 1)],
            )
        } else if sql.starts_with("SELECT issue.id") {
            let row = vec![("id", Cell::Text("invited".into()))];
            (row.clone(), vec![row])
        } else {
            let row = vec![("loop_items_id", Cell::Text("participant".into()))];
            (row.clone(), vec![row])
        }
    })
    .await;

    for hidden_count in [1, 100] {
        let mut parent = security_item("parent", "2", Some("open"));
        parent.parent_id = Some("private-grandparent".into());
        parent.description = Some("unrelated content".into());
        let mut child = security_item("participant", "3", None);
        child.parent_id = Some("source".into());
        child.version = 12;
        let mut rows = vec![
            parent,
            child,
            security_item("maintained", "4", Some("related")),
            security_item("invited", "5", Some("related")),
            security_item("no-project-access", "5", Some("open")),
        ];
        rows.extend((0..hidden_count).map(|i| security_item(&format!("hidden-{i}"), "3", None)));
        let before = server.queries().len();
        let summaries = hierarchy::summaries(&server.mysql, 7, "source", rows)
            .await
            .unwrap();
        assert_eq!(server.queries().len() - before, 3);
        let values = serde_json::to_value(summaries).unwrap();
        let ids = values
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids, ["parent", "participant", "maintained", "invited"]);
        assert_eq!(values[0]["can_edit"], false);
        assert_eq!(values[0]["parent_id"], Value::Null);
        assert!(values[0].get("description").is_none());
        assert_eq!(values[1]["parent_id"], "source");
        assert_eq!(values[1]["can_edit"], true);
        assert_eq!(values[1]["version"], 12);
        assert_eq!(values[1]["project_name"], "Project 3");
        assert_eq!(values[1]["detail_loaded"], false);
        assert_eq!(values[3]["can_edit"], true);
        assert!(values[3].get("project_name").is_none());
    }
}

#[test]
fn only_a_new_question_after_the_last_manager_answer_is_visible() {
    let mut root = json!({
        "group":{"leader":{"kind":"agent","id":"7"}},
        "manager_reply_execution_id":9,"manager_reply_comment_id":59,
        "pending_reply":{
            "thread":"thread","message_id":"question","question_id":60,
            "recipients":[5],"recipient_names":{"5":"Lee"},
            "waiting_since":"2026-11-08T02:00:00Z","execution_id":8
        }
    });
    assert!(pending_reply(&root).is_some());
    root["manager_reply_comment_id"] = json!(61);
    assert!(pending_reply(&root).is_none());
}

#[test]
fn round_assignee_and_owning_group_can_coexist_only_with_current_coordination() {
    let mut item = user_id_item(0, 7);
    let meta = metadata(json!({"collaboration_group":{"id":"2780179","name":"Team"}}));
    let group = (Some("2780179".to_string()), Some("Team".to_string()));
    assert_eq!(group_ownership(&item, &meta, false), group);
    item.assignee_agent_id = Some("dev".into());
    assert_eq!(group_ownership(&item, &meta, true), group);
    assert_eq!(group_ownership(&item, &meta, false), (None, None));
    let human = user_id_item(8, 7);
    assert_eq!(group_ownership(&human, &meta, true), group);
    assert_eq!(group_ownership(&human, &meta, false), (None, None));
}

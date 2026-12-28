// Extracted from projection.rs to keep the module within the file-size bound.

use super::*;

fn naive(value: &str) -> chrono::NaiveDateTime {
    chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S").unwrap()
}

/// An execution row carrying the recorded run's fields.
fn execution_row(status: &str, agent_id: Option<&str>) -> ExecutionRow {
    ExecutionRow {
        id: 4,
        agent_id: agent_id.map(str::to_owned),
        // The source stores an unset team id as 0.
        team_id: Some(0),
        status: Some(status.to_string()),
        observed_state: Some("unconfirmed".to_string()),
        sync_state: Some("pending".to_string()),
        attempt_no: Some(1),
        last_event_seq: Some(0),
        queued_at: Some(naive("2026-08-10 03:45:20")),
        started_at: Some(naive("2026-08-10 03:45:20")),
        completed_at: Some(naive("2026-08-10 03:45:21")),
        // The source's MySQL unset sentinel.
        lease_expires_at: Some(naive("1970-01-01 00:00:00")),
        heartbeat_at: Some(naive("2026-08-10 03:45:21")),
        error_message: Some("Device did not accept the runtime RPC".to_string()),
        execution_note: Some(String::new()),
        approval_status: None,
        approved_by_user_id: None,
        approved_at: None,
        rejected_reason: None,
        runtime_device_id: Some("local-device".to_string()),
        runtime_task_id: Some("codex-queue-4".to_string()),
        updated_at: Some(naive("2026-08-17 17:07:30")),
    }
}

#[tokio::test]
async fn external_group_and_progress_survive_issue_readback() {
    let project = ProjectRow {
        id: "1".into(),
        public_id: None,
        project_key: Some("PROJ".into()),
        name: None,
        description: None,
        status: "active".into(),
        version: 1,
        created_at: None,
        updated_at: None,
        metadata: None,
    };
    let issue: PageIssue = serde_json::from_value(serde_json::json!({
        "number": 7, "labels": ["wegent:status:in_progress", "wegent:assignee:group:42"]
    }))
    .unwrap();
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let result = project_issue(
        &mut &mysql,
        &project,
        "Maintainer",
        30,
        &issue,
        IssueProjection {
            include_description: false,
            include_badges: false,
            assignee_caller: None,
            read_scope: ReadScope::Related,
        },
    )
    .await
    .unwrap()
    .into_loop_items();
    assert_eq!(result.status, "in_progress");
    assert_eq!(result.assignee_group_id.as_deref(), Some("42"));
}

#[tokio::test]
async fn related_item_permission_is_checked_before_assignee_lookup() {
    let project = ProjectRow {
        id: "1".into(),
        public_id: None,
        project_key: Some("PROJ".into()),
        name: None,
        description: None,
        status: "active".into(),
        version: 1,
        created_at: None,
        updated_at: None,
        metadata: None,
    };
    let issue: PageIssue = serde_json::from_value(serde_json::json!({
        "number": 7,
        "labels": ["wegent:security:related", "wegent:assignee:user:20"]
    }))
    .unwrap();

    for (role, visible) in [("Viewer", false), ("Maintainer", true)] {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let response = project_issue(
            &mut &mysql,
            &project,
            role,
            30,
            &issue,
            IssueProjection {
                include_description: false,
                include_badges: false,
                assignee_caller: None,
                read_scope: ReadScope::Related,
            },
        )
        .await
        .unwrap();
        assert_eq!(response.can_view_detail(), visible);
        let queries = mysql.queries();
        // Maintainers are already authorized by role. Viewers still need
        // the full related-item check before any profile lookups.
        let lookups = if role == "Maintainer" {
            assert_eq!(queries.len(), 2);
            &queries[..]
        } else {
            assert_eq!(queries.len(), 3);
            assert!(
                queries[0]
                    .sql
                    .contains("loop_items.resource_type IN ('collaborator')")
            );
            assert!(
                queries[0]
                    .sql
                    .contains("loop_items.resource_type IN ('execution')")
            );
            assert!(
                queries[0]
                    .sql
                    .contains("loop_items.resource_type IN ('chat_agent')")
            );
            &queries[1..]
        };
        assert!(lookups[0].sql.contains("WHERE users.id = 20"));
        assert!(lookups[1].sql.contains("FROM loop_item_executions"));
    }
}

#[tokio::test]
async fn external_issue_permissions_follow_edit_capability() {
    let project = ProjectRow {
        id: "1".into(),
        public_id: None,
        project_key: Some("PROJ".into()),
        name: None,
        description: None,
        status: "active".into(),
        version: 1,
        created_at: None,
        updated_at: None,
        metadata: None,
    };
    let issue: PageIssue = serde_json::from_value(serde_json::json!({
        "number": 7,
        "labels": ["wegent:security:open"]
    }))
    .unwrap();

    for (role, can_edit) in [
        ("Viewer", false),
        ("Reporter", false),
        ("Developer", true),
        ("Maintainer", true),
    ] {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let response = project_issue(
            &mut &mysql,
            &project,
            role,
            30,
            &issue,
            IssueProjection {
                include_description: false,
                include_badges: false,
                assignee_caller: None,
                read_scope: ReadScope::Project,
            },
        )
        .await
        .unwrap();
        assert_eq!(response.can_edit, can_edit, "{role}");
        assert_eq!(response.permissions.edit_content, can_edit, "{role}");
        assert_eq!(response.permissions.comment, can_edit, "{role}");
        assert_eq!(response.permissions.assign, can_edit, "{role}");
        assert_eq!(response.permissions.execute, can_edit, "{role}");

        let shared = response.into_loop_items();
        assert_eq!(shared.permissions.edit_content, can_edit, "{role}");
        assert_eq!(shared.permissions.comment, can_edit, "{role}");
        assert_eq!(shared.permissions.assign, can_edit, "{role}");
        assert_eq!(shared.permissions.execute, can_edit, "{role}");
    }
}

/// `execution_ai_state` issues the run's `Session.get(ProjectChatAgent,
/// agent_id)` read and projects the recorded execution fields.
#[tokio::test]
async fn execution_ai_state_reads_the_run_agent() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let execution = execution_row("failed", Some("3658812874931794736"));
    let state = execution_ai_state(&mut &mysql, &execution)
        .await
        .unwrap()
        .expect("a non-approval run carries an AI state");
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1, "exactly one agent read: {queries:?}");
    assert!(
        queries[0]
            .sql
            .contains("loop_items.resource_type IN ('chat_agent')"),
        "{}",
        queries[0].sql
    );
    assert!(
        queries[0].sql.contains("loop_items.id AS loop_items_id"),
        "the Session.get projection is labeled: {}",
        queries[0].sql
    );
    assert_eq!(state["run_id"], "exec-4");
    assert_eq!(state["status"], "failed");
    assert_eq!(state["agent_id"], "3658812874931794736");
    assert_eq!(state["started_at"], "2026-08-10T03:45:20");
    assert_eq!(state["last_error"], "Device did not accept the runtime RPC");
    // A zero team id is falsy in the source: no `kinds` lookup, and
    // `team_id` renders as null.
    assert_eq!(state["team_id"], serde_json::Value::Null);
    // `1970-01-01 00:00:00` is a MySQL unset sentinel, not a real time.
    assert_eq!(state["lease_expires_at"], serde_json::Value::Null);
}

/// `latest_for_item` selects the source's labeled full-entity projection, so
/// the derived `ExecutionRow` must decode the `loop_item_executions_*`
/// aliases. The SELECT list is the shared `EXECUTION_COLUMNS`, the same
/// projection `ExecutionFullRow` decodes; if it ever drifts to a bare
/// projection the derived row resolves no column.
#[tokio::test]
async fn latest_for_item_uses_the_labeled_execution_projection() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let execution = ExecutionRow::latest_for_item(&mut &mysql, "WEWORKBU0CEBB1-41")
        .await
        .expect("captured");
    assert!(execution.is_none(), "the capture returns no row");
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    let expected = format!(
        "SELECT {} FROM loop_item_executions WHERE \
         loop_item_executions.loop_item_id = 'WEWORKBU0CEBB1-41' \
         ORDER BY loop_item_executions.id DESC LIMIT 1",
        crate::loop_tasks::loop_repository::EXECUTION_COLUMNS
    );
    let expected = expected.split_whitespace().collect::<Vec<_>>().join(" ");
    assert_eq!(queries[0].sql, expected);
}

/// A `pending_approval` run has no AI state and reads no agent row.
#[tokio::test]
async fn execution_ai_state_skips_lookups_while_awaiting_approval() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let execution = execution_row("pending_approval", Some("3658812874931794736"));
    assert!(
        execution_ai_state(&mut &mysql, &execution)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        mysql.queries().is_empty(),
        "no read while awaiting approval"
    );
}

/// An agent-kind assignee label without a name resolves the display name
/// through `Session.get(ProjectChatAgent, id)`.
#[tokio::test]
async fn assignee_agent_label_without_a_name_reads_the_agent() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let labels = vec!["wegent:assignee:agent:3658812874931794736".to_string()];
    let (user_id, name, agent_id, agent_name) =
        resolve_assignee(&mut &mysql, assignee_label(&labels), None)
            .await
            .unwrap();
    assert_eq!((user_id, name), (None, None));
    assert_eq!(agent_id.as_deref(), Some("3658812874931794736"));
    // The capture returns no row, so the display name stays unresolved.
    assert_eq!(agent_name, None);
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert!(
        queries[0]
            .sql
            .contains("loop_items.resource_type IN ('chat_agent')"),
        "{}",
        queries[0].sql
    );
}

/// A user-kind assignee label without a name resolves the display name
/// through the labeled `Session.get(User, id)` projection.
#[tokio::test]
async fn assignee_user_label_without_a_name_reads_the_labeled_user() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let labels = vec!["wegent:assignee:user:2300".to_string()];
    let (user_id, name, agent_id, agent_name) =
        resolve_assignee(&mut &mysql, assignee_label(&labels), None)
            .await
            .unwrap();
    assert_eq!(user_id, Some(2300));
    assert_eq!(name, None);
    assert_eq!((agent_id, agent_name), (None, None));
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(
        queries[0].sql,
        "SELECT users.user_name AS users_user_name FROM users WHERE users.id = 2300"
    );
}

/// A caller-assigned issue resolves its display name from the authenticated
/// identity: the source session already holds that `User` row, so
/// `db.get(User, caller_id)` is an identity-map hit and issues no statement.
/// The page handler's per-item loop must not emit the users read the source
/// does not record.
#[tokio::test]
async fn caller_assigned_user_resolves_without_a_users_read() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let labels = vec!["wegent:assignee:user:2230".to_string()];
    let (user_id, name, agent_id, agent_name) =
        resolve_assignee(&mut &mysql, assignee_label(&labels), Some((2230, "chenbo")))
            .await
            .unwrap();
    assert_eq!(user_id, Some(2230));
    assert_eq!(name.as_deref(), Some("chenbo"));
    assert_eq!((agent_id, agent_name), (None, None));
    assert!(
        mysql.queries().is_empty(),
        "the authenticated caller needs no users read"
    );
}

#[test]
fn page_issue_status_from_labels() {
    let issue = PageIssue {
        number: Some(1),
        iid: None,
        title: None,
        _state: None,
        labels: serde_json::from_str(r#"["wegent:status:in_review"]"#).unwrap(),
        description: None,
        body: None,
        created_at: None,
        updated_at: None,
        closed_at: None,
        pull_request: None,
    };
    assert_eq!(issue.status(), "in_review");
}

#[test]
fn page_issue_status_defaults_to_pending() {
    let issue = PageIssue {
        number: Some(1),
        iid: None,
        title: None,
        _state: None,
        labels: serde_json::from_str("[]").unwrap(),
        description: None,
        body: None,
        created_at: None,
        updated_at: None,
        closed_at: None,
        pull_request: None,
    };
    assert_eq!(issue.status(), "pending");
}

#[test]
fn datetime_reformat_renders_single_offset_sign() {
    // Pydantic re-serializes the parsed timestamp with 6-digit
    // microseconds and the original offset: exactly one `+` before the
    // offset, never `++08:00`.
    assert_eq!(
        datetime_reformat("2026-09-10T19:51:51.762+08:00"),
        serde_json::json!("2026-09-10T19:51:51.762000+08:00")
    );
    assert_eq!(
        datetime_reformat("2026-09-10T19:51:51+08:00"),
        serde_json::json!("2026-09-10T19:51:51+08:00")
    );
    assert_eq!(
        datetime_reformat("2026-09-10T11:51:51.762Z"),
        serde_json::json!("2026-09-10T11:51:51.762000+00:00")
    );
}

/// The full `LoopItemResponse` field order and defaults, serialized to a
/// JSON object string. This is the canonical byte output the recorded
/// traffic expects; the typed struct must reproduce it exactly — every
/// field present, `None` as `null`, defaults at their schema values.
#[test]
fn loop_item_response_serializes_all_fields_in_schema_order() {
    let response = LoopItemResponse {
        id: "wg-1".to_string(),
        cloud_project_id: "123".to_string(),
        sequence_number: 1,
        parent_id: None,
        title: "t".to_string(),
        description: String::new(),
        status: "pending".to_string(),
        assignee_user_id: None,
        assignee_group_id: None,
        assignee_group_name: None,
        assignee_name: None,
        assignee_agent_id: None,
        assignee_agent_name: None,
        assignee_team_id: None,
        assignee_team_name: None,
        ai_state: None,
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
        queued_at: None,
        execution_note: None,
        execution_error: None,
        automation: None,
        workflow: None,
        execution_config: None,
        priority: "none".to_string(),
        due_at: None,
        sort_order: 1,
        tags: Vec::new(),
        created_by_user_id: 0,
        created_by_user_name: None,
        can_view_detail: true,
        security_level: "open".to_string(),
        can_edit: false,
        permissions: Permissions::default(),
        detail_loaded: false,
        badges: Vec::new(),
        content_revision: 1,
        activity_read_sequence: 0,
        is_unread: false,
        current_delivery_id: None,
        version: 1,
        created_at: "2026-09-10T19:51:51+08:00".to_string(),
        updated_at: "2026-09-10T19:51:51+08:00".to_string(),
        completed_at: None,
    };
    let serialized = serde_json::to_string(&response).unwrap();
    // Field order and defaults mirror the source `LoopItemResponse`
    // pydantic schema exactly; `null` for every unset Optional field.
    let expected = concat!(
        r#"{"id":"wg-1","cloud_project_id":"123","sequence_number":1,"parent_id":null,"#,
        r#""title":"t","description":"","status":"pending","assignee_user_id":null,"#,
        r#""assignee_group_id":null,"assignee_group_name":null,"assignee_name":null,"#,
        r#""assignee_agent_id":null,"assignee_agent_name":null,"#,
        r#""assignee_team_id":null,"assignee_team_name":null,"ai_state":null,"#,
        r#""execution_id":null,"execution_state":null,"execution_control_state":null,"#,
        r#""execution_observed_state":null,"execution_sync_state":null,"#,
        r#""execution_attempt_no":null,"execution_last_event_seq":null,"can_approve":false,"#,
        r#""assignment_history":[],"status_history":[],"approval":null,"queued_at":null,"#,
        r#""execution_note":null,"execution_error":null,"automation":null,"workflow":null,"#,
        r#""execution_config":null,"priority":"none","due_at":null,"sort_order":1,"tags":[],"#,
        r#""created_by_user_id":0,"created_by_user_name":null,"can_view_detail":true,"#,
        r#""security_level":"open","can_edit":false,"#,
        r#""permissions":{"edit_content":false,"comment":false,"assign":false,"execute":false},"#,
        r#""detail_loaded":false,"badges":[],"content_revision":1,"activity_read_sequence":0,"#,
        r#""is_unread":false,"#,
        r#""current_delivery_id":null,"version":1,"#,
        r#""created_at":"2026-09-10T19:51:51+08:00","updated_at":"2026-09-10T19:51:51+08:00","#,
        r#""completed_at":null}"#
    );
    assert_eq!(serialized, expected);
}

/// `completed_at` carries a value only when the status is `completed`;
/// otherwise it is `null` (never omitted).
#[test]
fn completed_at_is_present_and_null_when_not_completed() {
    let response = LoopItemResponse {
        id: "wg-1".to_string(),
        cloud_project_id: "123".to_string(),
        sequence_number: 1,
        parent_id: None,
        title: "t".to_string(),
        description: String::new(),
        status: "pending".to_string(),
        assignee_user_id: None,
        assignee_group_id: None,
        assignee_group_name: None,
        assignee_name: None,
        assignee_agent_id: None,
        assignee_agent_name: None,
        assignee_team_id: None,
        assignee_team_name: None,
        ai_state: None,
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
        queued_at: None,
        execution_note: None,
        execution_error: None,
        automation: None,
        workflow: None,
        execution_config: None,
        priority: "none".to_string(),
        due_at: None,
        sort_order: 1,
        tags: Vec::new(),
        created_by_user_id: 0,
        created_by_user_name: None,
        can_view_detail: true,
        security_level: "open".to_string(),
        can_edit: false,
        permissions: Permissions::default(),
        detail_loaded: false,
        badges: Vec::new(),
        content_revision: 1,
        activity_read_sequence: 0,
        is_unread: false,
        current_delivery_id: None,
        version: 1,
        created_at: "2026-09-10T19:51:51+08:00".to_string(),
        updated_at: "2026-09-10T19:51:51+08:00".to_string(),
        completed_at: None,
    };
    let serialized = serde_json::to_string(&response).unwrap();
    assert!(
        serialized.contains(r#""completed_at":null"#),
        "completed_at must be present as null, not omitted: {serialized}"
    );
    assert!(
        !serialized.contains(r#""completed_at":""#),
        "completed_at must not be an empty string: {serialized}"
    );
}

/// `due_at` is always `null` on the provider path (not omitted, not an
/// empty string), matching the source's `due_at: None`.
#[test]
fn due_at_is_null_not_omitted() {
    let response = LoopItemResponse {
        id: "wg-1".to_string(),
        cloud_project_id: "123".to_string(),
        sequence_number: 1,
        parent_id: None,
        title: "t".to_string(),
        description: String::new(),
        status: "pending".to_string(),
        assignee_user_id: None,
        assignee_group_id: None,
        assignee_group_name: None,
        assignee_name: None,
        assignee_agent_id: None,
        assignee_agent_name: None,
        assignee_team_id: None,
        assignee_team_name: None,
        ai_state: None,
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
        queued_at: None,
        execution_note: None,
        execution_error: None,
        automation: None,
        workflow: None,
        execution_config: None,
        priority: "none".to_string(),
        due_at: None,
        sort_order: 1,
        tags: Vec::new(),
        created_by_user_id: 0,
        created_by_user_name: None,
        can_view_detail: true,
        security_level: "open".to_string(),
        can_edit: false,
        permissions: Permissions::default(),
        detail_loaded: false,
        badges: Vec::new(),
        content_revision: 1,
        activity_read_sequence: 0,
        is_unread: false,
        current_delivery_id: None,
        version: 1,
        created_at: "2026-09-10T19:51:51+08:00".to_string(),
        updated_at: "2026-09-10T19:51:51+08:00".to_string(),
        completed_at: None,
    };
    let serialized = serde_json::to_string(&response).unwrap();
    assert!(
        serialized.contains(r#""due_at":null"#),
        "due_at must be present as null: {serialized}"
    );
}

/// When the provider emits no `created_at`/`updated_at`, the raw strings
/// are `""` and `datetime_reformat("")` yields an empty JSON string — not
/// `null` and not omitted. This matches the previous `json!(value)` path,
/// where `json!("")` serialized as `""`. The source pydantic schema types
/// `created_at`/`updated_at` as non-optional `datetime`, so an empty
/// string round-trips as the raw string the provider sent.
#[test]
fn empty_datetime_serializes_as_empty_string_not_null() {
    assert_eq!(datetime_reformat(""), serde_json::json!(""));
    // And within a full response, `created_at`/`updated_at` appear as
    // `""`, never `null`.
    let response = LoopItemResponse {
        id: "wg-1".to_string(),
        cloud_project_id: "123".to_string(),
        sequence_number: 1,
        parent_id: None,
        title: "t".to_string(),
        description: String::new(),
        status: "pending".to_string(),
        assignee_user_id: None,
        assignee_group_id: None,
        assignee_group_name: None,
        assignee_name: None,
        assignee_agent_id: None,
        assignee_agent_name: None,
        assignee_team_id: None,
        assignee_team_name: None,
        ai_state: None,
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
        queued_at: None,
        execution_note: None,
        execution_error: None,
        automation: None,
        workflow: None,
        execution_config: None,
        priority: "none".to_string(),
        due_at: None,
        sort_order: 1,
        tags: Vec::new(),
        created_by_user_id: 0,
        created_by_user_name: None,
        can_view_detail: true,
        security_level: "open".to_string(),
        can_edit: false,
        permissions: Permissions::default(),
        detail_loaded: false,
        badges: Vec::new(),
        content_revision: 1,
        activity_read_sequence: 0,
        is_unread: false,
        current_delivery_id: None,
        version: 1,
        created_at: datetime_reformat(""),
        updated_at: datetime_reformat(""),
        completed_at: None,
    };
    let serialized = serde_json::to_string(&response).unwrap();
    assert!(
        serialized.contains(r#""created_at":"","updated_at":""#),
        "empty datetimes must be empty strings, not null: {serialized}"
    );
    assert!(
        !serialized.contains(r#""created_at":null"#),
        "created_at must not be null for an empty raw value: {serialized}"
    );
}

#[tokio::test]
async fn selected_issue_reads_execution_then_badges_and_returns_full_detail() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let project = ProjectRow {
        id: "42".into(),
        public_id: None,
        project_key: Some("TEST".into()),
        name: None,
        description: None,
        status: "active".into(),
        version: 1,
        created_at: None,
        updated_at: None,
        metadata: None,
    };
    let issue: PageIssue = serde_json::from_value(serde_json::json!({
        "iid": 6, "title": "One", "description": " body ",
        "created_at": "2025-01-01T12:30:00.123+08:00",
        "labels": ["topic", "wegent:creator:5:author", "wegent:status:inbox"]
    }))
    .unwrap();
    let view = selected_issue_response(&mysql, &project, "Developer", 5, "author", &issue)
        .await
        .unwrap()
        .into_loop_items();
    assert!(view.detail_loaded && view.can_view_detail && view.can_edit);
    assert_eq!(view.description, "body");
    assert_eq!(view.status, "inbox");
    assert_eq!(view.tags, ["topic"]);
    assert_eq!(view.created_at, "2025-01-01T12:30:00.123000+08:00");
    let queries = mysql.queries();
    assert_eq!(queries.len(), 2);
    assert!(
        queries[0]
            .sql
            .contains("loop_item_executions.status AS loop_item_executions_status")
    );
    assert!(queries[0].sql.split_whitespace().collect::<Vec<_>>().join(" ").ends_with("WHERE loop_item_executions.loop_item_id = 'TEST-6' ORDER BY loop_item_executions.id DESC LIMIT 1"));
    assert!(
        queries[1].sql.ends_with(
            "WHERE loop_items.id IN ('TEST-6') AND loop_items.resource_type IN ('task')"
        )
    );
}

#[tokio::test]
async fn assignment_projection_reads_the_previous_user_before_execution_and_badges() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let project = ProjectRow {
        id: "42".into(),
        public_id: None,
        project_key: Some("TEST".into()),
        name: None,
        description: None,
        status: "active".into(),
        version: 1,
        created_at: None,
        updated_at: None,
        metadata: None,
    };
    let issue: PageIssue = serde_json::from_value(serde_json::json!({
        "iid": 7,
        "labels": ["wegent:creator:5:author", "wegent:assignee:user:9", "wegent:security:related"]
    }))
    .unwrap();
    let response =
        selected_issue_response_on(&mut &mysql, &project, "Developer", 5, "author", &issue)
            .await
            .unwrap()
            .into_loop_items();
    assert!(response.can_view_detail && response.can_edit);
    assert_eq!(response.assignee_user_id, Some(9));
    let queries = mysql.queries();
    assert_eq!(queries.len(), 3);
    assert!(
        queries[0]
            .sql
            .contains("users.user_name AS users_user_name")
    );
    assert!(
        queries[0]
            .sql
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .ends_with("FROM users WHERE users.id = 9")
    );
    assert!(queries[1].sql.contains("loop_item_executions.status"));
    assert!(queries[2].sql.starts_with(
        "SELECT loop_items.id AS loop_items_id, loop_items.metadata AS loop_items_metadata"
    ));
}

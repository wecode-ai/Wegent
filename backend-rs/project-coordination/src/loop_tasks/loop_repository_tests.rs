//! Shape guards for the loop-item repository reads.
//!
//! Extracted from [`super`] to keep the module within the file-size bound.

use super::*;
use crate::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;

#[tokio::test]
async fn independent_issue_with_null_project_uses_the_personal_scope() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value::*};
    let database = MysqlRows::start_results(|_| {
        let row = vec![
            ("loop_items_id", Text("shared".into())),
            ("loop_items_cloud_project_id", Null),
            ("loop_items_parent_id", Null),
            ("loop_items_title", Null),
            ("loop_items_description", Null),
            ("loop_items_sequence_number", Null),
            ("loop_items_status", Null),
            ("loop_items_priority", Null),
            ("loop_items_start_at", Null),
            ("loop_items_due_at", Null),
            ("loop_items_sort_order", I64(0)),
            ("loop_items_created_by_user_id", Null),
            ("loop_items_assignee_user_id", Null),
            ("loop_items_assignee_agent_id", Null),
            ("loop_items_assignee_team_id", Null),
            ("loop_items_current_delivery_id", Null),
            ("loop_items_version", I64(1)),
            ("loop_items_created_at", Null),
            ("loop_items_updated_at", Null),
            ("loop_items_completed_at", Null),
            ("loop_items_metadata", Null),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let item = LoopItemRepository::new(&database.mysql)
        .get_task_item_full("shared")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(item.id, "shared");
    assert!(item.cloud_project_id.is_empty());
}

#[tokio::test]
async fn issue_task_bindings_are_scoped_to_the_requesting_owner() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    LoopItemRepository::new(&mysql)
        .list_task_bindings("ISSUE-1", 86)
        .await
        .unwrap();
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 2);
    assert!(
        queries[0]
            .sql
            .contains("loop_items.loop_item_id = ? AND loop_items.task_user_id = ?")
    );
}

#[test]
fn splits_external_item_ids() {
    assert_eq!(
        split_external_item_id("WEWORKC2FA61-507"),
        Some(("WEWORKC2FA61", 507))
    );
    assert_eq!(split_external_item_id("plain"), None);
    assert_eq!(split_external_item_id("KEY-abc"), None);
    assert_eq!(split_external_item_id("-507"), None);
}

fn normalize(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[tokio::test]
async fn related_issue_uses_the_current_collaborator_table_and_escaped_item_id() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    assert!(
        !LoopItemRepository::new(&mysql)
            .is_related_item("EXAMPLE-'quoted", 86)
            .await
            .unwrap()
    );
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 0);
    let sql = &queries[0].sql;
    assert!(sql.contains(r"WHERE loop_items.id = 'EXAMPLE-\'quoted'"));
    assert!(!sql.contains("loop_item_collaborators"));
    for kind in ["execution", "collaborator", "chat_agent"] {
        assert!(sql.contains(&format!("loop_items.resource_type IN ('{kind}')")));
    }
    assert!(sql.contains("loop_items.user_id = 86"));
    assert!(sql.contains("loop_items.unlinked_at IS NULL"));
}

/// Recording 20261129151801, dependency 96673: `detail_values`'s related read
/// inlines the project, parent, and item ids and filters the task rows in
/// `created_at, id` order.
#[tokio::test]
async fn detail_related_read_renders_the_source_statement() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let mut item = TaskItemFullRow {
        id: "WEWORK2D8526-252".to_string(),
        cloud_project_id: "2753648597973755964".to_string(),
        parent_id: Some(String::new()),
        title: None,
        description: None,
        sequence_number: None,
        status: None,
        priority: None,
        start_at: None,
        due_at: None,
        sort_order: 0,
        created_by_user_id: None,
        assignee_user_id: None,
        assignee_agent_id: None,
        assignee_team_id: None,
        current_delivery_id: None,
        version: 0,
        created_at: None,
        updated_at: None,
        completed_at: None,
        metadata: None,
    };
    let rows = LoopItemRepository::new(&mysql)
        .related_task_items(&item, false)
        .await
        .expect("captured");
    assert!(rows.is_empty());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 0);
    let sql = normalize(&queries[0].sql);
    assert!(sql.contains("loop_items.cloud_project_id = '2753648597973755964'"));
    assert!(sql.contains("(loop_items.parent_id = 'WEWORK2D8526-252' OR loop_items.id = '')"));
    assert!(sql.contains("loop_items.resource_type IN ('task')"));
    assert!(sql.ends_with("ORDER BY loop_items.created_at, loop_items.id"));

    // A root issue whose stored parent is NULL renders the `IS NULL` branch.
    item.parent_id = None;
    LoopItemRepository::new(&mysql)
        .related_task_items(&item, false)
        .await
        .expect("captured");
    let queries = mysql.queries();
    assert!(queries[1].sql.contains("loop_items.id IS NULL"));
}

/// `_find_project` selects the full labeled `loop_items` projection (the
/// `db.query(CloudProject)` rendering), not a narrowed column list, and inlines
/// the project key as the source's text `COM_QUERY` does.
#[tokio::test]
async fn find_external_project_uses_the_labeled_projection() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let repository = LoopItemRepository::new(&mysql);
    let project = repository
        .find_external_project("WEWORKBU7D045F-5")
        .await
        .expect("captured");
    assert!(project.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(
        queries[0].sql,
        normalize(&format!(
            "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} FROM loop_items \
             WHERE loop_items.project_key = 'WEWORKBU7D045F' \
             AND loop_items.resource_type IN ('project') LIMIT 1"
        ))
    );
    assert!(!queries[0].sql.contains('?'), "text protocol has no binds");
}

/// `_get_item_row` (recording `20261129211129`, seq 3027) inlines the item id
/// as the source's text `COM_QUERY` does; a bound id emits `COM_STMT_PREPARE`.
#[tokio::test]
async fn get_task_item_entity_inlines_the_item_id() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let item = entities::get_task_item_entity_on(&mut &mysql, "WEGENTF6A670-261")
        .await
        .expect("captured");
    assert!(item.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 0);
    assert!(
        queries[0]
            .sql
            .contains("WHERE loop_items.id = 'WEGENTF6A670-261'")
    );
    assert!(!queries[0].sql.contains('?'), "text protocol has no binds");
}

/// The full labeled projection must carry every mapped `loop_items` column so
/// the prepared statement matches the recorded `db.query(...)` exchange.
/// `start_at` sits between `priority` and `due_at`; dropping it makes the
/// Replay dependency matcher reject the statement.
#[test]
fn cloud_context_projection_carries_start_at() {
    assert!(CLOUD_CONTEXT_COLUMNS.contains(
        "loop_items.priority AS loop_items_priority, loop_items.start_at AS loop_items_start_at, loop_items.due_at AS loop_items_due_at"
    ));
}

#[tokio::test]
async fn assignment_history_uses_the_recorded_projection_and_hints_only_batched_reads() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let repository = LoopItemRepository::new(&mysql);
    let ids = ["ISSUE-1".to_owned(), "ISSUE-2".to_owned()];
    repository.list_item_comments(&ids[0]).await.unwrap();
    repository
        .list_assignment_comments_for_items(&ids)
        .await
        .unwrap();

    let queries = mysql.queries();
    assert_eq!(queries.len(), 2);
    let projection = "loop_items.id AS loop_items_id, \
        loop_items.resource_type AS loop_items_resource_type, \
        loop_items.loop_item_id AS loop_items_loop_item_id, \
        loop_items.description AS loop_items_description, \
        loop_items.created_by_user_id AS loop_items_created_by_user_id, \
        loop_items.metadata AS loop_items_metadata, \
        loop_items.created_at AS loop_items_created_at, \
        loop_items.updated_at AS loop_items_updated_at";
    let filter = "AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
        ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
        AND CASE JSON_EXTRACT(loop_items.metadata, '$.\\\"event_type\\\"') WHEN 'null' THEN NULL \
        ELSE JSON_UNQUOTE(JSON_EXTRACT(loop_items.metadata, '$.\\\"event_type\\\"')) END = 'assignment' \
        AND loop_items.resource_type IN ('comment') ORDER BY loop_items.created_at, loop_items.id";
    for (query, hint, items) in [
        (&queries[0], "", "'ISSUE-1'"),
        (
            &queries[1],
            "/*+ JOIN_INDEX(loop_items ix_loop_items_loop_item_id) */ ",
            "'ISSUE-1', 'ISSUE-2'",
        ),
    ] {
        assert_eq!(query.args, 0);
        assert_eq!(
            normalize(&query.sql),
            format!(
                "SELECT {hint}{projection} FROM loop_items WHERE loop_items.loop_item_id IN ({items}) {filter}"
            ),
        );
    }
}

#[tokio::test]
async fn assignment_activities_are_scoped_to_project_and_issue_newest_first() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let activities = LoopItemRepository::new(&mysql)
        .item_activity_metadata("41", "EXAMPLE-10")
        .await
        .expect("captured");
    assert!(activities.is_empty());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    assert_eq!(queries[0].args, 2);
    assert!(
        queries[0]
            .sql
            .contains("project_chat_messages.project_id = ?")
    );
    assert!(queries[0].sql.contains("project_chat_messages.task_id = ?"));
    assert!(queries[0].sql.ends_with(
        "ORDER BY project_chat_messages.created_at DESC, project_chat_messages.id DESC"
    ));
}

#[test]
fn cloud_context_binds_owner_aliases_and_task_without_interpolating_values() {
    let aliases = ["electron-app".to_owned(), "app-record-7".to_owned()];
    let (sql, args) = cloud_context_binding_statement(19, &aliases, "task-'quoted");
    assert!(sql.contains("loop_items.task_user_id = ?"));
    assert!(sql.contains("loop_items.device_id IN (?, ?)"));
    assert!(sql.contains("loop_items.task_id = ?"));
    assert!(sql.contains("loop_items.deleted_at IS NULL"));
    assert!(sql.contains("loop_items.unlinked_at IS NULL"));
    assert!(sql.contains("loop_items.resource_type IN ('execution')"));
    assert!(sql.contains(
        "ORDER BY loop_items.sort_order DESC, loop_items.linked_at DESC, loop_items.id DESC"
    ));
    assert!(!sql.contains("task-'quoted"));
    assert!(matches!(args.as_slice(), [
        StatementArg::Int(19), StatementArg::Str(first),
        StatementArg::Str(second), StatementArg::Str(task),
    ] if first == "electron-app" && second == "app-record-7" && task == "task-'quoted"));
}

#[tokio::test]
async fn missing_cloud_context_uses_scoped_alias_lookup_and_returns_none() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let binding = LoopItemRepository::new(&mysql)
        .find_cloud_context_binding(19, "electron-app", "task-1")
        .await
        .unwrap();
    assert!(binding.is_none());
    let queries = mysql.queries();
    assert_eq!(queries.len(), 2);
    // The owned-device listing inlines the owner id as one text `COM_QUERY`.
    assert_eq!(queries[0].args, 0);
    assert!(queries[0].sql.contains("kinds.user_id = 19"));
    assert!(queries[0].sql.contains("kinds.kind = 'Device'"));
    assert_eq!(queries[1].args, 3);
    assert!(queries[1].sql.contains("loop_items.device_id IN (?)"));
}

#[test]
fn role_hierarchy() {
    assert!(has_permission("Owner", "RestrictedAnalyst"));
    assert!(has_permission("Maintainer", "Reporter"));
    assert!(!has_permission("Reporter", "Developer"));
    assert!(!has_permission("Unknown", "Reporter"));
    // `BaseRole` orders Viewer above RestrictedAnalyst; the Viewer gate admits
    // a Viewer and rejects a RestrictedAnalyst.
    assert!(has_permission("Viewer", "Viewer"));
    assert!(has_permission("Owner", "Viewer"));
    assert!(!has_permission("RestrictedAnalyst", "Viewer"));
}

#[test]
fn workflow_node_id_reads_metadata() {
    let binding = |metadata: Value| BindingRow {
        id: "1".to_string(),
        cloud_project_id: Some("2".to_string()),
        loop_item_id: Some("3".to_string()),
        task_user_id: 1,
        device_id: Some("d".to_string()),
        task_id: "t".to_string(),
        task_title: None,
        backend_task_id: Some(0),
        linked_by_user_id: 1,
        linked_at: None,
        unlinked_at: None,
        metadata: Some(Json(metadata.into())),
    };
    assert_eq!(
        binding(serde_json::json!({"workflow_node_id": "node-1"})).workflow_node_id(),
        Some("node-1".to_string())
    );
    assert_eq!(
        binding(serde_json::json!({"workflow_node_id": ""})).workflow_node_id(),
        None
    );
    assert_eq!(binding(serde_json::json!({})).workflow_node_id(), None);
}

/// SQLAlchemy applies each model's discriminator to the single-table subqueries.
#[tokio::test]
async fn related_item_probe_uses_current_schema_and_all_five_permission_branches() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let related = LoopItemRepository::new(&mysql)
        .is_related_item("item-'quoted", 17)
        .await
        .expect("captured");
    assert!(!related);
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    let query = &queries[0];
    assert_eq!(query.args, 0);
    assert!(!query.sql.contains("loop_item_collaborators"));
    assert_eq!(query.sql.matches("FROM loop_items").count(), 4);
    for expected in [
        r"WHERE loop_items.id = 'item-\'quoted' AND (loop_items.created_by_user_id = 17",
        "OR loop_items.assignee_user_id = 17",
        "WHERE loop_items.task_user_id = 17 AND (loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('execution')",
        "WHERE loop_items.user_id = 17 AND loop_items.resource_type IN ('collaborator')",
        "WHERE loop_items.created_by_user_id = 17 AND loop_items.status = 'active' AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('chat_agent')",
        "AND loop_items.resource_type IN ('task') LIMIT 1",
    ] {
        assert!(
            query.sql.contains(expected),
            "missing permission scope: {expected}"
        );
    }
}

#[tokio::test]
async fn latest_executions_selects_only_summary_columns() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    LoopItemRepository::new(&mysql)
        .latest_executions_for_items(&[
            "WEGENTF6A670-343".to_string(),
            "share-159-06121ad1b7354820a94f1c4984fe9e37".to_string(),
        ])
        .await
        .expect("captured");
    let queries = mysql.queries();
    assert_eq!(queries.len(), 1);
    let sql = &queries[0].sql;
    let fields = "id,loop_item_id,agent_id,team_id,status,observed_state,sync_state,attempt_no,last_event_seq,queued_at,started_at,completed_at,lease_expires_at,heartbeat_at,error_message,execution_note,approval_status,approved_by_user_id,approved_at,rejected_reason,runtime_device_id,runtime_task_id,execution_payload,updated_at";
    let projection = fields
        .split(',')
        .map(|field| format!("loop_item_executions.{field} AS loop_item_executions_{field}"))
        .collect::<Vec<_>>()
        .join(", ");
    assert_eq!(
        sql.split_once(" FROM ").unwrap().0,
        format!("SELECT {projection}")
    );
    assert!(
        sql.contains(
            "WHERE loop_item_executions.loop_item_id IN ('WEGENTF6A670-343', \
             'share-159-06121ad1b7354820a94f1c4984fe9e37') GROUP BY \
             loop_item_executions.loop_item_id"
        ),
        "item ids render as quoted literals in input order: {sql}"
    );
}

#[tokio::test]
async fn messages_render_the_recorded_cpython_set_order() {
    // Recording 20261204032859, admission 79715: the page order of the
    // message-bearing items inserts these `(task_id, message_id)` pairs into
    // the Source's `set`, and both `set[str]` projections render their slot
    // order as the two `IN (...)` lists below.
    let pairs = [
        (
            "WEWORK116DFF-59".to_string(),
            "a026651d-722b-4125-8cd4-b9ab9139448e".to_string(),
        ),
        (
            "WEWORK116DFF-60".to_string(),
            "bd9876d0-183c-45b6-9f80-351213877af6".to_string(),
        ),
        (
            "WEWORK116DFF-58".to_string(),
            "703290a5-46bc-4bf5-a802-95d640365223".to_string(),
        ),
        (
            "WEWORK116DFF-56".to_string(),
            "5af985dc-b924-4b56-8827-c58df5ac71bc".to_string(),
        ),
        (
            "WEWORK116DFF-55".to_string(),
            "6dfee3cf-625b-4de5-a58d-8fab8b16a056".to_string(),
        ),
        (
            "WEWORK116DFF-57".to_string(),
            "3425c9d4-1d10-46c6-ae73-636693b9b4dc".to_string(),
        ),
        (
            "WEWORK116DFF-65".to_string(),
            "7ec7587d-76b3-4c10-a11b-3af3908a3b67".to_string(),
        ),
        (
            "WEWORK116DFF-46".to_string(),
            "159ef98a-cf9d-4c7b-9003-7f0f0c35f4b7".to_string(),
        ),
        (
            "WEWORK116DFF-63".to_string(),
            "cd77a126-b392-46cc-afdc-e80c9cc13689".to_string(),
        ),
        (
            "WEWORK116DFF-64".to_string(),
            "6a9e3abf-7334-4580-98e9-803e16a97f53".to_string(),
        ),
        (
            "WEWORK116DFF-61".to_string(),
            "dffe0931-63e3-4708-bb3d-c2a11dd0c36b".to_string(),
        ),
        (
            "WEWORK116DFF-62".to_string(),
            "632c799e-44b1-468c-8b3f-5154a3b669df".to_string(),
        ),
        (
            "WEWORK116DFF-45".to_string(),
            "56758d1b-c149-4a28-aa37-1eb5b0f62882".to_string(),
        ),
        (
            "WEWORK116DFF-43".to_string(),
            "aaa935a6-326e-4e81-9c7e-80faf120319b".to_string(),
        ),
        (
            "WEWORK116DFF-25".to_string(),
            "cf3e7a4c-0657-4315-8959-064763b03e0e".to_string(),
        ),
        (
            "WEWORK116DFF-37".to_string(),
            "3f7667f8-bc60-49d6-bef6-e5e51ae430d8".to_string(),
        ),
        (
            "WEWORK116DFF-38".to_string(),
            "e672e05a-5263-40df-bb73-65353e598d93".to_string(),
        ),
        (
            "WEWORK116DFF-34".to_string(),
            "36eb6170-d7f0-4347-823c-cac75d879cc3".to_string(),
        ),
        (
            "WEWORK116DFF-49".to_string(),
            "362a5f39-0d84-477a-8bba-060d7d329acd".to_string(),
        ),
        (
            "WEWORK116DFF-32".to_string(),
            "dca19d5f-f27e-43b7-a90b-eaee36263ebd".to_string(),
        ),
        (
            "WEWORK116DFF-29".to_string(),
            "5fe3354f-2a43-4128-967b-0aab49ef3990".to_string(),
        ),
        (
            "WEWORK116DFF-27".to_string(),
            "c4e7f94f-188d-4d2d-8ea3-45ed35c4b2ca".to_string(),
        ),
        (
            "WEWORK116DFF-30".to_string(),
            "f85268ad-dc30-448c-9ceb-25dc8510b9e6".to_string(),
        ),
        (
            "WEWORK116DFF-23".to_string(),
            "c4ed473b-28a3-468f-883c-07b4d5615596".to_string(),
        ),
        (
            "WEWORK116DFF-3".to_string(),
            "9471e58a-7a28-4c02-b4f3-78577bd09076".to_string(),
        ),
        (
            "WEWORK116DFF-19".to_string(),
            "e12a0cac-7841-48a6-bb82-653061830a75".to_string(),
        ),
        (
            "WEWORK116DFF-22".to_string(),
            "787d44aa-eaaa-47f8-a55d-d6116e40f628".to_string(),
        ),
        (
            "WEWORK116DFF-21".to_string(),
            "095756ea-f4b1-4434-8908-e2e5e8b3b2af".to_string(),
        ),
        (
            "WEWORK116DFF-20".to_string(),
            "4d9cfb97-6502-44ef-b0f3-9f5c1db847d7".to_string(),
        ),
        (
            "WEWORK116DFF-8".to_string(),
            "648c6550-7882-47a9-b2ac-eb03967ba90c".to_string(),
        ),
        (
            "WEWORK116DFF-7".to_string(),
            "a4384a22-f9fd-4f64-8048-b23ad1637a0f".to_string(),
        ),
        (
            "WEWORK116DFF-6".to_string(),
            "ccfe0e99-d980-4132-837e-4a23c9e28d5e".to_string(),
        ),
        (
            "WEWORK116DFF-5".to_string(),
            "c4e4fe24-d07b-4b6f-9604-129d84eb78c6".to_string(),
        ),
        (
            "WEWORK116DFF-4".to_string(),
            "98b8814e-8c04-4091-9929-f64d8316dbe0".to_string(),
        ),
    ];
    let expected_tasks = "'WEWORK116DFF-30', 'WEWORK116DFF-63', 'WEWORK116DFF-38', 'WEWORK116DFF-8', 'WEWORK116DFF-65', 'WEWORK116DFF-4', 'WEWORK116DFF-25', 'WEWORK116DFF-61', 'WEWORK116DFF-32', 'WEWORK116DFF-58', 'WEWORK116DFF-46', 'WEWORK116DFF-55', 'WEWORK116DFF-20', 'WEWORK116DFF-59', 'WEWORK116DFF-6', 'WEWORK116DFF-56', 'WEWORK116DFF-27', 'WEWORK116DFF-34', 'WEWORK116DFF-29', 'WEWORK116DFF-22', 'WEWORK116DFF-43', 'WEWORK116DFF-64', 'WEWORK116DFF-5', 'WEWORK116DFF-19', 'WEWORK116DFF-23', 'WEWORK116DFF-60', 'WEWORK116DFF-7', 'WEWORK116DFF-3', 'WEWORK116DFF-37', 'WEWORK116DFF-45', 'WEWORK116DFF-57', 'WEWORK116DFF-62', 'WEWORK116DFF-21', 'WEWORK116DFF-49'";
    let expected_messages = "'632c799e-44b1-468c-8b3f-5154a3b669df', 'c4e7f94f-188d-4d2d-8ea3-45ed35c4b2ca', 'bd9876d0-183c-45b6-9f80-351213877af6', 'aaa935a6-326e-4e81-9c7e-80faf120319b', 'e12a0cac-7841-48a6-bb82-653061830a75', '4d9cfb97-6502-44ef-b0f3-9f5c1db847d7', '362a5f39-0d84-477a-8bba-060d7d329acd', '3f7667f8-bc60-49d6-bef6-e5e51ae430d8', 'dca19d5f-f27e-43b7-a90b-eaee36263ebd', 'cf3e7a4c-0657-4315-8959-064763b03e0e', '5af985dc-b924-4b56-8827-c58df5ac71bc', '5fe3354f-2a43-4128-967b-0aab49ef3990', '9471e58a-7a28-4c02-b4f3-78577bd09076', '159ef98a-cf9d-4c7b-9003-7f0f0c35f4b7', 'a4384a22-f9fd-4f64-8048-b23ad1637a0f', '095756ea-f4b1-4434-8908-e2e5e8b3b2af', '7ec7587d-76b3-4c10-a11b-3af3908a3b67', '703290a5-46bc-4bf5-a802-95d640365223', '787d44aa-eaaa-47f8-a55d-d6116e40f628', 'f85268ad-dc30-448c-9ceb-25dc8510b9e6', 'c4ed473b-28a3-468f-883c-07b4d5615596', 'ccfe0e99-d980-4132-837e-4a23c9e28d5e', '56758d1b-c149-4a28-aa37-1eb5b0f62882', 'cd77a126-b392-46cc-afdc-e80c9cc13689', 'a026651d-722b-4125-8cd4-b9ab9139448e', '6a9e3abf-7334-4580-98e9-803e16a97f53', 'e672e05a-5263-40df-bb73-65353e598d93', '6dfee3cf-625b-4de5-a58d-8fab8b16a056', '3425c9d4-1d10-46c6-ae73-636693b9b4dc', 'dffe0931-63e3-4708-bb3d-c2a11dd0c36b', '36eb6170-d7f0-4347-823c-cac75d879cc3', '648c6550-7882-47a9-b2ac-eb03967ba90c', '98b8814e-8c04-4091-9929-f64d8316dbe0', 'c4e4fe24-d07b-4b6f-9604-129d84eb78c6'";
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    LoopItemRepository::new(&mysql)
        .messages_for_items(&pairs)
        .await
        .expect("captured");
    let sql = normalize(&mysql.queries()[0].sql);
    assert_eq!(
        sql.split_once(" FROM ").unwrap().0,
        "SELECT project_chat_messages.task_id AS project_chat_messages_task_id, \
         project_chat_messages.message_id AS project_chat_messages_message_id, \
         project_chat_messages.status AS project_chat_messages_status, \
         project_chat_messages.content AS project_chat_messages_content, \
         project_chat_messages.updated_at AS project_chat_messages_updated_at"
    );
    assert!(sql.contains(&format!(
        "project_chat_messages.task_id IN ({expected_tasks})"
    )));
    assert!(sql.contains(&format!(
        "project_chat_messages.message_id IN ({expected_messages})"
    )));
}

#[test]
fn coordination_reads_only_state_and_metadata() {
    assert_eq!(
        normalize(&coordination_statement("key")),
        "SELECT project_chat_messages.status AS project_chat_messages_status, \
        project_chat_messages.metadata AS project_chat_messages_metadata FROM project_chat_messages WHERE project_chat_messages.message_id = 'key'"
    );
}

#[tokio::test]
async fn detail_entity_reads() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let repo = LoopItemRepository::new(&mysql);
    let ids = ["ISSUE-1".to_owned()];
    async {
        crate::cloud_projects::members::workspace_kind(&mysql, Some(123))
            .await
            .unwrap();
        crate::cloud_projects::members::approved_membership(&mysql, "CloudProject", 456, 87)
            .await
            .unwrap();
        repo.latest_executions_for_items(&ids).await.unwrap();
        repo.list_user_names(&[87]).await.unwrap();
        repo.list_assignment_comments_for_items(&ids).await.unwrap();
    }
    .await;
    let queries = mysql.queries();
    assert_eq!(queries.len(), 5);
    for (query, columns) in queries.iter().zip([5, 2, 24, 2, 8]) {
        let projection = query.sql.split("FROM").next().unwrap();
        assert_eq!(projection.matches(" AS ").count(), columns);
    }
}

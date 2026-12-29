// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Sql};
use jsonwebtoken::{EncodingKey, Header, encode};

fn request() -> Value {
    json!({"operation_key":"close-one","items":[{"request_id":"first","target":{"space":{"project_store":"backend","space_id":"42"},"item_id":"example"},"expected_version":3,"patch":{"status":"completed"}}]})
}

#[test]
fn canonical_identity_matches_python_and_rejects_duplicate_requests() {
    assert_eq!(
        receipt::digest(json!(["測试",{"b":1,"a":"ok"}])),
        "1ec9b62eb33d7fefaada6b3ddbafea65470777047e48e85f84c326dc04a48db5"
    );
    let mut raw = request();
    assert!(Arguments::parse(NAME, &raw).is_ok());
    let item = raw["items"][0].clone();
    raw["items"].as_array_mut().unwrap().push(item);
    assert_eq!(
        Arguments::parse(NAME, &raw).err(),
        Some("request_id must be unique within a batch")
    );
    let schema = listing();
    assert!(schema["tools"].as_array().unwrap().iter().any(|v|v["name"]==NAME&&v["inputSchema"]["properties"]["items"]["maxItems"]==50));
}

#[tokio::test]
async fn duplicate_requests_read_the_previous_receipt_without_reapplying() {
    let raw = request();
    let owner = receipt::digest(json!([7, null, {}]));
    let payload = receipt::digest(json!([NAME, raw]));
    let metadata = json!({"owner":owner,"payload":payload,"expires_at":"2099-01-01T00:00:00+00:00","results":[{"request_id":"first","state":"failed","committed":false}]});
    let db = MysqlRows::start_results(move |sql| {
        if sql.contains("FROM users") {
            return super::super::tests::fixture(sql);
        }
        if sql.contains("loop_items.created_at <") {
            return (vec![("loop_items_id", Sql::Null)], vec![]);
        }
        assert!(sql.contains("WHERE loop_items.id = "));
        let row = vec![
            ("loop_items_kind", Sql::Text("board_operation".into())),
            ("loop_items_created_by_user_id", Sql::I32(7)),
            ("loop_items_status", Sql::Text("completed".into())),
            ("loop_items_metadata", Sql::Text(metadata.to_string())),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let jwt = encode(
        &Header::default(),
        &json!({"sub":"alice","exp":chrono::Utc::now().timestamp()+600}),
        &EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let auth = format!("Bearer {jwt}");
    let tool = |args: &Value| parse_tool(Some(&json!({"name":NAME,"arguments":args}))).unwrap();
    let response = call(&state, Some(&auth), tool(&raw)).await.unwrap();
    assert_eq!(
        response["counts"],
        json!({"total":1,"succeeded":0,"failed":1,"not_executed":0,"unknown":0})
    );
    for args in [
        json!({"operation_key":raw["operation_key"]}),
        json!({"operation_id":response["operation_id"]}),
    ] {
        let lookup = || parse_tool(Some(&json!({"name":READ,"arguments":args}))).unwrap();
        assert_eq!(call(&state, None, lookup()).await.unwrap_err(), AUTH);
        assert_eq!(call(&state, Some(&auth), lookup()).await.unwrap(), response);
    }
    let assign = parse_tool(Some(&json!({"name":ASSIGN_NAME,"arguments":assignment()}))).unwrap();
    let conflict = call(&state, Some(&auth), assign).await.unwrap();
    assert_eq!(conflict["error"]["code"], "idempotency_conflict");
    let mut changed = raw;
    changed["items"][0]["expected_version"] = json!(4);
    let conflict = call(&state, Some(&auth), tool(&changed)).await.unwrap();
    assert_eq!(conflict["error"]["code"], "idempotency_conflict");
    assert!(!db.requests().iter().any(|q| q.sql.starts_with("UPDATE ")
        || q.sql.starts_with("INSERT ")
        || q.sql.contains("FOR UPDATE")));
}

fn assignment() -> Value {
    let mut raw = request();
    raw["items"][0].as_object_mut().unwrap().remove("patch");
    raw["items"][0]["assignee"] = json!({"type":"user","id":"8"});
    raw
}

#[test]
fn assignments_have_their_own_schema_and_strict_change_fields() {
    let schema = listing();
    let tools = schema["tools"].as_array().unwrap();
    let tool = tools.iter().find(|t| t["name"] == ASSIGN_NAME).unwrap();
    assert_eq!(tool["inputSchema"]["properties"]["items"]["maxItems"], 50);
    assert!(matches!(
        parse_tool(Some(&json!({"name":ASSIGN_NAME,"arguments":assignment()}))),
        Ok(BoardTool::BatchAssignBoardItems(_))
    ));
    assert!(Arguments::parse(NAME, &assignment()).is_err());
    assert!(Arguments::parse(ASSIGN_NAME, &request()).is_err());
    for kind in ["agent", "user", "team", "group"] {
        let mut raw = assignment();
        raw["items"][0]["assignee"]["type"] = json!(kind);
        raw["items"][0]["notify_assignee"] = json!(false);
        assert!(Arguments::parse(ASSIGN_NAME, &raw).is_ok());
    }
    for invalid in [
        json!({"type":"robot","id":"1"}),
        json!({"type":"user","id":""}),
        json!({"type":"user","id":"1","other":true}),
    ] {
        let mut raw = assignment();
        raw["items"][0]["assignee"] = invalid;
        assert!(Arguments::parse(ASSIGN_NAME, &raw).is_err());
    }
    for (key, value) in [
        ("patch", json!({})),
        ("expected_version", json!(0)),
        ("notify_assignee", Value::Null),
    ] {
        let mut raw = assignment();
        raw["items"][0][key] = value;
        assert!(Arguments::parse(ASSIGN_NAME, &raw).is_err());
    }
}

#[tokio::test]
async fn assignment_preview_checks_scope_without_claiming_or_writing() {
    let db = MysqlRows::start_results(super::super::tests::fixture).await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let jwt = encode(
        &Header::default(),
        &json!({"sub":"alice","exp":chrono::Utc::now().timestamp()+600}),
        &EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let mut raw = assignment();
    raw["preview"] = json!(true);
    raw["items"][0]["target"]["space"] =
        json!({"project_store":"local","device_id":"dev","space_id":"42"});
    let tool = parse_tool(Some(&json!({"name":ASSIGN_NAME,"arguments":raw}))).unwrap();
    let result = call(&state, Some(&format!("Bearer {jwt}")), tool)
        .await
        .unwrap();
    assert_eq!(result["preview"], true);
    assert_eq!(result["results"][0]["committed"], false);
    assert_eq!(
        result["results"][0]["error"]["code"],
        "unsupported_operation"
    );
    assert!(!db.queries().iter().any(|q| q.contains("loop_items")));
}

/// Exercise the permission, version and row lock checks through the same SDK
/// used by a live board write. The receipt transaction is rolled back on
/// purpose so this test never dispatches a notification.
#[tokio::test]
async fn human_assignment_checks_version_then_stages_the_inbox_in_one_transaction() {
    use crate::issue_write_schema::LoopNodeSchema;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let updated = AtomicBool::new(false);
    let db = MysqlRows::start_results_with_text_updates(move |sql| {
        if sql.starts_with("UPDATE ") {
            if sql.contains("SET assignee_user_id=8") {
                updated.store(true, Ordering::Relaxed);
            }
            return (vec![], vec![]);
        }
        let row = if sql.starts_with("SHOW CREATE TABLE") {
            vec![
                ("Table", Sql::Text("loop_items".into())),
                (
                    "Create Table",
                    Sql::Text(
                        "CREATE TABLE loop_items (\n `assignee_team_id` int NOT NULL\n)".into(),
                    ),
                ),
            ]
        } else if sql.starts_with(
            "SELECT loop_items.id AS loop_items_id FROM loop_items WHERE loop_items.id",
        ) {
            vec![("loop_items_id", Sql::Text("example".into()))]
        } else if sql.starts_with("SELECT users.id AS users_id FROM users WHERE users.id = 8 LIMIT")
        {
            vec![("users_id", Sql::I32(8))]
        } else if sql.starts_with("WITH ")
            || sql.contains(" AS anon_1, loop_items.id AS loop_items_id")
        {
            let (mut row, _) = super::super::tests::fixture(sql);
            for (name, value) in &mut row {
                if *name == "anon_3_priority" {
                    *value = Sql::I64(2);
                }
            }
            row
        } else if sql.starts_with("SELECT user_name, preferences FROM users") {
            assert!(sql.contains("is_active IS true"));
            vec![
                ("user_name", Sql::Text("alice".into())),
                ("preferences", Sql::Null),
            ]
        } else if sql.contains("FROM users")
            || sql.contains("FROM kinds")
            || sql.contains("FROM resource_members")
        {
            let (mut row, _) = super::super::tests::fixture(sql);
            for (name, value) in &mut row {
                match *name {
                    "users_id" if sql.contains("users.id = 8") => *value = Sql::I32(8),
                    "resource_members_role" => *value = Sql::Text("Developer".into()),
                    _ => {}
                }
            }
            row
        } else if sql.contains("FROM loop_items") && sql.contains("WHERE loop_items.id = 'example'")
        {
            let assigned = updated.load(Ordering::Relaxed);
            let mut row = vec![
                ("loop_items_id", Sql::Text("example".into())),
                ("loop_items_name", Sql::Null),
                ("loop_items_title", Sql::Text("Task".into())),
                ("loop_items_cloud_project_id", Sql::Text("42".into())),
                ("loop_items_version", Sql::I64(if assigned { 4 } else { 3 })),
                ("loop_items_created_by_user_id", Sql::I32(7)),
                (
                    "loop_items_assignee_user_id",
                    if assigned { Sql::I32(8) } else { Sql::Null },
                ),
                ("loop_items_status", Sql::Text("pending".into())),
                ("loop_items_sort_order", Sql::I64(0)),
                ("loop_items_created_at", Sql::DateTime),
                ("loop_items_updated_at", Sql::DateTime),
                ("loop_items_metadata", Sql::Text("{}".into())),
            ];
            for name in [
                "loop_items_parent_id",
                "loop_items_description",
                "loop_items_sequence_number",
                "loop_items_priority",
                "loop_items_start_at",
                "loop_items_due_at",
                "loop_items_assignee_agent_id",
                "loop_items_assignee_team_id",
                "loop_items_current_delivery_id",
                "loop_items_completed_at",
            ] {
                row.push((name, Sql::Null));
            }
            if !sql.contains(" AS loop_items_id") {
                for (name, _) in &mut row {
                    *name = name.strip_prefix("loop_items_").unwrap();
                }
            }
            row
        } else if sql.contains("stand_in_issue_inbox") {
            vec![("loop_items_next_item_number", Sql::I64(1))]
        } else {
            return (vec![("id", Sql::Null)], vec![]);
        };
        (row.clone(), vec![row])
    })
    .await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let actor: UserRow = state
        .mysql
        .fetch_one("SELECT * FROM users WHERE users.id = 7", ())
        .await
        .unwrap();
    let context = Context::default();
    let caller = Caller {
        scan: state.queue_scan(),
        user_reader: &state.user_reader,
        actor: &actor,
        context: &context,
    };
    let raw = assignment();
    let mut args = Arguments::parse(ASSIGN_NAME, &raw).unwrap();
    let entry = &mut args.items[0];
    run(
        &state.mysql,
        async |tx| {
            let original = &raw["items"][0];
            let (preview, effects) =
                Box::pin(caller.apply(tx, entry, None, original, None)).await?;
            assert_eq!(preview["state"], "validated");
            assert!(effects.is_none());
            let schema = Arc::new(
                LoopNodeSchema::load(tx)
                    .await
                    .map_err(|_| FastApiError::internal())?,
            );
            if let Entry::Edit(edit) = entry {
                edit.expected_version = 2;
            }
            let error = Box::pin(caller.apply(tx, entry, None, original, Some(&schema)))
                .await
                .err()
                .unwrap();
            assert_eq!(error.status(), StatusCode::CONFLICT);
            if let Entry::Edit(edit) = entry {
                edit.expected_version = 3;
            }
            let (result, effects) =
                Box::pin(caller.apply(tx, entry, None, original, Some(&schema))).await?;
            assert_eq!(result["item_version"], 4);
            assert!(effects.is_some());
            Ok(Completion::Rollback(()))
        },
        FastApiError::internal,
    )
    .await
    .unwrap();
    let requests = db.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.sql.starts_with("SHOW CREATE TABLE"))
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.sql.contains("stand_in_issue_event"))
            .count(),
        1
    );
    assert!(
        requests
            .iter()
            .any(|r| r.sql.contains("SET next_item_number=2"))
    );
    assert!(!requests.iter().any(|r| r.sql == "COMMIT"));
}

#[tokio::test]
async fn batch_comment_source_is_checked_before_claiming_and_preview_never_writes() {
    let db = MysqlRows::start_results(super::super::tests::fixture).await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let jwt = encode(
        &Header::default(),
        &json!({"sub":"alice","exp":chrono::Utc::now().timestamp()+600}),
        &EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let auth = format!("Bearer {jwt}");
    let source = json!({"device_id":"device","task_id":null});
    let mut raw = json!({"operation_key":"post","items":[{"request_id":"first","target":{"space":{"project_store":"local","device_id":"device","space_id":"42"},"item_id":"abc"},"body":"hello"}]});
    let tool =
        |args: &Value| parse_tool(Some(&json!({"name":COMMENT_NAME,"arguments":args}))).unwrap();
    let result = call_with_source(
        &test_resources(&state),
        Some(&auth),
        tool(&raw),
        Some(source.clone()),
    )
    .await
    .unwrap();
    assert_eq!(result["error"]["code"], "invalid_request");
    raw["preview"] = json!(true);
    let result = call_with_source(
        &test_resources(&state),
        Some(&auth),
        tool(&raw),
        Some(source),
    )
    .await
    .unwrap();
    assert_eq!(
        result["results"][0]["error"]["code"],
        "unsupported_operation"
    );
    assert_eq!(result["results"][0]["committed"], false);
    assert!(
        !db.queries()
            .iter()
            .any(|q| q.contains("loop_items") || q.contains("project_chat_messages"))
    );
}

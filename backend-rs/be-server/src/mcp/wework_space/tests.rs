// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as Sql};
use jsonwebtoken::{EncodingKey, Header, encode};

#[test]
fn transport_advertises_and_dispatches_the_board_tools() {
    let request = RpcRequest {
        id: json!(7),
        method: "tools/list".into(),
        params: None,
    };
    let body: Value = serde_json::from_str(&dispatch(&request)).unwrap();
    let names: Vec<&str> = body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(names.len(), 45);
    assert_eq!(
        names.iter().collect::<std::collections::HashSet<_>>().len(),
        45
    );
    for name in &names {
        assert!(
            native_tool(name) || catalog::group(name).is_some(),
            "{name}"
        );
    }
    assert!(names.contains(&"get_board_operation"));
    for args in [json!({"operation_key":"k"}), json!({"operation_id":"id"})] {
        assert!(matches!(
            parse_tool(Some(
                &json!({"name":"get_board_operation","arguments":args})
            )),
            Ok(BoardTool::GetBoardOperation(_))
        ));
    }
    assert!(names.contains(&"add_space_member"));
    assert!(matches!(
        parse_tool(Some(
            &json!({"name":"add_space_member","arguments":{"space":{"project_store":"backend","space_id":"1"},"user_id":42}})
        )),
        Ok(BoardTool::AddSpaceMember {
            user_id: 42,
            role: None,
            ..
        })
    ));
    assert!(names.contains(&"list_space_members"), "{names:?}");
    assert!(matches!(
        parse_tool(Some(&json!({
            "name": "list_space_members",
            "arguments": {"space": {"project_store": "backend", "space_id": "1"}}
        }))),
        Ok(BoardTool::ListSpaceMembers { .. })
    ));
    assert!(parse_tool(Some(&json!({"name":"unregistered"}))).is_err());
    assert!(parse_tool(Some(&json!({"name":"describe_space_board","arguments":{}}))).is_err());
}

#[test]
fn task_context_rejects_cross_space_requests() {
    let ctx = Context::from_labels(
        &json!({"source":"project_automation","weworkSpaceProjectId":"42","weworkSpaceTaskId":"item","dispatchRole":"executor"}),
    );
    assert!(ctx.executor);
    assert_eq!(ctx.project_id(""), Ok(42));
    assert!(ctx.project_id("43").is_err());
    assert!(Context::default().project_id("").is_err());
}

#[test]
fn list_board_items_rejects_executor_dispatch() {
    let executor = Context::from_labels(
        &json!({"source":"project_automation","weworkSpaceProjectId":"42","weworkSpaceTaskId":"item","dispatchRole":"executor"}),
    );
    let denied = list_board_items_target(&executor, "42").unwrap_err();
    assert_eq!(denied["error"]["code"], "scope_violation");
    let manager = Context::from_labels(
        &json!({"source":"project_automation","weworkSpaceProjectId":"42","weworkSpaceTaskId":"item","dispatchRole":"manager"}),
    );
    assert_eq!(list_board_items_target(&manager, "42"), Ok(42));
}

#[test]
fn participation_and_visibility_are_independent_predicates() {
    let viewer = items_sql(8, 7, "Viewer", "open", true);
    assert!(viewer.contains("security_level"));
    assert!(viewer.ends_with("WHERE loop_items.user_id = 7 AND loop_items.resource_type IN ('collaborator')) AND loop_items.resource_type IN ('task') ORDER BY loop_items.sort_order, loop_items.updated_at DESC, loop_items.id"));
    let maintainer = items_sql(8, 7, "Maintainer", "open", false);
    assert!(!maintainer.contains("collaborator"));
    assert!(!maintainer.contains("security_level"));
}

pub(super) fn fixture(sql: &str) -> (Row, Vec<Row>) {
    let row = if sql.starts_with("WITH anon_")
        || sql.contains(" AS anon_1, loop_items.id AS loop_items_id")
    {
        vec![
            ("anon_1", Sql::I64(11)),
            ("anon_3_priority", Sql::I64(4)),
            ("loop_items_id", Sql::Text("42".into())),
            ("loop_items_public_id", Sql::Null),
            ("loop_items_project_key", Sql::Null),
            ("loop_items_name", Sql::Text("Example".into())),
            ("loop_items_description", Sql::Null),
            ("loop_items_created_by_user_id", Sql::I32(2)),
            ("loop_items_status", Sql::Text("active".into())),
            ("loop_items_version", Sql::I64(1)),
            ("loop_items_created_at", Sql::DateTime),
            ("loop_items_updated_at", Sql::DateTime),
            (
                "loop_items_metadata",
                Sql::Text(
                    json!({"task_provider":"local","board_config":{"group_by":"priority"}})
                        .to_string(),
                ),
            ),
        ]
    } else if sql.contains("FROM users") {
        vec![
            ("users_id", Sql::I32(7)),
            ("users_user_name", Sql::Text("alice".into())),
            ("users_password_hash", Sql::Text(String::new())),
            ("users_email", Sql::Null),
            ("users_git_info", Sql::Text("{}".into())),
            ("users_is_active", Sql::I8(1)),
            ("users_role", Sql::Text("user".into())),
            ("users_auth_source", Sql::Text("local".into())),
            ("users_preferences", Sql::Text("{}".into())),
            ("users_created_at", Sql::DateTime),
            ("users_updated_at", Sql::DateTime),
        ]
    } else if sql.contains("FROM kinds") {
        vec![
            ("kinds_id", Sql::I64(11)),
            ("kinds_user_id", Sql::I32(2)),
            ("kinds_namespace", Sql::Text("default".into())),
            ("kinds_kind", Sql::Text("CollaborationWorkspace".into())),
            ("kinds_is_active", Sql::I8(1)),
        ]
    } else if sql.contains("FROM resource_members") {
        vec![
            ("resource_members_role", Sql::Text("Viewer".into())),
            ("resource_members_status", Sql::Text("approved".into())),
        ]
    } else {
        assert!(sql.contains("loop_items.resource_type IN ('task')"));
        return (vec![("loop_items_id", Sql::Text(String::new()))], vec![]);
    };
    (row.clone(), vec![row])
}

#[tokio::test]
async fn authenticated_board_reads_follow_separate_permission_sessions() {
    let db = MysqlRows::start_results(fixture).await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let jwt = encode(
        &Header::default(),
        &json!({"sub":"alice","exp":chrono::Utc::now().timestamp()+600}),
        &EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )
    .unwrap();
    let bearer = format!("Bearer {jwt}");
    let list = parse_tool(Some(
        &json!({"name":"list_board_items","arguments":{"space_id":"42","participating":true}}),
    ))
    .unwrap();
    let result = call(&state, Some(&bearer), list).await.unwrap();
    assert_eq!(
        text(result),
        tools::text_result(r#"{"items": [], "participation": "mine"}"#.into())
    );
    let queries = db.queries();
    assert_eq!(
        queries
            .iter()
            .filter(|sql| sql.starts_with("WITH anon_"))
            .count(),
        2
    );
    assert_eq!(
        queries
            .iter()
            .filter(|sql| sql.starts_with("SELECT users.") && sql.contains("WHERE users.id = 7"))
            .count(),
        2
    );
    let describe=parse_tool(Some(&json!({"name":"describe_space_board","arguments":{"space":{"project_store":"backend","space_id":"42"}}}))).unwrap();
    let result = call(&state, Some(&bearer), describe).await.unwrap();
    assert_eq!(result["board_config"]["group_by"], "priority");
    assert_eq!(
        result["board_config"]["processing_start_status_id"],
        "pending"
    );
    assert_eq!(result["capabilities"]["history"], true);
    assert_eq!(result["limits"]["items_page"], 200);
}

#[tokio::test]
async fn member_search_requires_auth_before_access_or_directory_queries() {
    let db = MysqlRows::start_results(fixture).await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let body=br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search_space_member_candidates","arguments":{"space":{"project_store":"backend","space_id":"42"},"query":"sample"}}}"#;
    let response = wework_space_sse_post(
        &test_resources(&state),
        Some("application/json, text/event-stream"),
        Some("application/json"),
        None,
        None,
        None,
        None,
        None,
        body,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let brz_http_server::ResponseBody::Owned(raw) = response.body() else {
        panic!("missing MCP reply")
    };
    let reply: Value = serde_json::from_slice(raw).unwrap();
    assert_eq!(
        reply,
        json!({"jsonrpc":"2.0","id":4,"result":tools::text_result(r#"{"error": "Authentication required"}"#.into())})
    );
    assert!(db.queries().is_empty());
}

#[tokio::test]
async fn member_search_blocks_dispatch_and_viewer_without_querying_accounts() {
    let db = MysqlRows::start_results(fixture).await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let ctx = Context::from_labels(
        &json!({"source":"project_automation","weworkSpaceProjectId":"42","weworkSpaceTaskId":"item","dispatchRole":"manager"}),
    );
    let space = Space {
        project_store: "backend".into(),
        space_id: "42".into(),
    };
    let denied = search_members(&state.mysql, 7, &ctx, &space, "sample")
        .await
        .unwrap();
    assert_eq!(denied["error"]["code"], "scope_violation");
    assert!(db.queries().is_empty());
    let denied = search_members(&state.mysql, 7, &Context::default(), &space, "sample")
        .await
        .unwrap();
    assert_eq!(denied["error"]["code"], "permission_denied");
    assert!(!db.queries().iter().any(|sql| sql.contains("LIKE")));
}

#[test]
fn both_board_paths_have_native_get_and_post() {
    for path in ["/mcp/wework-space/sse", "/api/mcp/wework-space/sse"] {
        let methods =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(|route| route.path == path)
                .fold(0u16, |bits, route| bits | route.methods);
        assert_eq!(methods & 0x22, 0x22, "{path}");
    }
}
#[test]
fn schemas_validate_nested_fields_before_dispatch() {
    for tool in listing()["tools"].as_array().unwrap() {
        let name = tool["name"].as_str().unwrap();
        let _ = catalog::validate(name, &json!({}));
    }
    assert!(catalog::validate("get_current_context", &json!({})).is_ok());
    let update = |item: Value| catalog::validate("update_board_item", &json!({"item":item}));
    for version in [json!(1), json!(3.0), json!(i64::MAX)] {
        assert!(update(json!({"version":version,"status":"pending"})).is_ok());
    }
    assert!(
        update(json!({"status":"pending"}))
            .unwrap_err()
            .contains("get_board_item")
    );
    for version in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_992.0),
        json!(u64::MAX),
        json!("1"),
        json!(true),
        Value::Null,
    ] {
        assert!(
            update(json!({"version":version}))
                .unwrap_err()
                .contains("item.version")
        );
    }
    assert!(
        catalog::validate(
            "send_notification",
            &json!({"title":"test","body":"hello","recipient_user_id":false})
        )
        .is_err()
    );
    assert!(catalog::validate("remove_space_member", &json!({"space":{},"user_id":1})).is_err());
    for role in ["executor", "member", "worker"] {
        assert!(authorization::is_executor(&json!({"dispatchRole":role})))
    }
}

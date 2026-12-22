// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::auth::{SessionUser, UserRow};
use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
use crate::task_store::DefaultTaskStore;

fn user() -> SessionUser {
    SessionUser(UserRow {
        id: 4,
        user_name: "reader".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from(json!([]))),
        is_active: 1,
        role: "user".into(),
        auth_source: String::new(),
        preferences: String::new(),
        created_at: Default::default(),
        updated_at: Default::default(),
    })
}

async fn database(conflict: bool) -> (MysqlRows, Arc<ProjectsState>) {
    let db = MysqlRows::start_results_with_text_updates(move |sql| {
        if sql.starts_with("UPDATE") {
            return (vec![], vec![]);
        }
        let row = if sql.contains("FROM projects") {
            assert!(sql.contains("projects.user_id = 4 AND projects.is_active = true"));
            vec![
                ("projects_id", Cell::I64(8)),
                ("projects_user_id", Cell::I64(4)),
                ("projects_name", Cell::Text("example".into())),
                ("projects_description", Cell::Null),
                ("projects_color", Cell::Null),
                ("projects_client_origin", Cell::Text("frontend".into())),
                ("projects_config", Cell::Null),
                ("projects_sort_order", Cell::I64(0)),
                ("projects_is_expanded", Cell::I8(1)),
                ("projects_created_at", Cell::DateTime),
                ("projects_updated_at", Cell::DateTime),
            ]
        } else if sql.starts_with("SELECT tasks.id") && sql.contains(" AS title") {
            assert!(sql.ends_with("ORDER BY tasks.updated_at DESC, tasks.id DESC"));
            vec![
                ("tasks_id", Cell::I64(17)),
                ("tasks_name", Cell::Text("Test".into())),
                ("tasks_project_id", Cell::I64(8)),
                ("tasks_created_at", Cell::DateTime),
                ("tasks_updated_at", Cell::DateTime),
                ("tasks_is_active", Cell::I8(1)),
                ("title", Cell::Null),
                ("device_id", Cell::Null),
                ("is_group_chat", Cell::Null),
                ("workspace_source", Cell::Null),
                ("workspace_path", Cell::Null),
                ("status", Cell::Null),
            ]
        } else if sql.starts_with("SELECT tasks.id") {
            vec![("tasks_id", Cell::I64(17))]
        } else {
            vec![
                ("id", Cell::I64(17)),
                ("name", Cell::Text("task".into())),
                ("json", Cell::Text(r#"{"spec":{"title":"Test"}}"#.into())),
                ("updated_at", Cell::DateTime),
            ]
        };
        if sql.contains("projects.id = 9 ") || (!conflict && sql.contains("is_active IN (1, 3, 4)"))
        {
            (row, vec![])
        } else {
            (row.clone(), vec![row])
        }
    })
    .await;
    let state = Arc::new(ProjectsState {
        mysql: db.mysql.clone(),
        task_store: Arc::new(DefaultTaskStore::new(db.mysql.clone())),
    });
    (db, state)
}

#[tokio::test]
async fn detail_checks_owner_and_origin_before_listing_tasks() {
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path == "/api/projects/:project_id" && methods & 2 != 0)
    );
    let (db, state) = database(false).await;
    let error = get_project(&state, user(), "9", Some("wework".into()))
        .await
        .unwrap_err();
    assert_eq!(error.status(), StatusCode::NOT_FOUND);
    assert_eq!(error.body_json(), json!({"detail":"Project not found"}));
    assert_eq!(db.queries().len(), 1);
    assert!(db.queries()[0].contains("projects.client_origin = 'wework'"));
    let project = get_project(&state, user(), "8", None).await.unwrap();
    assert_eq!(project.description, "");
    assert_eq!(project.task_count, Some(1));
    assert_eq!(project.tasks[0].task_title, "Test");
    assert_eq!(project.tasks[0].project_id, 8);
    assert_eq!(db.queries().len(), 3);
}

#[tokio::test]
async fn pending_cleanup_is_visible_only_when_the_owner_opts_in() {
    for (owner, opt_in, expected) in [(4, true, true), (4, false, false), (5, true, false)] {
        let db = MysqlRows::start_results_with_text_updates(move |sql| {
            let rows = if sql.contains("FROM projects") {
                vec![
                    ("projects_id", Cell::I64(8)),
                    ("projects_user_id", Cell::I64(owner)),
                    ("projects_name", Cell::Text("example".into())),
                    ("projects_description", Cell::Null),
                    ("projects_color", Cell::Null),
                    ("projects_client_origin", Cell::Text("frontend".into())),
                    ("projects_config", Cell::Null),
                    ("projects_sort_order", Cell::I64(0)),
                    ("projects_is_expanded", Cell::I8(1)),
                    ("projects_created_at", Cell::DateTime),
                    ("projects_updated_at", Cell::DateTime),
                ]
            } else if sql.starts_with("SELECT count(tasks.id)") {
                vec![("count_1", Cell::I64(1 + i64::from(expected)))]
            } else {
                vec![
                    ("tasks_id", Cell::I64(17)),
                    ("tasks_name", Cell::Text("Example task".into())),
                    ("tasks_project_id", Cell::I64(8)),
                    ("tasks_created_at", Cell::DateTime),
                    ("tasks_updated_at", Cell::DateTime),
                    ("tasks_is_active", Cell::I8(if expected { 4 } else { 1 })),
                    ("title", Cell::Null),
                    ("device_id", Cell::Null),
                    ("is_group_chat", Cell::Null),
                    ("workspace_source", Cell::Null),
                    ("workspace_path", Cell::Null),
                    ("status", Cell::Null),
                ]
            };
            (rows.clone(), vec![rows])
        })
        .await;
        let state = Arc::new(ProjectsState {
            mysql: db.mysql.clone(),
            task_store: Arc::new(DefaultTaskStore::new(db.mysql.clone())),
        });
        let response = list_project_tasks(
            &state,
            user(),
            8,
            None,
            None,
            None,
            None,
            None,
            opt_in.then(|| "true".into()),
            None,
            vec![],
            None,
        )
        .await
        .unwrap();
        let body = serde_json::to_value(response).unwrap();
        assert_eq!(body["total"], 1 + i64::from(expected));
        assert_eq!(
            body["items"][0].get("pending_cleanup"),
            expected.then_some(&serde_json::Value::Bool(true))
        );
        let queries = db.queries();
        assert_eq!(queries.len(), 3);
        for query in &queries[1..] {
            assert_eq!(query.contains("tasks.is_active IN (1, 4)"), expected);
            assert_eq!(query.contains("tasks.is_active = 1"), !expected);
        }
    }
}

#[tokio::test]
async fn deletion_rechecks_the_locked_project_and_rolls_back_conflicts() {
    for conflict in [false, true] {
        let (db, state) = database(conflict).await;
        let result = delete_project(&state, user(), 8, None, None).await;
        let queries = db.queries();
        assert!(queries[0].ends_with("LIMIT 1"));
        assert!(queries[1].contains("tasks.is_active != 4"));
        assert!(queries[2].starts_with("UPDATE tasks SET updated_at="));
        assert!(queries[2].ends_with("AND tasks.id = 17"));
        assert!(queries[3].ends_with("LIMIT 1 FOR UPDATE"));
        assert!(queries[4].contains("tasks.is_active IN (1, 3, 4)"));
        if conflict {
            assert_eq!(result.err().unwrap().status(), StatusCode::CONFLICT);
            assert_eq!(queries.len(), 5);
            assert!(db.requests().iter().any(|q| q.sql == "ROLLBACK"));
        } else {
            assert_eq!(result.unwrap().status(), StatusCode::NO_CONTENT);
            assert!(queries[5].starts_with("UPDATE projects SET is_active=0"));
            assert!(db.requests().iter().any(|q| q.sql == "COMMIT"));
        }
    }
}

#[tokio::test]
async fn guarded_deletion_keeps_links_and_checks_pending_tasks() {
    for (origin, empty) in [("wework", false), ("frontend", true)] {
        let (db, state) = database(true).await;
        let result = delete_project(
            &state,
            user(),
            8,
            Some(origin.into()),
            Some(empty.to_string()),
        )
        .await;
        assert_eq!(result.err().unwrap().status(), StatusCode::CONFLICT);
        let queries = db.queries();
        assert_eq!(queries.len(), 2);
        assert!(queries[0].ends_with("FOR UPDATE"));
        assert_eq!(queries[1].contains("tasks.is_active = 4"), !empty);
    }
}

#[tokio::test]
async fn deletion_preview_checks_the_owner_and_rejects_expired_scopes() {
    let (db, state) = database(false).await;
    for (scope, cursor, ids, status) in [
        ("ids", Some(""), vec![], StatusCode::GONE),
        ("all", None, vec![], StatusCode::UNPROCESSABLE_ENTITY),
        ("count", None, vec![], StatusCode::NOT_FOUND),
        ("status", None, vec!["1".into()], StatusCode::NOT_FOUND),
        ("status", None, vec![], StatusCode::UNPROCESSABLE_ENTITY),
    ] {
        let error = list_project_tasks(
            &state,
            user(),
            9,
            None,
            None,
            cursor.map(str::to_owned),
            None,
            None,
            None,
            Some(scope.into()),
            ids,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(error.status(), status);
    }
    let queries = db.queries();
    assert_eq!(queries.len(), 2);
    assert!(queries.iter().all(|sql| !sql.contains("resource_members")));
}

#[tokio::test]
async fn deletion_preview_reads_counts_and_numerically_sorted_ids() {
    for pending in [false, true] {
        let db = MysqlRows::start_results(move |sql| {
            let row = if sql.contains("FROM projects") {
                vec![("projects_id", Cell::I64(8))]
            } else if sql.contains("count(*) AS count_1") {
                vec![("count_1", Cell::I64(2))]
            } else if sql.contains("anon_1.id") {
                let row = vec![("id", Cell::I64(20))];
                return (row.clone(), vec![row, vec![("id", Cell::I64(3))]]);
            } else if sql.contains("tasks.is_active = 0") {
                vec![("id", Cell::I64(20))]
            } else {
                let row = vec![("tasks_id", Cell::I64(20))];
                if !pending {
                    return (row, vec![]);
                }
                row
            };
            (row.clone(), vec![row])
        })
        .await;
        let state = Arc::new(ProjectsState {
            mysql: db.mysql.clone(),
            task_store: Arc::new(DefaultTaskStore::new(db.mysql.clone())),
        });
        let count = list_project_tasks(
            &state,
            user(),
            8,
            None,
            None,
            Some("unused".into()),
            None,
            Some("false".into()),
            None,
            Some("count".into()),
            Vec::new(),
            None,
        )
        .await
        .unwrap();
        let expected = if pending {
            json!({"count":2,"has_pending_cleanup":true})
        } else {
            json!({"count":2})
        };
        assert_eq!(serde_json::to_value(count).unwrap(), expected);
        let ids = list_project_tasks(
            &state,
            user(),
            8,
            None,
            None,
            None,
            None,
            None,
            None,
            Some("ids".into()),
            Vec::new(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(ids).unwrap(),
            json!({"task_ids":["3","20"],"count":2})
        );
        let sql = db.queries();
        assert_eq!(sql.len(), 5);
        assert!(sql[1].starts_with("SELECT /*+ MAX_EXECUTION_TIME(10000) */ count(*) AS count_1"));
        assert!(sql[1].contains("tasks.project_id = 8 AND tasks.user_id = 4 AND tasks.kind = 'Task' AND tasks.is_active IN (1, 3, 4)"));
        assert!(sql[2].contains("AND tasks.is_active = 4"));
        assert!(sql[4].contains("anon_1.id"));
        let status = list_project_tasks(
            &state,
            user(),
            8,
            None,
            None,
            None,
            None,
            None,
            None,
            Some("status".into()),
            vec!["20".into(), "30".into()],
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            json!({"deleted_task_ids":["20"]})
        );
        let sql = db.queries();
        assert_eq!(sql.len(), 7);
        assert!(sql[6].contains("tasks.id IN (20, 30)"));
    }
}

#[tokio::test]
async fn invalid_project_id_is_a_path_validation_error() {
    let (_db, state) = database(false).await;
    let error = get_project(&state, user(), "tasks", None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
}

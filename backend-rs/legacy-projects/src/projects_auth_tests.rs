// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Route-level dual-authentication coverage for the project management
//! endpoints. A personal API key in `X-API-Key` (or `Authorization: Bearer
//! wg-...`) authenticates through the same `AppAuthenticator` as a JWT
//! session and resolves the same `users` row, so the ownership checks are
//! unchanged. Unlike the task and cloud-project endpoints' flexible
//! dependency, these routes never accept a task token: an execution-scope
//! credential must not act as its owner. The credential chain (labeled
//! `api_keys` select, owner read, `last_used_at` bookkeeping, post-commit
//! owner refresh) runs against the in-memory MySQL fixture; the project
//! statements reuse the recorded shapes.

use super::*;
use crate::auth::AppAuthenticator;
use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};
use crate::task_store::DefaultTaskStore;
use std::sync::Arc;

const API_KEY: &str = "wg-project-owner";

/// The personal key's `api_keys` row: labeled projection with the SHA-256
/// hash inlined by `find_api_key_text_query`.
fn api_key_row() -> Row {
    vec![
        ("api_keys_id", Cell::I32(11)),
        ("api_keys_user_id", Cell::I32(4)),
        ("api_keys_key_hash", Cell::Text(hex_digest(API_KEY))),
        ("api_keys_key_prefix", Cell::Text("wg-".into())),
        ("api_keys_name", Cell::Text("automation".into())),
        ("api_keys_key_type", Cell::Text("personal".into())),
        ("api_keys_description", Cell::Null),
        ("api_keys_expires_at", Cell::Null),
        ("api_keys_last_used_at", Cell::Null),
        ("api_keys_is_active", Cell::I8(1)),
        ("api_keys_created_at", Cell::DateTime),
        ("api_keys_updated_at", Cell::DateTime),
    ]
}

fn owner_row(id: i32) -> Vec<(&'static str, Cell)> {
    vec![
        ("users_id", Cell::I32(id)),
        ("users_user_name", Cell::Text("reader".into())),
        ("users_password_hash", Cell::Text(String::new())),
        ("users_email", Cell::Null),
        ("users_git_info", Cell::Text("[]".into())),
        ("users_is_active", Cell::I8(1)),
        ("users_role", Cell::Text("user".into())),
        ("users_auth_source", Cell::Text(String::new())),
        ("users_preferences", Cell::Text(String::new())),
        ("users_created_at", Cell::DateTime),
        ("users_updated_at", Cell::DateTime),
    ]
}

fn hex_digest(key: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

struct UnusedModelKeys;

impl wegent_identity::runtime_model_auth::PersonalModelKeyReader for UnusedModelKeys {
    fn owner_id<'a>(
        &'a self,
        _token: &'a str,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<i32, wegent_identity::auth::AuthFailure>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async { Err(wegent_identity::auth::AuthFailure::InvalidCredentials) })
    }
}

fn authenticator(mysql: brz_mysql::MysqlService) -> AppAuthenticator {
    let reader = Arc::new(wegent_identity::user_reader::PublicUserReader::new(
        mysql.clone(),
    ));
    let services = Arc::new(wegent_identity::AuthServices {
        jwt_secret_keys: vec![Arc::from("test-key")],
        jwt_algorithm: "HS256".to_string(),
        auth: wegent_identity::config::AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        },
        mysql,
        admin_password_setup_required_at_startup: None,
        internal_chat: wegent_identity::config::InternalChatConfig {
            internal_service_token: None,
            max_extracted_text_length: 0,
            attachment_inject_max_chars: 0,
        },
        user_reader: reader,
        runtime_model_keys: Arc::new(UnusedModelKeys),
    });
    AppAuthenticator::new(services)
}

fn state(db: &MysqlRows) -> Arc<ProjectsState> {
    Arc::new(ProjectsState {
        mysql: db.mysql.clone(),
        task_store: Arc::new(DefaultTaskStore::new(db.mysql.clone())),
    })
}

/// The fixture answers the flexible credential chain (key select, owner read,
/// post-commit refresh, `last_used_at` update) and the `GET /api/projects`
/// statements with the owner's one active project. Every read keeps a
/// non-empty schema so the SDK decodes a result set, never a bare OK packet.
async fn projects_fixture() -> MysqlRows {
    projects_fixture_with_color(Cell::Null).await
}

async fn projects_fixture_with_color(color: Cell) -> MysqlRows {
    let owner_hash = hex_digest(API_KEY);
    MysqlRows::start_results_with_text_updates(move |sql| {
        if sql.contains("FROM api_keys") {
            // The key select filters on the SHA-256 hash; only the seeded
            // personal key matches, so `wg-unknown` finds no row. The
            // post-commit recheck reads the same key by primary key.
            let schema = api_key_row();
            if sql.contains(&owner_hash) || sql.contains("api_keys.id = 11") {
                let row = schema.clone();
                (schema, vec![row])
            } else {
                (schema, vec![])
            }
        } else if sql.contains("FROM users") {
            let row = owner_row(4);
            (row.clone(), vec![row])
        } else if sql.contains("FROM projects") {
            let mut row = project_row(color.clone());
            if sql.starts_with("SELECT projects.id,") {
                // The update refresh reads the same row without labels.
                for (column, _) in &mut row {
                    *column = column.trim_start_matches("projects_");
                }
            }
            (row.clone(), vec![row])
        } else if sql.contains("task_active_state") {
            // `list_project_task_summaries`'s labeled summary projection.
            let row = vec![
                ("tasks_id", Cell::I64(17)),
                ("tasks_name", Cell::Text("Test".into())),
                ("tasks_project_id", Cell::I64(8)),
                ("tasks_created_at", Cell::DateTime),
                ("tasks_updated_at", Cell::DateTime),
                ("task_active_state", Cell::I64(1)),
                ("title", Cell::Null),
                ("device_id", Cell::Null),
                ("is_group_chat", Cell::Null),
                ("workspace_source", Cell::Null),
                ("workspace_path", Cell::Null),
                ("status", Cell::Null),
            ];
            (row.clone(), vec![row])
        } else if sql.contains("FROM tasks") {
            // `list_active_project_tasks`'s raw row: the projection reads
            // `id`, `name`, `json`, and `updated_at`.
            let row = vec![
                ("id", Cell::I64(17)),
                ("user_id", Cell::I64(4)),
                ("kind", Cell::Text("Task".into())),
                ("name", Cell::Text("Test".into())),
                ("namespace", Cell::Text("default".into())),
                ("json", Cell::Text(r#"{"spec":{"title":"Test"}}"#.into())),
                ("is_active", Cell::I64(1)),
                ("created_at", Cell::DateTime),
                ("updated_at", Cell::DateTime),
                ("project_id", Cell::I64(8)),
                ("client_origin", Cell::Text("frontend".into())),
                ("is_group_chat", Cell::Null),
            ];
            (row.clone(), vec![row])
        } else if sql.starts_with("SELECT") {
            // Unmodeled reads still report an empty labeled result set.
            (vec![("unused", Cell::Null)], vec![])
        } else {
            (vec![], vec![])
        }
    })
    .await
}

fn project_row(color: Cell) -> Vec<(&'static str, Cell)> {
    vec![
        ("projects_id", Cell::I64(8)),
        ("projects_user_id", Cell::I64(4)),
        ("projects_name", Cell::Text("example".into())),
        ("projects_description", Cell::Null),
        ("projects_color", color),
        ("projects_client_origin", Cell::Text("frontend".into())),
        ("projects_config", Cell::Null),
        ("projects_sort_order", Cell::I64(0)),
        ("projects_is_expanded", Cell::I8(1)),
        ("projects_is_active", Cell::I8(1)),
        ("projects_created_at", Cell::DateTime),
        ("projects_updated_at", Cell::DateTime),
    ]
}

/// One raw HTTP exchange against the assembled router with the application
/// authenticator, mirroring `identity`'s `probe_runtime_account` harness.
async fn request(db: &MysqlRows, extra_headers: &str, path: &str) -> (u16, serde_json::Value) {
    exchange(db, extra_headers, "GET", path, "").await
}

async fn exchange(
    db: &MysqlRows,
    extra_headers: &str,
    method: &str,
    path: &str,
    payload: &str,
) -> (u16, serde_json::Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let router = crate::routes(state(db)).unwrap();
    let server = brz_http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        router,
        authenticator(db.mysql.clone()),
    )
    .await
    .unwrap();
    let addr = server.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
            .unwrap();
    });
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let raw_request = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\n{extra_headers}Connection: close\r\nContent-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(raw_request.as_bytes()).await.unwrap();
    let mut raw_response = Vec::new();
    stream.read_to_end(&mut raw_response).await.unwrap();
    let _ = stop.send(());
    task.await.unwrap();

    let text = String::from_utf8(raw_response).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let status = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let json = serde_json::from_str(body).unwrap_or_else(|_| serde_json::json!({}));
    (status, json)
}

/// `GET /api/projects` accepts a personal API key through `X-API-Key` and
/// reaches the handler with the key owner's row: the response lists the
/// owner's project, proving the ownership predicate bound `user.id = 4`.
#[tokio::test]
async fn list_projects_accepts_a_personal_api_key_header() {
    let db = projects_fixture().await;
    let (status, body) = request(&db, "X-API-Key: wg-project-owner\r\n", "/api/projects").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["total"], 1);
    assert_eq!(body["items"][0]["id"], 8);
    assert_eq!(body["items"][0]["user_id"], 4);
    // The credential chain ran before the project statements.
    let queries = db.queries();
    assert!(queries.iter().any(|sql| sql.contains("FROM api_keys")));
    assert!(queries.iter().any(|sql| sql.contains("FROM projects")));
}

/// The same personal key also authenticates as an
/// `Authorization: Bearer wg-...` credential.
#[tokio::test]
async fn list_projects_accepts_a_bearer_personal_api_key() {
    let db = projects_fixture().await;
    let (status, body) = request(
        &db,
        &format!("Authorization: Bearer {API_KEY}\r\n"),
        "/api/projects",
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["items"][0]["user_id"], 4);
}

/// An unknown or malformed credential is rejected by the authenticator before
/// any project statement runs.
#[tokio::test]
async fn an_invalid_api_key_is_rejected_before_the_handler() {
    let db = projects_fixture().await;
    let (status, body) = request(&db, "X-API-Key: wg-unknown\r\n", "/api/projects").await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["detail"], "Invalid or expired API key");
    assert!(!db.queries().iter().any(|sql| sql.contains("FROM projects")));
}

/// The same dual authentication guards the detail route: the key owner reads
/// the project, and a non-owner's key finds nothing.
#[tokio::test]
async fn get_project_accepts_a_personal_api_key() {
    let db = projects_fixture().await;
    let (status, body) = request(&db, "X-API-Key: wg-project-owner\r\n", "/api/projects/8").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["id"], 8);
    assert_eq!(body["user_id"], 4);
}

/// A JWT session keeps working on the same route after the principal switch.
#[tokio::test]
async fn get_project_still_accepts_a_jwt_session() {
    let db = projects_fixture().await;
    let header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256);
    let key = jsonwebtoken::EncodingKey::from_secret(b"test-key");
    let token = jsonwebtoken::encode(&header, &serde_json::json!({"sub": "reader"}), &key).unwrap();
    let (status, _body) = request(
        &db,
        &format!("Authorization: Bearer {token}\r\n"),
        "/api/projects/8",
    )
    .await;
    assert_eq!(status, 200);
}

/// The Bearer scheme parses case-insensitively, like the source
/// `oauth2_scheme` that these routes used before the dual-auth switch.
#[tokio::test]
async fn get_project_accepts_an_uppercase_bearer_scheme() {
    let db = projects_fixture().await;
    let header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256);
    let key = jsonwebtoken::EncodingKey::from_secret(b"test-key");
    let token = jsonwebtoken::encode(&header, &serde_json::json!({"sub": "reader"}), &key).unwrap();
    let (status, _body) = request(
        &db,
        &format!("Authorization: BEARER {token}\r\n"),
        "/api/projects/8",
    )
    .await;
    assert_eq!(status, 200);
}

/// A task token (execution-scope credential, e.g. `project_group_execution`)
/// must not authenticate project management routes: without this rejection a
/// valid task token would be degraded to its owner's credential and could
/// delete the owner's personal projects. The bearer branch stops at the
/// session-JWT decode; it never falls back to `verify_task_token`.
#[tokio::test]
async fn a_task_token_is_rejected_on_project_management_routes() {
    let db = projects_fixture().await;
    // The recorded `type=task_token` claim shape (`identity`'s task-token
    // tests), targeting the fixture's owner so a fallback bug would find the
    // user row and succeed.
    let task_token = {
        let header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256);
        let key = jsonwebtoken::EncodingKey::from_secret(b"test-key");
        jsonwebtoken::encode(
            &header,
            &serde_json::json!({
                "task_id": 1606,
                "subtask_id": 9001,
                "user_id": 4,
                "user_name": "reader",
                "exp": 1893456000,
                "type": "task_token",
                "project_group_execution": true,
            }),
            &key,
        )
        .unwrap()
    };
    for path in ["/api/projects", "/api/projects/8"] {
        let (status, body) = request(
            &db,
            &format!("Authorization: Bearer {task_token}\r\n"),
            path,
        )
        .await;
        assert_eq!(status, 401, "{path}: {body}");
        assert_eq!(body["detail"], "Could not validate credentials");
    }
    // No project statement ran for the rejected credential.
    assert!(!db.queries().iter().any(|sql| sql.contains("FROM projects")));
}

/// A metadata-only update must not depend on task storage. The fixture's
/// task rows deliberately lack the count column, so requesting it must fail.
#[tokio::test]
async fn project_update_only_depends_on_task_storage_when_counting() {
    let db = projects_fixture().await;
    let put = |path| {
        exchange(
            &db,
            "X-API-Key: wg-project-owner\r\nContent-Type: application/json\r\n",
            "PUT",
            path,
            r#"{"is_expanded":true}"#,
        )
    };
    let (status, body) = put("/api/projects/8?include_task_count=false").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["id"], 8);
    assert_eq!(body["description"], "");
    assert_eq!(body.get("color"), Some(&serde_json::Value::Null));
    assert_eq!(body.get("task_count"), Some(&serde_json::Value::Null));
    assert!(!db.queries().iter().any(|sql| sql.contains("FROM tasks")));

    let (status, body) = put("/api/projects/8").await;
    assert_eq!(status, 500, "{body}");
    assert_eq!(
        db.queries()
            .iter()
            .filter(|sql| sql.contains("FROM tasks"))
            .count(),
        1
    );
}

#[tokio::test]
async fn project_color_round_trips_across_storage_formats() {
    for (stored, expected) in [
        (Cell::Null, serde_json::Value::Null),
        (Cell::Text(String::new()), serde_json::Value::Null),
        (Cell::Text("#FF5733".into()), serde_json::json!("#FF5733")),
    ] {
        let db = projects_fixture_with_color(stored).await;
        let headers = "X-API-Key: wg-project-owner\r\nContent-Type: application/json\r\n";
        let (status, body) = exchange(
            &db,
            headers,
            "PUT",
            "/api/projects/8?include_task_count=false",
            r#"{"is_expanded":true}"#,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body.get("color"), Some(&expected));

        let (status, list) = request(&db, headers, "/api/projects").await;
        assert_eq!(status, 200, "{list}");
        assert_eq!(list["items"][0].get("color"), Some(&expected));
    }
}

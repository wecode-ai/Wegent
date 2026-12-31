// SPDX-License-Identifier: Apache-2.0

use super::{AdminUser, ResourceLibraryState, create_public_model, update_public_model};
use brz_http_server::{ResponseBody, StatusCode};
use brz_mysql::{Json, MysqlService, MysqlServiceOptions};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, TextWriteReply, Value as Column};

const NAME: &str = "test-model";

#[tokio::test]
async fn public_model_saves_return_writer_state_with_a_lagging_replica() {
    let replica = MysqlRows::start_results(|_| (model_row(false, true), vec![])).await;
    let stored = Arc::new(Mutex::new(None));
    let writer = MysqlRows::start_results_with_text_writes(
        {
            let stored = stored.clone();
            move |sql| {
                let active = *stored.lock().unwrap();
                let row = model_row(sql.contains("AS kinds_id"), active.unwrap_or(true));
                let rows = active.map(|_| row.clone()).into_iter().collect();
                (row, rows)
            }
        },
        move |sql| {
            if sql.starts_with("INSERT INTO kinds ") {
                *stored.lock().unwrap() = Some(true);
            } else if sql.starts_with("UPDATE kinds SET ") && sql.contains("is_active=0,") {
                *stored.lock().unwrap() = Some(false);
            } else {
                return None;
            }
            Some(TextWriteReply::Inserted)
        },
    )
    .await;
    let mysql = MysqlService::connect_lazy_read_write_with_options(
        &writer.url,
        &replica.url,
        MysqlServiceOptions::default(),
    )
    .unwrap();
    let state = test_state(mysql);

    let created = create_public_model(
        &state,
        admin(),
        json!({"name": NAME, "json": {"metadata": {"name": NAME}, "spec": {"modelConfig": {}}}}),
    )
    .await
    .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let ResponseBody::Owned(bytes) = created.body() else {
        panic!("expected the created model JSON");
    };
    let created: Value = serde_json::from_slice(bytes).unwrap();
    assert_eq!(created["id"], 1);
    assert_eq!(created["name"], NAME);
    assert_eq!(created["is_active"], true);

    let updated = update_public_model(&state, admin(), 1, json!({"is_active": false}))
        .await
        .unwrap();
    assert_eq!(updated["id"], 1);
    assert_eq!(updated["is_active"], false);
    assert!(replica.requests().is_empty());

    let queries = writer.requests();
    let boundaries: Vec<_> = queries
        .iter()
        .map(|query| query.sql.as_str())
        .filter(|sql| matches!(*sql, "BEGIN" | "COMMIT") || sql.starts_with("SELECT kinds.id,"))
        .collect();
    let refresh = super::refresh_statement(1);
    assert_eq!(
        boundaries,
        ["BEGIN", &refresh, "COMMIT", "BEGIN", &refresh, "COMMIT"]
    );
}

fn model_row(aliased: bool, active: bool) -> Row {
    let names = if aliased {
        [
            "kinds_id",
            "kinds_name",
            "kinds_namespace",
            "kinds_json",
            "kinds_is_active",
        ]
    } else {
        ["id", "name", "namespace", "json", "is_active"]
    };
    names
        .into_iter()
        .zip([
            Column::I64(1),
            Column::Text(NAME.into()),
            Column::Text("default".into()),
            Column::Text(
                json!({"metadata": {"name": NAME}, "spec": {"modelConfig": {}}}).to_string(),
            ),
            Column::I8(i8::from(active)),
        ])
        .chain([
            ("created_at", Column::DateTime),
            ("updated_at", Column::DateTime),
        ])
        .collect()
}

fn test_state(mysql: MysqlService) -> ResourceLibraryState {
    use wegent_access::permissions::EntityResolvers;
    use wegent_directory::erp_provider::NoopErpProvider;
    use wegent_git_repositories::repository_tokens::StoredRepositoryTokens;
    use wegent_identity::user_reader::PublicUserReader;
    use wegent_task_store::task_store::DefaultTaskStore;

    ResourceLibraryState {
        git_http: brz_http::Client::builder().build().unwrap(),
        user_reader: Arc::new(PublicUserReader::new(mysql.clone())),
        repository_tokens: Arc::new(StoredRepositoryTokens),
        redis: None,
        task_store: Arc::new(DefaultTaskStore::new(mysql.clone())),
        erp: Arc::new(NoopErpProvider),
        entity_resolvers: EntityResolvers::public(mysql.clone()),
        mysql,
    }
}

fn admin() -> AdminUser {
    AdminUser(wegent_identity::auth::UserRow {
        id: 1,
        user_name: "test-admin".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from_serializable(brz_json::JsonNull)),
        is_active: 1,
        role: "admin".into(),
        auth_source: "local".into(),
        preferences: "{}".into(),
        created_at: chrono::NaiveDateTime::default(),
        updated_at: chrono::NaiveDateTime::default(),
    })
}

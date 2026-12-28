// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Exercise the publication transactions with a reader frozen at the previous release.
use super::*;
use brz_mysql::MysqlService;
use wegent_backend_test_support::unique_database_name;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
async fn publication_survives_replica_lag() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let url = |name: &str| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    let writer = unique_database_name("smart_app_writer");
    let reader = unique_database_name("smart_app_reader");
    for name in [&writer, &reader] {
        admin
            .execute(format!("CREATE DATABASE {name}"), ())
            .await
            .unwrap();
    }
    let result = tokio::spawn(verify(url(&writer), url(&reader))).await;
    for name in [&writer, &reader] {
        admin
            .execute(format!("DROP DATABASE {name}"), ())
            .await
            .unwrap();
    }
    admin.close().await;
    result.unwrap();
}

async fn seed(db: &MysqlService) {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../migrations/schema.json")).unwrap();
    for table in schema["tables"].as_array().unwrap() {
        if matches!(
            table["table"].as_str(),
            Some(
                "smart_apps"
                    | "smart_app_releases"
                    | "smart_app_submissions"
                    | "resource_members"
                    | "system_configs"
            )
        ) {
            for sql in table["statements"].as_array().unwrap() {
                db.execute(sql.as_str().unwrap(), ()).await.unwrap();
            }
        }
    }
    db.execute("INSERT INTO smart_apps (id, owner_user_id, name, status, visibility, icon_storage_key, latest_release_id)
                VALUES (42, 7, 'demo', 'published', 'restricted', 'icon.webp', 1)", ()).await.unwrap();
    db.execute(
        "INSERT INTO smart_app_releases (id, smart_app_id, version) VALUES (1, 42, '1.2.5')",
        (),
    )
    .await
    .unwrap();
}

fn owner() -> SessionUser {
    SessionUser(crate::auth::UserRow {
        id: 7,
        user_name: "author".into(),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from_serializable(json!({}))),
        is_active: 1,
        role: "user".into(),
        auth_source: "local".into(),
        preferences: "{}".into(),
        created_at: Default::default(),
        updated_at: Default::default(),
    })
}

async fn verify(writer_url: String, reader_url: String) {
    let writer = MysqlService::connect(&writer_url).await.unwrap();
    let reader = MysqlService::connect(&reader_url).await.unwrap();
    seed(&writer).await;
    seed(&reader).await;
    // The current sharing grant and all subsequent writes are invisible on the replica.
    for (db, recipient) in [(&writer, "8"), (&reader, "9")] {
        db.execute(
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id,
             entity_display_name, status, requested_at, created_at, updated_at)
             VALUES ('SmartApp', 42, 'user', ?, 'Recipient', 'approved', NOW(), NOW(), NOW())",
            (recipient,),
        )
        .await
        .unwrap();
    }
    writer.execute(
        "INSERT INTO system_configs (config_key, config_value, version) VALUES ('marketplace_tags', ?, 1)",
        (json!({"items":[{"id":"new_tag"}]}).to_string(),),
    ).await.unwrap();
    let mysql =
        wegent_backend_persistence::connection::connect_read_write(&writer_url, Some(&reader_url))
            .unwrap();
    let state = SmartAppsState {
        entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
        mysql,
        redis: None,
        auth: crate::config::AuthConfig::from_env(),
        attachment_http: minio_client::build_client().unwrap(),
    };

    let id = verify_submission(&state).await;
    verify_saved_rows(&writer, &reader, id).await;
    state.mysql.close().await;
    writer.close().await;
    reader.close().await;
}

async fn verify_submission(state: &SmartAppsState) -> i64 {
    let body = json!({
        "smartAppId":42,"name":"demo","displayName":"Demo","version":"1.2.6",
        "filename":"demo.zip","sizeBytes":100,"sha256":"a".repeat(64),
        "summary":"Example","tags":["new_tag"],"releaseNotes":"Updated"
    });
    let submit = || init::initialize(state, owner(), body.clone());
    let (a, b) = tokio::join!(submit(), submit());
    let (receipt, duplicate) = match (a, b) {
        (Ok(receipt), Err(error)) | (Err(error), Ok(receipt)) => (receipt, error),
        _ => panic!("exactly one request must reserve the version"),
    };
    assert_eq!(duplicate.status(), StatusCode::CONFLICT);
    assert_eq!(
        duplicate.body_json()["detail"],
        "Smart app version is uploading"
    );
    let id = receipt["submissionId"].as_i64().unwrap();
    let (_, token) = receipt["uploadUrl"]
        .as_str()
        .unwrap()
        .split_once("?token=")
        .unwrap();
    let uid = marketplace_upload::verify(Marketplace::SmartApp, token, id)
        .map_err(|e| e.status())
        .unwrap();
    assert_eq!(uid, 7);
    assert_eq!(receipt["smartAppId"], 42);
    verify_promotion(state, id, uid).await;
    let mut duplicate = body;
    duplicate["iconDataUrl"] = json!("invalid image");
    let error = init::initialize(state, owner(), duplicate)
        .await
        .unwrap_err();
    assert_eq!(error.status(), StatusCode::CONFLICT);
    assert_eq!(
        error.body_json()["detail"],
        "Smart app version already exists"
    );
    id
}

async fn verify_saved_rows(writer: &MysqlService, reader: &MysqlService, id: i64) {
    let status: String = writer
        .fetch_one(
            "SELECT status FROM smart_app_submissions WHERE id = ?",
            (id,),
        )
        .await
        .unwrap();
    assert_eq!(status, "published");

    let grant: String = writer
        .fetch_one(
            "SELECT entity_id FROM resource_members WHERE resource_id = 42",
            (),
        )
        .await
        .unwrap();
    assert_eq!(grant, "8");
    let old: i64 = reader
        .fetch_one("SELECT latest_release_id FROM smart_apps WHERE id = 42", ())
        .await
        .unwrap();
    assert_eq!(old, 1);
}

async fn verify_promotion(state: &SmartAppsState, id: i64, uid: i64) {
    let row = start_scan(state, id, uid)
        .await
        .map_err(|e| e.status())
        .unwrap();
    assert_eq!(row.metadata_json.0["targets"][0]["entityId"], "8");
    let manifest = json!({"name":"demo","version":"1.2.6","displayName":"Updated demo","description":"Example"});
    let app = checked_app(state, &row, &manifest)
        .await
        .map_err(|e| e.status())
        .unwrap();
    let (published, release) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            promote(
                tx,
                &row,
                &app,
                &manifest,
                &json!({}),
                "release.zip",
                &assets::Activated::default(),
            )
            .await
            .map(Completion::Commit)
        },
        FastApiError::internal,
    )
    .await
    .map_err(|e| e.status())
    .unwrap();
    assert_eq!(published.display_name, "Updated demo");
    assert_eq!(published.latest_release_id, release.id);
    assert_ne!(release.id, 1);
    assert_eq!(release.version, "1.2.6");
    assert_eq!(release.release_notes, "Updated");
}

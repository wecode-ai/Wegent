// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Exercise the publication transactions with a reader frozen at the previous release.
use super::*;
use brz_mysql::MysqlService;
use wegent_backend_test_support::unique_database_name;
use wegent_database_migrations::{downgrade, upgrade};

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
    let local = tokio::task::LocalSet::new();
    let result = local
        .run_until(local.spawn_local(verify(url(&writer), url(&reader))))
        .await;
    for name in [&writer, &reader] {
        admin
            .execute(format!("DROP DATABASE {name}"), ())
            .await
            .unwrap();
    }
    admin.close().await;
    result.unwrap();
}

async fn seed_writer(db: &MysqlService) {
    upgrade(db).await.unwrap();
    downgrade(db, "f6b93ce284a1").await.unwrap();
    // The selected release has a newer ID but a lower SemVer than the historical maximum.
    db.execute(
        "INSERT INTO smart_apps (id, owner_user_id, name, status, visibility, icon_storage_key, latest_release_id)
         VALUES (42, 7, 'demo', 'published', 'restricted', 'icon.webp', 1),
                (43, 7, 'drift', 'published', 'public', 'icon.webp', 3),
                (44, 7, 'broken', 'published', 'public', 'icon.webp', 5),
                (45, 7, 'first', 'draft', 'public', 'icon.webp', 0)", (),
    ).await.unwrap();
    db.execute(
        "INSERT INTO smart_app_releases (id, smart_app_id, version) VALUES
         (1, 42, '1.2.5'), (2, 43, '1.2.10'), (3, 43, '1.2.8'),
         (5, 44, '1.2.8')",
        (),
    )
    .await
    .unwrap();
    // Exercise an invalid historical version beyond the first page.
    db.execute(
        "INSERT INTO smart_app_releases (smart_app_id, version)
         WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 512)
         SELECT 43, CONCAT('1.2.10-rc.', n) FROM seq",
        (),
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO smart_app_releases (smart_app_id, version) VALUES (44, 'invalid')",
        (),
    )
    .await
    .unwrap();
    verify_read_only_upgrade(db).await;
}

async fn verify_read_only_upgrade(db: &MysqlService) {
    let error = upgrade(db).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("smart_app_id=43"),
        "{error:#}"
    );
    let active: i64 = db
        .fetch_one("SELECT latest_release_id FROM smart_apps WHERE id=43", ())
        .await
        .unwrap();
    assert_eq!(active, 3, "the audit must not redirect an existing release");
    assert_eq!(pending_index_columns(db).await, 0);

    // Only the test fixture corrects the selection and malformed history.
    db.execute("UPDATE smart_apps SET latest_release_id=2 WHERE id=43", ())
        .await
        .unwrap();
    let error = upgrade(db).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("smart_app_id=44"),
        "{error:#}"
    );
    let invalid: i64 = db
        .fetch_one(
            "SELECT COUNT(*) FROM smart_app_releases WHERE smart_app_id=44 AND version='invalid'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(invalid, 1);
    // Other branches may advance before the pending-version audit. Check
    // every applied head at the exact point where the audit must stop.
    let graph = wegent_database_migrations::graph::Graph::load().unwrap();
    let start = std::collections::BTreeSet::from(["f6b93ce284a1".to_owned()]);
    let mut applied = graph.ancestors(&start).unwrap();
    for revision in graph.upgrade(&start, &graph.head).unwrap() {
        if revision.revision == "ab581e36f7c2" {
            break;
        }
        applied.insert(revision.revision.clone());
    }
    assert_eq!(
        wegent_database_migrations::current(db).await.unwrap(),
        graph.frontier(&applied).unwrap()
    );
    assert_eq!(pending_index_columns(db).await, 0);
    db.execute(
        "DELETE FROM smart_app_releases WHERE smart_app_id=44 AND version='invalid'",
        (),
    )
    .await
    .unwrap();
    upgrade(db).await.unwrap();
    assert_eq!(pending_index_columns(db).await, 4);
}

async fn seed_reader(writer: &MysqlService, reader: &MysqlService) {
    // Bootstrap from a partial snapshot without a version stamp or pending index.
    let source: String = writer.fetch_one("SELECT DATABASE()", ()).await.unwrap();
    for table in ["smart_apps", "smart_app_releases", "smart_app_submissions"] {
        reader
            .execute(format!("CREATE TABLE {table} LIKE {source}.{table}"), ())
            .await
            .unwrap();
        reader
            .execute(
                format!("INSERT INTO {table} SELECT * FROM {source}.{table}"),
                (),
            )
            .await
            .unwrap();
    }
    reader
        .execute(
            "DROP INDEX idx_smart_app_submissions_pending ON smart_app_submissions",
            (),
        )
        .await
        .unwrap();
    upgrade(reader).await.unwrap();
    assert_eq!(pending_index_columns(reader).await, 4);
}

async fn pending_index_columns(db: &MysqlService) -> i64 {
    db.fetch_one(
        "SELECT COUNT(*) FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='smart_app_submissions'
        AND INDEX_NAME='idx_smart_app_submissions_pending'",
        (),
    )
    .await
    .unwrap()
}

async fn verify_index_ownership(db: &MysqlService) {
    downgrade(db, "f6b93ce284a1").await.unwrap();
    assert_eq!(pending_index_columns(db).await, 0);
    db.execute(
        "CREATE INDEX idx_smart_app_submissions_pending ON smart_app_submissions
         (smart_app_id, version, owner_user_id, status)",
        (),
    )
    .await
    .unwrap();
    upgrade(db).await.unwrap();
    downgrade(db, "f6b93ce284a1").await.unwrap();
    assert_eq!(
        pending_index_columns(db).await,
        4,
        "preserve a pre-existing compatible index"
    );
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
    let writer = wegent_database_migrations::connect(&writer_url).unwrap();
    let reader = wegent_database_migrations::connect(&reader_url).unwrap();
    seed_writer(&writer).await;
    seed_reader(&writer, &reader).await;
    // The current sharing grant and all subsequent writes are invisible on the replica.
    for (db, recipient) in [(&writer, "8"), (&reader, "9")] {
        db.execute(
            "INSERT INTO resource_members (id, resource_type, resource_id, entity_type, entity_id,
             entity_display_name, status, requested_at, created_at, updated_at)
             VALUES (1, 'SmartApp', 42, 'user', ?, 'Recipient', 'approved', NOW(), NOW(), NOW())",
            (recipient,),
        )
        .await
        .unwrap();
    }
    writer.execute(
        "INSERT INTO system_configs (config_key, config_value, version) VALUES ('marketplace_tags', ?, 1)",
        (json!({"items":[{"id":"new_tag"}]}).to_string(),),
    ).await.unwrap();
    reader.execute(
        "INSERT INTO users (id, user_name, password_hash, is_active, `role`, auth_source, preferences)
         VALUES (10, 'new-recipient', '', 1, 'user', 'local', '{}')", (),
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

    verify_audited_versions(&state, &writer).await;
    verify_first_release(&state, &writer).await;
    let id = verify_submission(&state).await;
    verify_saved_rows(&writer, &reader, id).await;
    verify_interleaved_sharing(&state, &writer).await;
    verify_version_checks(&state).await;
    verify_access(&state, &writer).await;
    verify_cancellation(&state, &writer).await;
    state.mysql.close().await;
    verify_index_ownership(&writer).await;
    writer.close().await;
    reader.close().await;
}

async fn verify_cancellation(state: &SmartAppsState, writer: &MysqlService) {
    use crate::submissions::cancel::cancel;
    for status in ["uploading", "scanning"] {
        let id = writer.execute(
            "INSERT INTO smart_app_submissions (smart_app_id, owner_user_id, version, status, created_at)
             VALUES (42, 7, '2.0.0', ?, '2026-12-30 12:34:56.123456')",
            (status,),
        ).await.unwrap().last_insert_id;
        let path = id.to_string();
        let mut other = owner();
        other.0.id = 8;
        let denied = cancel(state, other, &path).await.unwrap_err();
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            denied.body_json()["detail"],
            "Smart app submission not found"
        );

        let response = cancel(state, owner(), &path)
            .await
            .map_err(|e| e.status())
            .unwrap();
        assert_eq!(
            response,
            json!({
                "id": id, "smartAppId": 42, "version": "2.0.0", "status": "cancelled",
                "error": "", "createdAt": "2026-12-30T12:34:56.123456"
            })
        );
        let repeated = cancel(state, owner(), &path).await.unwrap_err();
        assert_eq!(repeated.status(), StatusCode::CONFLICT);
        assert_eq!(
            repeated.body_json()["detail"],
            "Submission cannot be cancelled"
        );
    }
}

fn request(version: &str) -> Value {
    json!({
        "smartAppId":42,"name":"demo","displayName":"Demo","version":version,
        "filename":"demo.zip","sizeBytes":100,"sha256":"a".repeat(64),
        "summary":"Example","tags":["new_tag"],"releaseNotes":"Updated"
    })
}

async fn verify_submission(state: &SmartAppsState) -> i64 {
    let body = request("1.2.6");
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

    let grants: Vec<(i64, String)> = writer
        .fetch_all(
            "SELECT id, entity_id FROM resource_members WHERE resource_id = 42",
            (),
        )
        .await
        .unwrap();
    // The original writer grant must survive intact, including its row identity.
    assert_eq!(grants, [(1, "8".to_owned())]);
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
    // A lost commit acknowledgement must not discard the writer's staged assets,
    // even though the frozen reader cannot see this upload.
    let key = &row.staging_storage_key;
    assert!(!init::staging_unreferenced(state, Some(id), key).await);
    assert!(init::staging_unreferenced(state, Some(id + 1), key).await);
    let (published, release) = promote_submission(state, &row).await.unwrap();
    assert_eq!(published.display_name, "Updated demo");
    assert_eq!(published.latest_release_id, release.id);
    assert_ne!(release.id, 1);
    assert_eq!(release.version, "1.2.6");
    assert_eq!(release.release_notes, "Updated");
}

async fn promote_submission(
    state: &SmartAppsState,
    row: &Submission,
) -> Result<(PublishedSmartAppRow, ItemRelease), StatusCode> {
    promote_named_submission(state, row, "demo").await
}

async fn promote_named_submission(
    state: &SmartAppsState,
    row: &Submission,
    name: &str,
) -> Result<(PublishedSmartAppRow, ItemRelease), StatusCode> {
    let manifest = json!({"name":name,"version":row.version,"displayName":"Updated demo","description":"Example"});
    let app = checked_app(state, row, &manifest)
        .await
        .map_err(|e| e.status())?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            promote(
                tx,
                row,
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
}

async fn begin(state: &SmartAppsState, body: Value) -> Submission {
    let receipt = init::initialize(state, owner(), body)
        .await
        .map_err(|e| e.status())
        .unwrap();
    start_scan(state, receipt["submissionId"].as_i64().unwrap(), 7)
        .await
        .map_err(|e| e.status())
        .unwrap()
}

async fn verify_interleaved_sharing(state: &SmartAppsState, writer: &MysqlService) {
    let mut public = request("1.2.7");
    public["scope"] = json!("public");
    promote_submission(state, &begin(state, public).await)
        .await
        .unwrap();

    // A slower upload inherits access while the app is still public.
    let slow = begin(state, request("1.2.9")).await;
    let mut stale_public = request("1.3.0");
    stale_public["scope"] = json!("public");
    let stale_public = begin(state, stale_public).await;
    let mut restricted = request("1.2.8");
    restricted["scope"] = json!("restricted");
    restricted["targets"] = json!([{"entityType":"user","entityId":"10"}]);
    let (app, _) = promote_submission(state, &begin(state, restricted).await)
        .await
        .unwrap();
    assert_eq!(app.visibility, "restricted");

    assert!(matches!(
        promote_submission(state, &stale_public).await,
        Err(StatusCode::CONFLICT)
    ));
    let failure = conflict("Publication failed");
    assert!(
        reject(state, &stale_public, &failure)
            .await
            .map_err(|e| e.status())
            .unwrap()
    );
    let (published, _) = promote_submission(state, &slow).await.unwrap();
    // An ambiguous commit acknowledgement must not authorize deleting live objects.
    assert!(
        !reject(state, &slow, &failure)
            .await
            .map_err(|e| e.status())
            .unwrap()
    );
    assert_eq!(published.visibility, "restricted");
    let grants: Vec<String> = writer
        .fetch_all(
            "SELECT entity_id FROM resource_members WHERE resource_id=42",
            (),
        )
        .await
        .unwrap();
    assert_eq!(grants, ["10"]);

    verify_revoked_access(state, writer, published.latest_release_id).await;
}

async fn verify_revoked_access(state: &SmartAppsState, writer: &MysqlService, release_id: i64) {
    // A revocation between init and promotion must not be undone either.
    let pending = begin(state, request("1.2.10")).await;
    writer
        .execute("DELETE FROM resource_members WHERE resource_id=42", ())
        .await
        .unwrap();
    assert!(matches!(
        promote_submission(state, &pending).await,
        Err(StatusCode::UNPROCESSABLE_ENTITY)
    ));
    let latest: i64 = writer
        .fetch_one("SELECT latest_release_id FROM smart_apps WHERE id=42", ())
        .await
        .unwrap();
    assert_eq!(latest, release_id);
    let rolled_back: i64 = writer
        .fetch_one(
            "SELECT COUNT(*) FROM smart_app_releases WHERE smart_app_id=42 AND version='1.2.10'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(
        rolled_back, 0,
        "a rejected promotion must not leave a release"
    );
    let members: i64 = writer
        .fetch_one(
            "SELECT COUNT(*) FROM resource_members WHERE resource_id=42",
            (),
        )
        .await
        .unwrap();
    assert_eq!(members, 0);
}

async fn verify_version_checks(state: &SmartAppsState) {
    for (version, expected) in [
        ("1.2.5", "Smart app version already exists"),
        ("1.2.9+build", "Smart app version must be newer than latest"),
        ("1.2.9-rc.1", "Smart app version must be newer than latest"),
    ] {
        let err = init::initialize(state, owner(), request(version))
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::CONFLICT);
        assert_eq!(err.body_json()["detail"], expected);
    }
}

async fn verify_audited_versions(state: &SmartAppsState, writer: &MysqlService) {
    let candidate = |version: &str| {
        let mut body = request(version);
        body["smartAppId"] = json!(43);
        body["name"] = json!("drift");
        body
    };
    for version in ["1.2.9", "1.2.10+build", "1.2.10-rc.999"] {
        let result = init::initialize(state, owner(), candidate(version)).await;
        assert!(
            matches!(result, Err(e) if e.status() == StatusCode::CONFLICT),
            "must not accept {version} below or equal to 1.2.10"
        );
    }
    let active: i64 = writer
        .fetch_one("SELECT latest_release_id FROM smart_apps WHERE id=43", ())
        .await
        .unwrap();
    assert_eq!(active, 2, "validation must preserve the selected release");

    let row = begin(state, candidate("1.2.11")).await;
    let (app, release) = promote_named_submission(state, &row, "drift")
        .await
        .unwrap();
    assert_eq!(app.latest_release_id, release.id);
    assert_eq!(release.version, "1.2.11");

    // A zero pointer is not evidence of a new draft.
    writer
        .execute("UPDATE smart_apps SET latest_release_id=0 WHERE id=43", ())
        .await
        .unwrap();
    let error = init::initialize(state, owner(), candidate("1.2.12"))
        .await
        .unwrap_err();
    assert_eq!(error.status(), StatusCode::CONFLICT);
    writer
        .execute(
            "UPDATE smart_apps SET latest_release_id=? WHERE id=43",
            (release.id,),
        )
        .await
        .unwrap();
}

async fn verify_first_release(state: &SmartAppsState, writer: &MysqlService) {
    let mut body = request("1.0.0-rc.1");
    body["smartAppId"] = json!(45);
    body["name"] = json!("first");
    let row = begin(state, body).await;
    promote_named_submission(state, &row, "first")
        .await
        .unwrap();
    let selected: String = writer
        .fetch_one(
            "SELECT r.version FROM smart_apps a JOIN smart_app_releases r ON r.id=a.latest_release_id WHERE a.id=45",
            (),
        )
        .await
        .unwrap();
    assert_eq!(selected, "1.0.0-rc.1");
}

async fn verify_access(state: &SmartAppsState, writer: &MysqlService) {
    use crate::submissions::access::get_access;
    let replica = get_access(state, owner(), "42")
        .await
        .map_err(|e| e.status())
        .unwrap();
    assert_eq!(replica["version"], "1.2.5");
    assert_eq!(
        replica["targets"],
        json!([{"entityType":"user","entityId":"9","displayName":"Recipient"}])
    );
    let mut stranger = owner();
    stranger.0.id = 8;
    assert_eq!(
        get_access(state, stranger, "42")
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    verify_edits(state, writer).await;
}

async fn verify_edits(state: &SmartAppsState, writer: &MysqlService) {
    use crate::submissions::access::update_access;
    writer
        .execute(
            "INSERT INTO namespace (id,name,owner_user_id,visibility,description,is_active) \
             VALUES (1,'owned',7,'private','',1),(2,'other',8,'private','',1)",
            (),
        )
        .await
        .unwrap();
    let edit = Body(
        br#"{"scope":"restricted","targets":[
        {"entityType":"user","entityId":"7"},
        {"entityType":"namespace","entityId":"1","displayName":"spoof"},
        {"entityType":"namespace","entityId":"1"}
    ]}"#,
    );
    let updated = update_access(state, owner(), "42", edit)
        .await
        .map_err(|e| e.status())
        .unwrap();
    assert_eq!(updated["version"], "1.2.9");
    assert_eq!(
        updated["targets"],
        json!([{"entityType":"namespace","entityId":"1","displayName":"owned"}])
    );
    let denied =
        Body(br#"{"scope":"restricted","targets":[{"entityType":"namespace","entityId":"2"}]}"#);
    assert_eq!(
        update_access(state, owner(), "42", denied)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    const GRANTS: &str =
        "SELECT entity_id FROM resource_members WHERE resource_id=42 AND resource_type='SmartApp'";
    let saved: Vec<String> = writer.fetch_all(GRANTS, ()).await.unwrap();
    assert_eq!(saved, ["1"]);
    let private = update_access(state, owner(), "42", Body(br#"{"scope":"private"}"#))
        .await
        .map_err(|e| e.status())
        .unwrap();
    assert_eq!(private["scope"], "private");
    assert_eq!(private["targets"], json!([]));
    let saved: Vec<String> = writer.fetch_all(GRANTS, ()).await.unwrap();
    assert!(saved.is_empty());
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Reference-safe cleanup for persistent objects written by failed publications.
use super::*;
use wegent_python_compat::json_compat::python_json_value;
use wegent_storage::plugin_package::Storage;

fn is_referenced(release_key: Option<&str>, icon: &str, screenshots: &[Value], key: &str) -> bool {
    if key.starts_with("smart-apps/releases/") {
        return release_key == Some(key);
    }
    icon == key || screenshots.iter().any(|item| item.as_str() == Some(key))
}

/// Keys from `keys` that no release or catalog row references right now.
fn unreferenced_keys(
    keys: &[String],
    release_key: Option<&str>,
    icon: &str,
    screenshots: &[Value],
) -> Vec<String> {
    keys.iter()
        .filter(|key| !is_referenced(release_key, icon, screenshots, key))
        .cloned()
        .collect()
}

fn published_release_key(row: Option<MysqlRow>) -> Result<Option<String>, FastApiError> {
    row.map(|row| row.get_at::<String>(0).map_err(db))
        .transpose()
}

const CLEANUP_KEY: &str = "cleanupKeys";

fn cleanup_keys(metadata: &Value) -> Vec<String> {
    metadata
        .get(CLEANUP_KEY)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn with_cleanup_keys(metadata: &Value, keys: &[String]) -> Value {
    let mut updated = metadata.clone();
    if let Some(object) = updated.as_object_mut() {
        if keys.is_empty() {
            object.remove(CLEANUP_KEY);
        } else {
            object.insert(CLEANUP_KEY.to_owned(), json!(keys));
        }
    }
    updated
}

async fn delete_objects(
    storage: &Storage,
    keys: &[String],
    deadline: std::time::Instant,
) -> Vec<String> {
    let mut remaining = Vec::new();
    for key in keys {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        let deleted = !left.is_zero()
            && matches!(
                tokio::time::timeout(left, storage.delete(key)).await,
                Ok(Ok(()))
            );
        if !deleted {
            remaining.push(key.clone());
        }
    }
    remaining
}

async fn store_cleanup_keys(
    tx: &mut impl MysqlTransaction,
    submission_id: i64,
    keys: &[String],
) -> Result<(), FastApiError> {
    if keys.is_empty() {
        return Ok(());
    }
    let row: Option<MysqlRow> = tx
        .fetch_optional(
            "SELECT smart_app_submissions.metadata_json FROM smart_app_submissions WHERE smart_app_submissions.id = ? FOR UPDATE",
            (submission_id,),
        )
        .await
        .map_err(db)?;
    let Json(metadata): Json<Value> = match row {
        Some(row) => row.get_at(0).map_err(db)?,
        None => Json(json!({})),
    };
    let mut merged = cleanup_keys(&metadata);
    for key in keys {
        if !merged.iter().any(|existing| existing == key) {
            merged.push(key.clone());
        }
    }
    let updated = with_cleanup_keys(&metadata, &merged);
    tx.execute(
        "UPDATE smart_app_submissions SET metadata_json = ? WHERE smart_app_submissions.id = ?",
        (python_json_value(&updated), submission_id),
    )
    .await
    .map_err(db)?;
    Ok(())
}

/// Delete persistent objects created by a failed publication attempt once
/// nothing references them. While another submission for the app is pending,
/// the keys stay on the failed submission so a later flush deletes whatever
/// the retry did not reuse. The app row lock keeps a retry from starting to
/// use the keys mid-cleanup.
pub(super) async fn discard_failed_publication(
    state: &SmartAppsState,
    uid: i64,
    app_id: i64,
    submission_id: i64,
    version: &str,
    keys: &[String],
) -> Vec<String> {
    if keys.is_empty() {
        return Vec::new();
    }
    let storage = Storage::new().ok();
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(100 * attempt as u64)).await;
        }
        if discard_failed_publication_with(
            &state.mysql,
            uid,
            app_id,
            submission_id,
            version,
            keys,
            storage.as_ref(),
        )
        .await
        {
            return Vec::new();
        }
    }
    // Keep retrying after the request returns so a database outage cannot drop
    // the keys once complete finishes.
    let mysql = state.mysql.clone();
    let pending = keys.to_vec();
    tokio::spawn(async move {
        if !record_failed_cleanup(
            mysql,
            submission_id,
            pending.clone(),
            std::time::Duration::from_secs(2),
        )
        .await
        {
            tracing::warn!(
                submission_id,
                keys = ?pending,
                "failed publication cleanup could not record created objects"
            );
        }
    });
    keys.to_vec()
}

async fn record_failed_cleanup(
    mysql: brz_mysql::MysqlService,
    submission_id: i64,
    keys: Vec<String>,
    first_delay: std::time::Duration,
) -> bool {
    let mut delay = first_delay;
    for _ in 0..10 {
        tokio::time::sleep(delay).await;
        let saved = transaction_outcome::run(
            &mysql,
            async |tx| {
                store_cleanup_keys(tx, submission_id, &keys).await?;
                Ok(Completion::Commit(()))
            },
            FastApiError::unhandled,
        )
        .await
        .is_ok();
        if saved {
            return true;
        }
        delay = (delay * 2).min(std::time::Duration::from_secs(60));
    }
    false
}

async fn discard_failed_publication_with(
    mysql: &brz_mysql::MysqlService,
    uid: i64,
    app_id: i64,
    submission_id: i64,
    version: &str,
    keys: &[String],
    storage: Option<&Storage>,
) -> bool {
    if keys.is_empty() {
        return true;
    }
    transaction_outcome::run(
        mysql,
        async |tx| {
            let app: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_apps.icon_storage_key, smart_apps.screenshots_json FROM smart_apps WHERE smart_apps.id = ? FOR UPDATE",
                    (app_id,),
                )
                .await
                .map_err(db)?;
            let Some(app) = app else {
                return Ok(Completion::Rollback(()));
            };
            let pending: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_app_submissions.id FROM smart_app_submissions WHERE smart_app_submissions.owner_user_id = ? AND smart_app_submissions.smart_app_id = ? AND smart_app_submissions.id <> ? AND smart_app_submissions.status IN ('uploading', 'scanning') LIMIT 1",
                    (uid, app_id, submission_id),
                )
                .await
                .map_err(db)?;
            let release: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_app_releases.storage_key FROM smart_app_releases WHERE smart_app_releases.smart_app_id = ? AND smart_app_releases.version = ? LIMIT 1",
                    (app_id, version),
                )
                .await
                .map_err(db)?;
            let release_key = published_release_key(release)?;
            let icon: String = app.get_at(0).map_err(db)?;
            let Json(screenshots): Json<Value> = app.get_at(1).map_err(db)?;
            let screenshots = screenshots.as_array().map(Vec::as_slice).unwrap_or_default();
            let candidates = unreferenced_keys(keys, release_key.as_deref(), &icon, screenshots);
            let remaining = match (storage, pending.is_some()) {
                (Some(storage), false) => {
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                    delete_objects(storage, &candidates, deadline).await
                }
                _ => candidates,
            };
            if !remaining.is_empty() {
                store_cleanup_keys(tx, submission_id, &remaining).await?;
            }
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await
    .is_ok()
}

/// Delete deferred keys from earlier failed publications once the app has no
/// pending submission, so a retry can no longer reuse them.
pub(super) async fn flush_deferred_cleanup(state: &SmartAppsState, uid: i64, app_id: i64) {
    let storage = Storage::new().ok();
    flush_deferred_cleanup_with(&state.mysql, uid, app_id, storage.as_ref()).await;
}

async fn flush_deferred_cleanup_with(
    mysql: &brz_mysql::MysqlService,
    uid: i64,
    app_id: i64,
    storage: Option<&Storage>,
) {
    let _ = transaction_outcome::run(
        mysql,
        async |tx| {
            let app: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_apps.icon_storage_key, smart_apps.screenshots_json FROM smart_apps WHERE smart_apps.id = ? FOR UPDATE",
                    (app_id,),
                )
                .await
                .map_err(db)?;
            let Some(app) = app else {
                return Ok(Completion::Rollback(()));
            };
            let pending: Option<MysqlRow> = tx
                .fetch_optional(
                    "SELECT smart_app_submissions.id FROM smart_app_submissions WHERE smart_app_submissions.owner_user_id = ? AND smart_app_submissions.smart_app_id = ? AND smart_app_submissions.status IN ('uploading', 'scanning') LIMIT 1",
                    (uid, app_id),
                )
                .await
                .map_err(db)?;
            if pending.is_some() {
                return Ok(Completion::Rollback(()));
            }
            let rows: Vec<MysqlRow> = tx
                .fetch_all(
                    "SELECT smart_app_submissions.id, smart_app_submissions.version, smart_app_submissions.metadata_json FROM smart_app_submissions WHERE smart_app_submissions.owner_user_id = ? AND smart_app_submissions.smart_app_id = ?",
                    (uid, app_id),
                )
                .await
                .map_err(db)?;
            if rows.is_empty() {
                return Ok(Completion::Rollback(()));
            }
            let icon: String = app.get_at(0).map_err(db)?;
            let Json(screenshots): Json<Value> = app.get_at(1).map_err(db)?;
            let screenshots = screenshots.as_array().map(Vec::as_slice).unwrap_or_default();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            for row in rows {
                let id: i64 = row.get_at(0).map_err(db)?;
                let version: String = row.get_at(1).map_err(db)?;
                let Json(metadata): Json<Value> = row.get_at(2).map_err(db)?;
                let keys = cleanup_keys(&metadata);
                if keys.is_empty() {
                    continue;
                }
                let release: Option<MysqlRow> = tx
                    .fetch_optional(
                        "SELECT smart_app_releases.storage_key FROM smart_app_releases WHERE smart_app_releases.smart_app_id = ? AND smart_app_releases.version = ? LIMIT 1",
                        (app_id, version.as_str()),
                    )
                    .await
                    .map_err(db)?;
                let release_key = published_release_key(release)?;
                let candidates =
                    unreferenced_keys(&keys, release_key.as_deref(), &icon, screenshots);
                let remaining = match storage {
                    Some(storage) => delete_objects(storage, &candidates, deadline).await,
                    None => candidates,
                };
                let updated = with_cleanup_keys(&metadata, &remaining);
                tx.execute(
                    "UPDATE smart_app_submissions SET metadata_json = ? WHERE smart_app_submissions.id = ?",
                    (python_json_value(&updated), id),
                )
                .await
                .map_err(db)?;
            }
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await;
}

#[test]
fn failed_publication_cleanup_keeps_referenced_objects() {
    let icon = "smart-apps/assets/1/icon-abc.png";
    let screenshot = "smart-apps/assets/1/screenshot-1-def.png";
    let screenshots = vec![json!(screenshot)];
    let release = "smart-apps/releases/1/1.0.0/abcdef.zip";
    assert!(!is_referenced(None, icon, &screenshots, release));
    assert!(is_referenced(Some(release), icon, &screenshots, release));
    assert!(!is_referenced(
        Some("smart-apps/releases/1/1.0.0/other.zip"),
        icon,
        &screenshots,
        release
    ));
    assert!(is_referenced(None, icon, &screenshots, icon));
    assert!(is_referenced(None, icon, &screenshots, screenshot));
    assert!(!is_referenced(
        None,
        icon,
        &screenshots,
        "smart-apps/assets/1/icon-new.png"
    ));
}

#[cfg(test)]
async fn serve_object_deletes() -> (
    String,
    std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let deleted = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = std::sync::Arc::clone(&deleted);
    let server = tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let recorded = std::sync::Arc::clone(&recorded);
            tokio::spawn(async move {
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                if reader.read_line(&mut line).await.is_err() {
                    return;
                }
                loop {
                    let mut header = String::new();
                    match reader.read_line(&mut header).await {
                        Ok(0) | Err(_) => return,
                        Ok(_) if header == "\r\n" => break,
                        Ok(_) => {}
                    }
                }
                if let Some(path) = line.split_whitespace().nth(1) {
                    recorded.lock().unwrap().push(path.to_owned());
                }
                let mut socket = reader.into_inner();
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
            });
        }
    });
    (endpoint, deleted, server)
}

#[tokio::test]
async fn failed_publication_defers_cleanup_until_the_retry_settles() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Sql};

    let (endpoint, deleted, server) = serve_object_deletes().await;
    let storage = Storage::with_config(wegent_storage::minio_client::MinioConfig {
        endpoint,
        access_key: "test".into(),
        secret_key: "test".into(),
        bucket: "plugins".into(),
        region: "us-east-1".into(),
    })
    .unwrap();
    let pending = Arc::new(AtomicBool::new(true));
    let pending_in_fixture = Arc::clone(&pending);
    let keys = vec![
        "smart-apps/releases/1/1.0.0/abc.zip".to_owned(),
        "smart-apps/assets/1/icon-new.png".to_owned(),
    ];
    let stored = json!({"filename": "app.zip", "cleanupKeys": keys}).to_string();
    let db = MysqlRows::start_results_with_text_updates(move |sql| {
        if sql.contains("FROM smart_apps") {
            let row = vec![
                (
                    "smart_apps_icon_storage_key",
                    Sql::Text("smart-apps/assets/1/icon-old.png".into()),
                ),
                ("smart_apps_screenshots_json", Sql::Text("[]".into())),
            ];
            return (row.clone(), vec![row]);
        }
        if sql.contains("smart_app_submissions") && sql.contains("status IN") {
            let schema = vec![("smart_app_submissions_id", Sql::I64(10))];
            let rows = if pending_in_fixture.load(Ordering::SeqCst) {
                vec![schema.clone()]
            } else {
                vec![]
            };
            return (schema, rows);
        }
        if sql.contains("FROM smart_app_releases") {
            return (
                vec![("smart_app_releases_storage_key", Sql::Text(String::new()))],
                vec![],
            );
        }
        if sql.contains("smart_app_submissions.metadata_json")
            && sql.contains("smart_app_submissions.version")
        {
            let row = vec![
                ("smart_app_submissions_id", Sql::I64(9)),
                ("smart_app_submissions_version", Sql::Text("1.0.0".into())),
                (
                    "smart_app_submissions_metadata_json",
                    Sql::Text(stored.clone()),
                ),
            ];
            return (row.clone(), vec![row]);
        }
        if sql.contains("SELECT smart_app_submissions.metadata_json") {
            let row = vec![(
                "smart_app_submissions_metadata_json",
                Sql::Text("{\"filename\":\"app.zip\"}".into()),
            )];
            return (row.clone(), vec![row]);
        }
        (vec![], vec![])
    })
    .await;

    let settled =
        discard_failed_publication_with(&db.mysql, 7, 1, 9, "1.0.0", &keys, Some(&storage)).await;
    assert!(
        settled,
        "the cleanup transaction must record the deferred keys"
    );
    assert!(
        deleted.lock().unwrap().is_empty(),
        "cleanup must wait while a retry is pending"
    );
    assert!(
        db.requests()
            .iter()
            .any(|query| query.sql.contains("SET metadata_json = ?")),
        "deferred keys must be retained on the failed submission"
    );

    pending.store(false, Ordering::SeqCst);
    flush_deferred_cleanup_with(&db.mysql, 7, 1, Some(&storage)).await;
    let deleted = deleted.lock().unwrap().clone();
    assert_eq!(
        deleted.len(),
        2,
        "settled retry must release deferred objects: {deleted:?}"
    );
    assert!(deleted.iter().any(|path| path.ends_with("abc.zip")));
    assert!(deleted.iter().any(|path| path.ends_with("icon-new.png")));
    server.abort();
}

#[tokio::test]
async fn deferred_cleanup_releases_old_objects_after_a_different_digest_retry() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Sql};

    let (endpoint, deleted, server) = serve_object_deletes().await;
    let storage = Storage::with_config(wegent_storage::minio_client::MinioConfig {
        endpoint,
        access_key: "test".into(),
        secret_key: "test".into(),
        bucket: "plugins".into(),
        region: "us-east-1".into(),
    })
    .unwrap();
    let old_release = "smart-apps/releases/1/1.0.0/old.zip";
    let old_icon = "smart-apps/assets/1/icon-old.png";
    let stored = json!({"cleanupKeys": [old_release, old_icon]}).to_string();
    let db = MysqlRows::start_results_with_text_updates(move |sql| {
        if sql.contains("FROM smart_apps") {
            let row = vec![
                (
                    "smart_apps_icon_storage_key",
                    Sql::Text("smart-apps/assets/1/icon-retry.png".into()),
                ),
                ("smart_apps_screenshots_json", Sql::Text("[]".into())),
            ];
            return (row.clone(), vec![row]);
        }
        if sql.contains("smart_app_submissions") && sql.contains("status IN") {
            return (vec![("smart_app_submissions_id", Sql::I64(10))], vec![]);
        }
        if sql.contains("FROM smart_app_releases") {
            let row = vec![(
                "smart_app_releases_storage_key",
                Sql::Text("smart-apps/releases/1/1.0.0/new.zip".into()),
            )];
            return (row.clone(), vec![row]);
        }
        if sql.contains("smart_app_submissions.metadata_json")
            && sql.contains("smart_app_submissions.version")
        {
            let row = vec![
                ("smart_app_submissions_id", Sql::I64(9)),
                ("smart_app_submissions_version", Sql::Text("1.0.0".into())),
                (
                    "smart_app_submissions_metadata_json",
                    Sql::Text(stored.clone()),
                ),
            ];
            return (row.clone(), vec![row]);
        }
        (vec![], vec![])
    })
    .await;

    flush_deferred_cleanup_with(&db.mysql, 7, 1, Some(&storage)).await;
    let deleted = deleted.lock().unwrap().clone();
    assert_eq!(
        deleted.len(),
        2,
        "old objects must be released after a different digest retry: {deleted:?}"
    );
    assert!(deleted.iter().any(|path| path.ends_with("old.zip")));
    assert!(deleted.iter().any(|path| path.ends_with("icon-old.png")));
    server.abort();
}

#[tokio::test]
async fn failed_publication_cleanup_reports_keys_when_the_database_is_down() {
    let mysql =
        brz_mysql::MysqlService::connect_lazy("mysql://test:test@127.0.0.1:1/test").unwrap();
    let keys = vec!["smart-apps/releases/1/1.0.0/abc.zip".to_owned()];
    let recorded = discard_failed_publication_with(&mysql, 7, 1, 9, "1.0.0", &keys, None).await;
    assert!(
        !recorded,
        "a failed cleanup transaction must report the unrecorded keys to the caller"
    );
}

#[tokio::test]
async fn deferred_cleanup_keeps_retrying_recording_after_the_request_returns() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Sql};
    let db = MysqlRows::start_results_with_text_updates(|sql| {
        if sql.contains("SELECT smart_app_submissions.metadata_json") {
            let row = vec![(
                "smart_app_submissions_metadata_json",
                Sql::Text("{\"filename\":\"app.zip\"}".into()),
            )];
            return (row.clone(), vec![row]);
        }
        (vec![], vec![])
    })
    .await;
    let keys = vec!["smart-apps/releases/1/1.0.0/abc.zip".to_owned()];
    let saved = record_failed_cleanup(
        db.mysql.clone(),
        9,
        keys,
        std::time::Duration::from_millis(5),
    )
    .await;
    assert!(saved, "background retry must record the deferred keys");
    assert!(
        db.requests()
            .iter()
            .any(|query| query.sql.contains("SET metadata_json = ?"))
    );
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};

use super::ranges::{exact_ranges, fuzzy_query_text, fuzzy_ranges, VisibleModels};
use super::*;

pub(in crate::runtime_work::handler) const PAGE_SIZE: usize = 25;
const REVISION_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS provider_model_revision (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision TEXT NOT NULL
    );
    INSERT OR IGNORE INTO provider_model_revision VALUES (1, hex(randomblob(16)));
    CREATE TRIGGER IF NOT EXISTS provider_model_revision_insert AFTER INSERT ON providers
    BEGIN UPDATE provider_model_revision SET revision = hex(randomblob(16)); END;
    CREATE TRIGGER IF NOT EXISTS provider_model_revision_update AFTER UPDATE ON providers
    BEGIN UPDATE provider_model_revision SET revision = hex(randomblob(16)); END;
    CREATE TRIGGER IF NOT EXISTS provider_model_revision_delete AFTER DELETE ON providers
    BEGIN UPDATE provider_model_revision SET revision = hex(randomblob(16)); END;
";

pub(super) fn initialize(db: &mut Connection) -> Result<(), AppIpcError> {
    if !table_exists(db, "provider_model_revision").map_err(store_error)? {
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(store_error)?;
        tx.execute_batch(REVISION_SCHEMA).map_err(store_error)?;
        tx.commit().map_err(store_error)?;
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(in crate::runtime_work::handler) struct ModelPage {
    pub models: Vec<Value>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
enum Position {
    Exact { provider: String, ordinal: i64 },
    Fuzzy(i64),
}

#[derive(Deserialize, Serialize)]
struct Cursor {
    query: String,
    revision: String,
    position: Position,
}

fn invalid_cursor() -> AppIpcError {
    invalid_provider("Invalid ACP model cursor for this search")
}

pub(in crate::runtime_work::handler) fn search_page(
    name: &str,
    provider: Option<&str>,
    cursor: Option<&str>,
) -> Result<ModelPage, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return if cursor.is_some() {
            Err(invalid_cursor())
        } else {
            Ok(ModelPage::default())
        };
    }
    let mut db = provider_db()?;
    let overlay = if stale_models::should_check_provider(provider) {
        if cursor.is_none() {
            stale_models::ensure_antigravity_clean(&mut db, &path)?
        } else {
            // Avoid mutating `providers` while a caller is paging against an existing
            // cursor revision; detect stale overlay read-only and apply it in memory.
            stale_models::detect_stale_antigravity_models(&db, &path)?
        }
    } else {
        None
    };
    let snapshot = db.transaction().map_err(store_error)?;
    let page = page_from_with_overlay(&snapshot, name, provider, cursor, overlay.as_deref());
    drop(snapshot);
    if provider.is_none_or(|id| id == app_key::ID) {
        app_key::resume_cleanup(db)?;
    }
    page
}

#[cfg(test)]
fn page_from(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    cursor: Option<&str>,
) -> Result<ModelPage, AppIpcError> {
    page_from_with_overlay(db, name, provider, cursor, None)
}

fn page_from_with_overlay(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    cursor: Option<&str>,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<ModelPage, AppIpcError> {
    let query = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(name, provider)).map_err(store_error)?)
    );
    let revision = inventory::revision(db)?;
    let position = cursor
        .map(|encoded| {
            let decoded = URL_SAFE_NO_PAD
                .decode(encoded)
                .map_err(|_| invalid_cursor())?;
            let cursor: Cursor = serde_json::from_slice(&decoded).map_err(|_| invalid_cursor())?;
            if cursor.query != query {
                return Err(invalid_cursor());
            }
            if cursor.revision != revision {
                return Err(AppIpcError::new(
                    "configuration_changed",
                    "ACP model catalog changed. Start the search again.",
                ));
            }
            Ok(cursor.position)
        })
        .transpose()?;
    let mut visible = VisibleModels::new(db);
    if let Some(id) = provider {
        if visible.unavailable(id)? {
            return Ok(ModelPage::default());
        }
    }
    let first_page = position.is_none();
    let position = position.unwrap_or_else(|| Position::Exact {
        provider: String::new(),
        ordinal: -1,
    });
    let mut rows = collect_page(&mut visible, name, provider, position, overlay)?;
    if first_page && rows.is_empty() {
        rows = collect_page(&mut visible, name, provider, Position::Fuzzy(0), overlay)?;
    }
    let next_cursor = if rows.len() > PAGE_SIZE {
        rows.pop();
        let cursor = Cursor {
            query,
            revision,
            position: rows.last().expect("page must contain matches").1.clone(),
        };
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).map_err(store_error)?))
    } else {
        None
    };
    let models = rows.into_iter().map(|(value, _)| value).collect();
    Ok(ModelPage {
        models,
        next_cursor,
    })
}

// A hidden provider can fill a raw page. Advance by the last row read
// until there are enough visible results to decide whether a cursor is needed.
fn collect_page(
    visible: &mut VisibleModels<'_>,
    name: &str,
    provider: Option<&str>,
    mut after: Position,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    let mut kept = Vec::with_capacity(PAGE_SIZE + 1);
    loop {
        let batch = match &after {
            Position::Exact {
                provider: start,
                ordinal,
            } => exact_page(visible, name, provider, start, *ordinal)?,
            Position::Fuzzy(start) => fuzzy_page(visible, name, provider, *start)?,
        };
        let full_batch = batch.len() > PAGE_SIZE;
        if let Some((model, last)) = batch.last() {
            after = last.clone();
            // Skip the rest of a corrupt provider as one range. The cursor
            // returned to callers still refers to the last visible model.
            if full_batch && model.is_none() && visible.ends_hidden() {
                match &mut after {
                    Position::Exact { ordinal, .. } => *ordinal = i64::MAX,
                    Position::Fuzzy(rowid) => {
                        *rowid = visible.skip_hidden_tail(*rowid)?;
                    }
                }
            }
        }
        for (model, position) in batch {
            let Some(mut model) = model else { continue };
            if let Some(overlay) = overlay {
                if overlay.is_stale_payload(&model) {
                    continue;
                }
                overlay.normalize_payload(&mut model);
            }
            kept.push((model, position));
            if kept.len() > PAGE_SIZE {
                return Ok(kept);
            }
        }
        if !full_batch {
            return Ok(kept);
        }
    }
}

type Batch = Vec<(Option<Value>, Position)>;

fn exact_page(
    visible: &mut VisibleModels<'_>,
    name: &str,
    provider: Option<&str>,
    after: &str,
    ordinal: i64,
) -> Result<Batch, AppIpcError> {
    let db = visible.db;
    let mut statement = db
        .prepare_cached(if provider.is_some() {
            EXACT_SCOPED
        } else {
            EXACT
        })
        .map_err(store_error)?;
    let position = |item: super::ranges::Hit| {
        (
            item.model,
            Position::Exact {
                provider: item.provider,
                ordinal: item.ordinal,
            },
        )
    };
    if let Some(provider) = provider {
        let mut rows = statement
            .query(params![name, ordinal, PAGE_SIZE + 1, provider])
            .map_err(store_error)?;
        return Ok(visible
            .batch(&mut rows)?
            .into_iter()
            .map(position)
            .collect());
    }
    // Seek past the entire disabled provider, even for thousands of equal labels.
    let mut result = Vec::new();
    for (start, pos, end) in exact_ranges(db, after, ordinal)? {
        let mut rows = statement
            .query(params![name, start, pos, PAGE_SIZE + 1 - result.len(), end])
            .map_err(store_error)?;
        result.extend(visible.batch(&mut rows)?.into_iter().map(position));
        if result.len() > PAGE_SIZE {
            break;
        }
    }
    Ok(result)
}

// Cap both index ranges before merging so duplicate IDs and labels cannot
// force either branch to walk past the page while removing overlaps.
const EXACT: &str = "
    SELECT * FROM (
        SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
        WHERE provider_id < coalesce(?5, x'')
          AND model_id = ?1 COLLATE NOCASE AND (provider_id, ordinal) > (?2, ?3)
        ORDER BY provider_id, ordinal LIMIT ?4
    )
    UNION
    SELECT * FROM (
        SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
        WHERE provider_id < coalesce(?5, x'')
          AND label = ?1 COLLATE NOCASE AND (provider_id, ordinal) > (?2, ?3)
        ORDER BY provider_id, ordinal LIMIT ?4
    )
    ORDER BY provider_id, ordinal LIMIT ?4
";
const EXACT_SCOPED: &str = "
    SELECT * FROM (
        SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
        WHERE model_id = ?1 COLLATE NOCASE AND provider_id = ?4 AND ordinal > ?2
        ORDER BY ordinal LIMIT ?3
    )
    UNION
    SELECT * FROM (
        SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
        WHERE label = ?1 COLLATE NOCASE AND provider_id = ?4 AND ordinal > ?2
        ORDER BY ordinal LIMIT ?3
    )
    ORDER BY provider_id, ordinal LIMIT ?3
";

fn fuzzy_page(
    visible: &mut VisibleModels<'_>,
    name: &str,
    provider: Option<&str>,
    after: i64,
) -> Result<Batch, AppIpcError> {
    let db = visible.db;
    let mut statement = db
        .prepare_cached(super::ranges::FUZZY_QUERY)
        .map_err(store_error)?;
    let query = fuzzy_query_text(name, provider);
    let mut result = Vec::new();
    for (start, end) in fuzzy_ranges(db, after, provider.is_some())? {
        if start >= end {
            continue;
        }
        let mut rows = statement
            .query(params![query, start, PAGE_SIZE + 1 - result.len(), end])
            .map_err(store_error)?;
        result.extend(
            visible
                .batch(&mut rows)?
                .into_iter()
                .map(|item| (item.model, Position::Fuzzy(item.position))),
        );
        if result.len() > PAGE_SIZE {
            break;
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_legacy_snapshot_does_not_hide_later_matches() {
        crate::test_env::run_with_executor_home(async {
            let broken = AcpProvider {
                id: "acp-broken".into(),
                kind: "acp".into(),
                ..AcpProvider::opencode()
            };
            let healthy = AcpProvider::opencode();
            let available = Discovery::available_for_test();
            let mut stale = available.clone();
            stale.models = (0..=3 * PAGE_SIZE)
                .map(|n| ProviderModel {
                    id: format!("stale-{n}"),
                    ..available.models[0].clone()
                })
                .collect();
            persist_provider(&broken, &stale, None).unwrap();
            persist_provider(&healthy, &available, None).unwrap();
            let db = provider_db().unwrap();
            db.execute(
                "UPDATE providers SET snapshot = 'invalid', config=json_remove(config,'$.inventory') WHERE id = ?1",
                [&broken.id],
            )
            .unwrap();
            let check_matches = || {
                for query in ["Test model", "est"] {
                    let page = search_page(query, None, None).unwrap();
                    assert_eq!(page.models.len(), 1);
                    assert_eq!(page.models[0]["provider_instance_id"], healthy.id);
                    assert!(page.next_cursor.is_none());
                    assert_eq!(search(query, None).unwrap(), page.models);
                }
            };
            check_matches();
            assert_eq!(
                default_model(None).unwrap().unwrap()["provider_instance_id"],
                healthy.id
            );
            assert!(pinned_labels(&broken.id, "stale-0").unwrap().is_none());
            assert!(pinned_model(&broken.id, "stale-0").unwrap().is_none());
            assert!(default_model(Some(&broken.id)).unwrap().is_none());
            persist_provider(
                &broken,
                &stale,
                generation_in(&db, &broken.id).unwrap().as_deref(),
            )
            .unwrap();
            db.execute(
                "UPDATE provider_models SET payload='invalid' WHERE provider_id=?1",
                [&broken.id],
            )
            .unwrap();
            check_matches();
            persist_provider(
                &broken,
                &stale,
                generation_in(&db, &broken.id).unwrap().as_deref(),
            )
            .unwrap();
            db.execute(
                "UPDATE providers SET config='invalid' WHERE id=?1",
                [&broken.id],
            )
            .unwrap();
            db.execute(
                "INSERT INTO providers VALUES (?1,'invalid','invalid','broken')",
                [app_key::ID],
            )
            .unwrap();
            check_matches();
            assert!(pinned_labels(&broken.id, "stale-0").unwrap().is_none());
            for full in [true, false, false] {
                let (instances, models) = read_catalog(true, full).unwrap();
                assert!(instances
                    .iter()
                    .any(|p| p["id"] == healthy.id && p["available"] == true));
                for id in [&broken.id[..], app_key::ID] {
                    assert!(instances.iter().any(|p| p["id"] == id
                        && p["available"] == false
                        && p.get("executable").is_none()));
                }
                if full {
                    assert_eq!(models.len(), 1);
                    assert_eq!(models[0]["provider_instance_id"], healthy.id);
                }
            }
        });
    }

    #[test]
    fn model_pages_preserve_exact_priority_and_catalog_revision() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(TEST_PROVIDERS).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(SEARCH_SCHEMA).unwrap();
        initialize(&mut db).unwrap();
        let mut discovery = Discovery::default();
        for ordinal in 0..(2 * PAGE_SIZE + 1) {
            let model = format!("example-{ordinal}");
            let id = if ordinal % 2 == 0 { "Example" } else { &model };
            discovery.models.push(ProviderModel {
                id: id.into(),
                label: "Example".into(),
                is_default: false,
                family: None,
            });
        }
        db.execute(
            "INSERT INTO providers(id, config, snapshot) VALUES ('test-provider', '{}', ?1)",
            [serde_json::to_string(&discovery).unwrap()],
        )
        .unwrap();
        for (ordinal, entry) in discovery.models.iter().enumerate() {
            let model = format!("example-{ordinal}");
            let id = &entry.id;
            let payload = json!({"model_id":model}).to_string();
            db.execute(
                "INSERT INTO provider_models VALUES ('test-provider', ?1, ?2, 'Example', FALSE, ?3)",
                params![ordinal, id, payload],
            ).unwrap();
            insert_search_entry(
                &db,
                "test-provider",
                ordinal,
                &search_scope("test-provider"),
                id,
                "example",
            )
            .unwrap();
        }

        for query in ["example", "xam"] {
            let provider = Some("test-provider");
            let first = page_from(&db, query, provider, None).unwrap();
            assert_eq!(first.models.len(), PAGE_SIZE);
            assert!(page_from(&db, query, None, first.next_cursor.as_deref()).is_err());
            let second = page_from(&db, query, provider, first.next_cursor.as_deref()).unwrap();
            assert_eq!(second.models.len(), PAGE_SIZE);
            let last = page_from(&db, query, provider, second.next_cursor.as_deref()).unwrap();
            assert_eq!(last.models, [json!({"model_id":"example-50"})]);
            assert!(last.next_cursor.is_none());
            let actual = first
                .models
                .into_iter()
                .chain(second.models)
                .chain(last.models);
            assert!(actual
                .enumerate()
                .all(|(ordinal, model)| model["model_id"] == format!("example-{ordinal}")));
        }
        let exact = exact_matches(&db, "example", None).unwrap();
        assert_eq!(exact.len(), discovery.models.len());
        assert!(exact
            .iter()
            .enumerate()
            .all(|(n, m)| m["model_id"] == format!("example-{n}")));
        let unique = page_from(&db, "example-1", None, None).unwrap();
        assert_eq!(unique.models, [json!({"model_id":"example-1"})]);
        assert!(unique.next_cursor.is_none());

        let page = page_from(&db, "xam", None, None).unwrap();
        db.execute("UPDATE providers SET id = id", []).unwrap();
        assert!(page_from(&db, "xam", None, page.next_cursor.as_deref()).is_err());
    }
}

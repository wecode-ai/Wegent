// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};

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
    let revision: String = db
        .query_row(
            "SELECT revision FROM provider_model_revision WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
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
    if let Some(id) = provider {
        if unavailable(db, id)? {
            return Ok(ModelPage::default());
        }
    }
    let mut rows = match position {
        Some(Position::Exact {
            provider: after,
            ordinal,
        }) => collect_exact_page(db, name, provider, after, ordinal, overlay)?,
        Some(Position::Fuzzy(after)) => collect_fuzzy_page(db, name, provider, after, overlay)?,
        None => {
            let exact = collect_exact_page(db, name, provider, String::new(), -1, overlay)?;
            if exact.is_empty() {
                collect_fuzzy_page(db, name, provider, 0, overlay)?
            } else {
                exact
            }
        }
    };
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

fn collect_exact_page(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    mut after: String,
    mut ordinal: i64,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    let Some(overlay) = overlay else {
        return exact_page(db, name, provider, &after, ordinal);
    };
    let mut kept = Vec::with_capacity(PAGE_SIZE + 1);
    loop {
        let batch = exact_page(db, name, provider, &after, ordinal)?;
        let full_batch = batch.len() > PAGE_SIZE;
        let last_pos = batch.last().map(|(_, pos)| pos.clone());
        for mut item in batch {
            if !overlay.is_stale_payload(&item.0) {
                overlay.normalize_payload(&mut item.0);
                kept.push(item);
                if kept.len() > PAGE_SIZE {
                    return Ok(kept);
                }
            }
        }
        if !full_batch {
            return Ok(kept);
        }
        match last_pos {
            Some(Position::Exact {
                provider: next_provider,
                ordinal: next_ordinal,
            }) => {
                after = next_provider;
                ordinal = next_ordinal;
            }
            _ => return Ok(kept),
        }
    }
}

fn collect_fuzzy_page(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    mut after: i64,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    let Some(overlay) = overlay else {
        return fuzzy_page(db, name, provider, after);
    };
    let mut kept = Vec::with_capacity(PAGE_SIZE + 1);
    loop {
        let batch = fuzzy_page(db, name, provider, after)?;
        let full_batch = batch.len() > PAGE_SIZE;
        let last_pos = batch.last().map(|(_, pos)| pos.clone());
        for mut item in batch {
            if !overlay.is_stale_payload(&item.0) {
                overlay.normalize_payload(&mut item.0);
                kept.push(item);
                if kept.len() > PAGE_SIZE {
                    return Ok(kept);
                }
            }
        }
        if !full_batch {
            return Ok(kept);
        }
        match last_pos {
            Some(Position::Fuzzy(next_after)) => {
                after = next_after;
            }
            _ => return Ok(kept),
        }
    }
}

fn exact_page(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    after: &str,
    ordinal: i64,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    let mut statement = db
        .prepare_cached(if provider.is_some() {
            EXACT_SCOPED
        } else {
            EXACT
        })
        .map_err(store_error)?;
    let read = |row: &rusqlite::Row<'_>| {
        Ok((
            row.get::<_, String>(0)?,
            Position::Exact {
                provider: row.get(1)?,
                ordinal: row.get(2)?,
            },
        ))
    };
    if let Some(provider) = provider {
        return decode_rows(
            statement
                .query_map(params![name, ordinal, PAGE_SIZE + 1, provider], read)
                .map_err(store_error)?,
        );
    }
    // Seek past the entire disabled provider, even for thousands of equal labels.
    let mut result = Vec::new();
    for (start, pos, end) in exact_ranges(db, after, ordinal)? {
        let rows = statement
            .query_map(
                params![name, start, pos, PAGE_SIZE + 1 - result.len(), end],
                read,
            )
            .map_err(store_error)?;
        result.extend(decode_rows(rows)?);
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
        WHERE provider_id < coalesce(?5, x'') AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=provider_models.provider_id)
          AND model_id = ?1 COLLATE NOCASE AND (provider_id, ordinal) > (?2, ?3)
        ORDER BY provider_id, ordinal LIMIT ?4
    )
    UNION
    SELECT * FROM (
        SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
        WHERE provider_id < coalesce(?5, x'') AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=provider_models.provider_id)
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
    db: &Connection,
    name: &str,
    provider: Option<&str>,
    after: i64,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    let mut statement = db
        .prepare_cached(
            "SELECT model.payload, provider_model_search.rowid FROM provider_model_search
         CROSS JOIN provider_model_search_keys AS key ON key.rowid = provider_model_search.rowid
         CROSS JOIN provider_models AS model USING (provider_id, ordinal)
         WHERE provider_model_search MATCH ?1 AND provider_model_search.rowid > ?2
           AND provider_model_search.rowid <= ?4 AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=key.provider_id)
         ORDER BY provider_model_search.rowid LIMIT ?3",
        )
        .map_err(store_error)?;
    let query = fuzzy_query_text(name, provider);
    let mut result = Vec::new();
    for (start, end) in fuzzy_ranges(db, after)? {
        if start >= end {
            continue;
        }
        let rows = statement
            .query_map(
                params![query, start, PAGE_SIZE + 1 - result.len(), end],
                |row| Ok((row.get::<_, String>(0)?, Position::Fuzzy(row.get(1)?))),
            )
            .map_err(store_error)?;
        result.extend(decode_rows(rows)?);
        if result.len() > PAGE_SIZE {
            break;
        }
    }
    Ok(result)
}

fn decode_rows(
    rows: impl Iterator<Item = rusqlite::Result<(String, Position)>>,
) -> Result<Vec<(Value, Position)>, AppIpcError> {
    rows.map(|row| {
        let (value, position) = row.map_err(store_error)?;
        Ok((serde_json::from_str(&value).map_err(store_error)?, position))
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_pages_preserve_exact_priority_and_catalog_revision() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute("CREATE TABLE providers (id TEXT PRIMARY KEY)", [])
            .unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(SEARCH_SCHEMA).unwrap();
        initialize(&mut db).unwrap();
        inventory::initialize(&mut db).unwrap();
        db.execute("INSERT INTO providers VALUES ('test-provider')", [])
            .unwrap();
        for ordinal in 0..(2 * PAGE_SIZE + 1) {
            let model = format!("example-{ordinal}");
            let id = if ordinal % 2 == 0 { "Example" } else { &model };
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
        let unique = page_from(&db, "example-1", None, None).unwrap();
        assert_eq!(unique.models, [json!({"model_id":"example-1"})]);
        assert!(unique.next_cursor.is_none());

        let page = page_from(&db, "xam", None, None).unwrap();
        db.execute("UPDATE providers SET id = id", []).unwrap();
        assert!(page_from(&db, "xam", None, page.next_cursor.as_deref()).is_err());
    }
}

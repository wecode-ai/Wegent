// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[path = "model_index/ranges.rs"]
mod ranges;
use ranges::{exact_ranges, fuzzy_ranges, unavailable};

#[path = "model_index/page.rs"]
mod page;
pub(in crate::runtime_work::handler) use page::{search_page, ModelPage, PAGE_SIZE};

const SCHEMA: &str = "
    CREATE TABLE provider_models (
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        label TEXT NOT NULL,
        is_default INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (provider_id, ordinal)
    ) WITHOUT ROWID;
    CREATE INDEX provider_models_id ON provider_models(model_id COLLATE NOCASE, provider_id);
    CREATE INDEX provider_models_label ON provider_models(label COLLATE NOCASE, provider_id);
    CREATE INDEX provider_models_default ON provider_models(provider_id, is_default DESC, ordinal);
";

const PINNED_INDEX_SCHEMA: &str = "
    CREATE INDEX IF NOT EXISTS provider_models_pinned
        ON provider_models(provider_id, model_id COLLATE BINARY, ordinal)
";

const APPROVAL_CAPABILITIES_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS provider_approval_capabilities (
        provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
        auto_review INTEGER
    ) WITHOUT ROWID
";

const SEARCH_SCHEMA: &str = "
    CREATE TABLE provider_model_search_keys (
        rowid INTEGER PRIMARY KEY,
        provider_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        UNIQUE (provider_id, ordinal),
        FOREIGN KEY (provider_id, ordinal) REFERENCES provider_models(provider_id, ordinal)
            ON DELETE CASCADE
    );
    CREATE VIRTUAL TABLE provider_model_search USING fts5 (
        scope, model_id, label, tokenize='trigram case_sensitive 1',
        content='', contentless_delete=1
    );
    CREATE TRIGGER provider_model_search_remove AFTER DELETE ON provider_model_search_keys
    BEGIN
        DELETE FROM provider_model_search WHERE rowid = OLD.rowid;
    END;
";

pub(super) fn table_exists(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = ?1 AND type = 'table')",
        [name],
        |row| row.get(0),
    )
}

fn initialize_pinned_index(db: &Connection) -> Result<(), AppIpcError> {
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema
             WHERE name = 'provider_models_pinned' AND type = 'index')",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if !exists {
        db.execute(PINNED_INDEX_SCHEMA, []).map_err(store_error)?;
    }
    Ok(())
}

fn initialize_approval_capabilities(db: &Connection) -> Result<(), AppIpcError> {
    if table_exists(db, "provider_approval_capabilities").map_err(store_error)? {
        return Ok(());
    }
    db.execute(APPROVAL_CAPABILITIES_SCHEMA, [])
        .map_err(store_error)?;
    let has_snapshot: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('providers') WHERE name = 'snapshot')",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if has_snapshot {
        db.execute(
            "INSERT OR REPLACE INTO provider_approval_capabilities (provider_id, auto_review)
             SELECT id,
                 CASE
                     WHEN json_valid(snapshot) THEN
                         CASE json_type(snapshot, '$.capabilities.autoReview')
                             WHEN 'true' THEN 1
                             WHEN 'false' THEN 0
                             ELSE NULL
                         END
                     ELSE NULL
                 END
             FROM providers",
            [],
        )
        .map_err(store_error)?;
    }
    Ok(())
}

pub(super) fn initialize(db: &mut Connection) -> Result<(), AppIpcError> {
    db.pragma_update(None, "foreign_keys", true)
        .map_err(store_error)?;
    page::initialize(db)?;
    inventory::initialize(db)?;
    if table_exists(db, "provider_model_search").map_err(store_error)? {
        initialize_pinned_index(db)?;
        if !table_exists(db, "provider_approval_capabilities").map_err(store_error)? {
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(store_error)?;
            initialize_approval_capabilities(&tx)?;
            tx.commit().map_err(store_error)?;
        }
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    if table_exists(&tx, "provider_model_search").map_err(store_error)? {
        initialize_pinned_index(&tx)?;
        initialize_approval_capabilities(&tx)?;
        return tx.commit().map_err(store_error);
    }
    let has_models = table_exists(&tx, "provider_models").map_err(store_error)?;
    if !has_models {
        tx.execute_batch(SCHEMA).map_err(store_error)?;
    }
    initialize_pinned_index(&tx)?;
    initialize_approval_capabilities(&tx)?;
    tx.execute_batch(SEARCH_SCHEMA).map_err(store_error)?;
    if has_models {
        let mut statement = tx
            .prepare("SELECT provider_id, ordinal, model_id, label FROM provider_models")
            .map_err(store_error)?;
        let mut rows = statement.query([]).map_err(store_error)?;
        while let Some(row) = rows.next().map_err(store_error)? {
            let provider: String = row.get(0).map_err(store_error)?;
            let ordinal: usize = row.get(1).map_err(store_error)?;
            let model_id: String = row.get(2).map_err(store_error)?;
            let label: String = row.get(3).map_err(store_error)?;
            insert_search_entry(
                &tx,
                &provider,
                ordinal,
                &search_scope(&provider),
                &model_id,
                &label,
            )?;
        }
    } else {
        let mut providers = tx
            .prepare("SELECT config, snapshot FROM providers")
            .map_err(store_error)?;
        let rows = providers
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(store_error)?;
        for row in rows {
            let (config, snapshot) = row.map_err(store_error)?;
            let provider: AcpProvider = serde_json::from_str(&config).map_err(store_error)?;
            let discovery = inventory::migrate_discovery(snapshot.as_bytes());
            replace(&tx, &provider, &discovery)?;
        }
    }
    tx.commit().map_err(store_error)
}

pub(super) fn replace(
    db: &rusqlite::Transaction<'_>,
    provider: &AcpProvider,
    discovery: &Discovery,
) -> Result<(), AppIpcError> {
    inventory::replace(db, &provider.id, discovery)?;
    let auto_review = discovery
        .capabilities
        .get("autoReview")
        .and_then(Value::as_bool)
        .map(i64::from);
    db.execute(
        "INSERT OR REPLACE INTO provider_approval_capabilities (provider_id, auto_review)
         VALUES (?1, ?2)",
        params![provider.id, auto_review],
    )
    .map_err(store_error)?;
    db.execute(
        "DELETE FROM provider_models WHERE provider_id = ?1",
        [&provider.id],
    )
    .map_err(store_error)?;
    let mut insert = db.prepare_cached(
        "INSERT INTO provider_models (provider_id, ordinal, model_id, label, is_default, payload)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)"
    ).map_err(store_error)?;
    let scope = search_scope(&provider.id);
    for (ordinal, model) in provider.public_models(discovery).enumerate() {
        let model_id = model["model_id"].as_str().ok_or_else(invalid_model)?;
        let label = model["label"].as_str().ok_or_else(invalid_model)?;
        insert
            .execute(params![
                provider.id,
                ordinal,
                model_id,
                label,
                model["is_default"].as_bool(),
                model.to_string()
            ])
            .map_err(store_error)?;
        insert_search_entry(db, &provider.id, ordinal, &scope, model_id, label)?;
    }
    Ok(())
}

fn invalid_model() -> AppIpcError {
    invalid_provider("ACP model has no ID or label")
}

fn insert_search_entry(
    db: &Connection,
    provider: &str,
    ordinal: usize,
    scope: &str,
    model_id: &str,
    label: &str,
) -> Result<(), AppIpcError> {
    let row_id: i64 = db
        .prepare_cached(
            "INSERT INTO provider_model_search_keys (provider_id, ordinal)
             VALUES (?1, ?2) RETURNING rowid",
        )
        .map_err(store_error)?
        .query_row(params![provider, ordinal], |row| row.get(0))
        .map_err(store_error)?;
    db.prepare_cached(
        "INSERT INTO provider_model_search (rowid, scope, model_id, label) VALUES (?1, ?2, ?3, ?4)",
    )
    .map_err(store_error)?
    .execute(params![
        row_id,
        scope,
        search_text(&model_id.to_lowercase()),
        search_text(&label.to_lowercase())
    ])
    .map_err(store_error)?;
    Ok(())
}

// A marked byte encodes as one trigram, even for a one-byte query. The marker
// also aligns matches to byte boundaries, and hexadecimal escapes NUL and punctuation.
pub(super) fn search_text(text: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(text.len() * 3);
    for byte in text.bytes() {
        encoded.push('x');
        encoded.push(HEX[(byte >> 4) as usize] as char);
        encoded.push(HEX[(byte & 15) as usize] as char);
    }
    encoded
}

pub(super) fn search_scope(provider: &str) -> String {
    // A second marker matches the whole provider rather than a prefix or substring.
    format!("z{}z", search_text(provider))
}

fn apply_stale_overlay(
    mut models: Vec<Value>,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Vec<Value> {
    let Some(overlay) = overlay else {
        return models;
    };
    models.retain_mut(|model| {
        if overlay.is_stale_payload(model) {
            return false;
        }
        overlay.normalize_payload(model);
        true
    });
    models
}

pub(in crate::runtime_work::handler) fn search(
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(Vec::new());
    }
    let mut db = provider_db()?;
    let overlay = if stale_models::should_check_provider(provider) {
        stale_models::ensure_antigravity_clean(&mut db, &path)?
    } else {
        None
    };
    let snapshot = db.transaction().map_err(store_error)?;
    let matched = apply_stale_overlay(
        exact_matches(&snapshot, name, provider)?,
        overlay.as_deref(),
    );
    let matched = if matched.is_empty() {
        apply_stale_overlay(
            fuzzy_matches(&snapshot, name, provider)?,
            overlay.as_deref(),
        )
    } else {
        matched
    };
    drop(snapshot);
    if provider.is_none_or(|id| id == app_key::ID) {
        app_key::resume_cleanup(db)?;
    }
    Ok(matched)
}

pub(in crate::runtime_work::handler) fn pinned_model(
    provider: &str,
    model_id: &str,
) -> Result<Option<Value>, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(None);
    }
    let mut db = provider_db()?;
    let overlay = if provider == ANTIGRAVITY_ID {
        let overlay = stale_models::ensure_antigravity_clean(&mut db, &path)?;
        if overlay
            .as_deref()
            .is_some_and(|overlay| overlay.is_stale(model_id))
        {
            return Ok(None);
        }
        overlay
    } else {
        None
    };
    let mut model = pinned_model_detail_from(&db, provider, model_id)?;
    if let (Some(model), Some(overlay)) = (model.as_mut(), overlay.as_deref()) {
        if overlay.is_promoted_default(model_id) {
            model["is_default"] = json!(true);
        }
    }
    Ok(model)
}

const PINNED_MODEL_DETAIL_QUERY: &str = "
    SELECT
        model.label,
        json_extract(provider.config, '$.label'),
        model.is_default,
        COALESCE(json_extract(provider.config, '$.kind'), ''),
        caps.auto_review
    FROM provider_models AS model INDEXED BY provider_models_pinned
    JOIN providers AS provider ON provider.id = model.provider_id
    LEFT JOIN provider_approval_capabilities AS caps ON caps.provider_id = model.provider_id
    WHERE model.model_id = ?1 COLLATE BINARY AND model.provider_id = ?2
      AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?2)
    ORDER BY model.ordinal LIMIT 1
";

fn pinned_model_detail_from(
    db: &Connection,
    provider: &str,
    model_id: &str,
) -> Result<Option<Value>, AppIpcError> {
    db.query_row(
        PINNED_MODEL_DETAIL_QUERY,
        params![model_id, provider],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<i64>>(4)?,
            ))
        },
    )
    .optional()
    .map_err(store_error)?
    .map(
        |(label, provider_label, is_default, provider_kind, auto_review)| {
            let approvals =
                supported_command_approvals_for(&provider_kind, auto_review.map(|flag| flag != 0));
            Ok(json!({
                "runtime": "acp", "provider": provider, "provider_instance_id": provider,
                "model_id": model_id, "local_model_id": model_id, "label": label,
                "account_label": provider_label, "is_default": is_default,
                "supported_permission_modes": ["full-access"],
                "supported_command_approvals": approvals,
            }))
        },
    )
    .transpose()
}

const PINNED_MODEL_QUERY: &str = "
    SELECT model.label, json_extract(provider.config, '$.label')
    FROM provider_models AS model INDEXED BY provider_models_pinned
    JOIN providers AS provider ON provider.id = model.provider_id
    WHERE model.model_id = ?1 COLLATE BINARY AND model.provider_id = ?2
      AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?2)
    ORDER BY model.ordinal LIMIT 1
";

struct PinnedModel {
    label: String,
    provider_label: String,
}

pub(in crate::runtime_work::handler) fn pinned_labels(
    provider: &str,
    model_id: &str,
) -> Result<Option<(String, String)>, AppIpcError> {
    Ok(read_pinned_model(provider, model_id)?.map(|model| (model.label, model.provider_label)))
}

fn read_pinned_model(provider: &str, model_id: &str) -> Result<Option<PinnedModel>, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(None);
    }
    let mut db = provider_db()?;
    if provider == ANTIGRAVITY_ID
        && stale_models::ensure_antigravity_clean(&mut db, &path)?
            .as_deref()
            .is_some_and(|overlay| overlay.is_stale(model_id))
    {
        return Ok(None);
    }
    pinned_model_from(&db, provider, model_id)
}

fn pinned_model_from(
    db: &Connection,
    provider: &str,
    model_id: &str,
) -> Result<Option<PinnedModel>, AppIpcError> {
    // Discovery can attach every provider alias to one payload. Routing only needs scalar fields.
    db.query_row(PINNED_MODEL_QUERY, params![model_id, provider], |row| {
        Ok(PinnedModel {
            label: row.get(0)?,
            provider_label: row.get(1)?,
        })
    })
    .optional()
    .map_err(store_error)
}

fn exact_matches(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    let mut statement = db
        .prepare_cached(exact_query(provider.is_some()))
        .map_err(store_error)?;
    let mut result = Vec::new();
    let mut read = |args: &[&dyn rusqlite::ToSql]| -> Result<(), AppIpcError> {
        let rows = statement
            .query_map(args, |row| row.get::<_, String>(0))
            .map_err(store_error)?;
        for row in rows {
            result.push(serde_json::from_str(&row.map_err(store_error)?).map_err(store_error)?);
        }
        Ok(())
    };
    if let Some(provider) = provider {
        read(&[&name, &provider])?;
    } else {
        for (start, pos, end) in exact_ranges(db, "", -1)? {
            read(&[&name, &start, &pos, &end])?;
        }
    }
    Ok(result)
}

fn exact_query(scoped: bool) -> &'static str {
    // A scoped OR predicate can scan every model for the selected provider.
    // Merge the two indexed ranges while returning each row only once.
    // Resolve the indexed key first. A separate NOT EXISTS predicate is
    // evaluated for every duplicate label, even for a disabled provider.
    if scoped {
        "SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
         WHERE model_id = ?1 COLLATE NOCASE AND provider_id =
           (SELECT ?2 WHERE NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?2))
         UNION ALL
         SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
         WHERE label = ?1 COLLATE NOCASE AND model_id != ?1 COLLATE NOCASE AND provider_id =
           (SELECT ?2 WHERE NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?2))
         ORDER BY provider_id, ordinal"
    } else {
        "SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
         WHERE provider_id < coalesce(?4, x'') AND (provider_id, ordinal) > (?2, ?3)
           AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=provider_models.provider_id) AND model_id = ?1 COLLATE NOCASE
         UNION ALL
         SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
         WHERE provider_id < coalesce(?4, x'') AND (provider_id, ordinal) > (?2, ?3)
           AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=provider_models.provider_id) AND label = ?1 COLLATE NOCASE AND model_id != ?1 COLLATE NOCASE
         ORDER BY provider_id, ordinal"
    }
}

fn fuzzy_query_text(name: &str, provider: Option<&str>) -> String {
    let phrase = format!(
        "{{model_id label}} : \"{}\"",
        search_text(&name.to_lowercase())
    );
    match provider {
        Some(provider) => format!("scope : \"{}\" AND {phrase}", search_scope(provider)),
        None => phrase,
    }
}

fn fuzzy_matches(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    if let Some(id) = provider {
        if unavailable(db, id)? {
            return Ok(Vec::new());
        }
    }
    let query = fuzzy_query_text(name, provider);
    let [(lo, hi), (second_lo, second_hi)] = fuzzy_ranges(db, 0)?;
    let mut statement = db.prepare_cached(FUZZY_QUERY).map_err(store_error)?;
    let rows = statement
        .query_map(params![query, lo, hi, second_lo, second_hi], |row| {
            row.get::<_, String>(0)
        })
        .map_err(store_error)?;
    rows.map(|row| serde_json::from_str(&row.map_err(store_error)?).map_err(store_error))
        .collect()
}

const FUZZY_QUERY: &str = "
    WITH spans(lo, hi) AS (VALUES (?2, ?3), (?4, ?5))
    SELECT model.payload FROM spans CROSS JOIN provider_model_search
    CROSS JOIN provider_model_search_keys AS key ON key.rowid = provider_model_search.rowid
    CROSS JOIN provider_models AS model USING (provider_id, ordinal)
    WHERE spans.lo < spans.hi AND provider_model_search MATCH ?1
      AND provider_model_search.rowid > spans.lo AND provider_model_search.rowid <= spans.hi
      AND NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=key.provider_id)
    ORDER BY key.provider_id, key.ordinal
";

pub(in crate::runtime_work::handler) fn default_model(
    provider: Option<&str>,
) -> Result<Option<Value>, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(None);
    }
    let mut db = provider_db()?;
    let overlay = if stale_models::should_check_provider(provider) {
        stale_models::ensure_antigravity_clean(&mut db, &path)?
    } else {
        None
    };
    default_from_with_overlay(&db, provider, overlay.as_deref())
}

#[cfg(test)]
fn default_from(db: &Connection, provider: Option<&str>) -> Result<Option<Value>, AppIpcError> {
    default_from_with_overlay(db, provider, None)
}

fn default_from_with_overlay(
    db: &Connection,
    provider: Option<&str>,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Option<Value>, AppIpcError> {
    if let Some(provider) = provider {
        return default_for_provider(db, provider, overlay);
    }
    let first: Option<String> = db
        .query_row(
            "SELECT provider_id FROM provider_inventory WHERE has_models = 1 ORDER BY provider_id LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(store_error)?;
    let Some(provider) = first else {
        return Ok(None);
    };
    let another: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM provider_inventory WHERE has_models = 1 AND provider_id > ?1)",
            [&provider],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if another {
        return Ok(None);
    }
    default_for_provider(db, &provider, overlay)
}

fn default_for_provider(
    db: &Connection,
    provider: &str,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Option<Value>, AppIpcError> {
    if let Some(overlay) = overlay.filter(|_| provider == ANTIGRAVITY_ID) {
        let mut query = db
            .prepare_cached(
                "SELECT model_id, payload, is_default FROM provider_models WHERE provider_id = ?1
                 ORDER BY is_default DESC, ordinal",
            )
            .map_err(store_error)?;
        let mut rows = query
            .query_map([provider], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })
            .map_err(store_error)?;
        let mut kept: Vec<(String, bool)> = Vec::with_capacity(2);
        while let Some(row) = rows.next().transpose().map_err(store_error)? {
            let (model_id, payload, is_default) = row;
            if overlay.is_stale(&model_id) {
                continue;
            }
            kept.push((payload, is_default));
            if kept.len() == 2 {
                break;
            }
        }
        let Some((payload, _)) = kept.first() else {
            return Ok(None);
        };
        if kept.get(1).is_some_and(|(_, is_default)| *is_default) {
            return Ok(None);
        }
        let mut model: Value = serde_json::from_str(payload).map_err(store_error)?;
        overlay.normalize_payload(&mut model);
        return Ok(Some(model));
    }
    let mut query = db
        .prepare_cached(
            "SELECT payload, is_default FROM provider_models WHERE provider_id =
               (SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?1))
             ORDER BY is_default DESC, ordinal LIMIT 2",
        )
        .map_err(store_error)?;
    let mut rows = query
        .query_map([provider], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
        })
        .map_err(store_error)?;
    let Some((payload, _)) = rows.next().transpose().map_err(store_error)? else {
        return Ok(None);
    };
    if rows
        .next()
        .transpose()
        .map_err(store_error)?
        .is_some_and(|(_, is_default)| is_default)
    {
        return Ok(None);
    }
    serde_json::from_str(&payload)
        .map(Some)
        .map_err(store_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_selection_uses_both_indexes_and_updates_with_provider_metadata() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL);",
        )
        .unwrap();
        let provider = AcpProvider::antigravity();
        let discovery = Discovery {
            models: vec![
                ProviderModel {
                    id: "Alpha".into(),
                    label: "BETA".into(),
                    is_default: false,
                    family: None,
                },
                ProviderModel {
                    id: "beta".into(),
                    label: "Beta".into(),
                    is_default: true,
                    family: None,
                },
            ],
            ..Discovery::default()
        };
        db.execute(
            "INSERT INTO providers VALUES (?1, ?2, ?3)",
            params![
                provider.id,
                serde_json::to_string(&provider).unwrap(),
                serde_json::to_string(&discovery).unwrap(),
            ],
        )
        .unwrap();

        initialize(&mut db).unwrap();
        let exact = exact_matches(&db, "BeTa", Some(&provider.id)).unwrap();
        assert_eq!(exact.len(), 2);
        assert_eq!(exact[0]["model_id"], "Alpha");
        assert_eq!(exact[1]["model_id"], "beta");
        assert_eq!(
            default_from(&db, None).unwrap().unwrap()["model_id"],
            "beta"
        );

        let mut query = db
            .prepare(&format!("EXPLAIN QUERY PLAN {}", exact_query(true)))
            .unwrap();
        let plan = query
            .query_map(params!["BeTa", provider.id], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("SEARCH provider_models USING INDEX provider_models_id"),
            "{plan}"
        );
        assert!(
            plan.contains("SEARCH provider_models USING INDEX provider_models_label"),
            "{plan}"
        );

        assert!(default_from(&db, Some("missing")).unwrap().is_none());
        assert_eq!(
            default_from(&db, Some(&provider.id)).unwrap().unwrap()["model_id"],
            "beta"
        );

        drop(query);
        let other = AcpProvider::opencode();
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO providers VALUES (?1, ?2, ?3)",
            params![
                other.id,
                serde_json::to_string(&other).unwrap(),
                serde_json::to_string(&discovery).unwrap(),
            ],
        )
        .unwrap();
        replace(&tx, &other, &discovery).unwrap();
        tx.commit().unwrap();
        assert!(default_from(&db, None).unwrap().is_none());
        assert_eq!(
            default_from(&db, Some(&other.id)).unwrap().unwrap()["provider_instance_id"],
            other.id
        );

        let tx = db.transaction().unwrap();
        replace(&tx, &provider, &Discovery::default()).unwrap();
        replace(&tx, &other, &Discovery::default()).unwrap();
        tx.commit().unwrap();
        assert!(exact_matches(&db, "beta", None).unwrap().is_empty());
        assert!(default_from(&db, None).unwrap().is_none());
    }

    #[test]
    fn pinned_model_uses_exact_instance_and_native_id_without_reading_other_rows() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("providers.sqlite");
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                r#"CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL);
                   INSERT INTO providers VALUES
                   ('one', '{"label":"First instance"}'), ('two', '{"label":"Second instance"}');"#,
            )
            .unwrap();
            db.execute_batch(SCHEMA).unwrap();
            db.execute_batch(SEARCH_SCHEMA).unwrap();
            db.execute_batch(
                r#"INSERT INTO provider_models VALUES
                   ('one', 0, 'SHARED', 'Uppercase model', TRUE, 'broken payload'),
                   ('one', 1, 'Shared', 'First exact model', FALSE, 'broken payload'),
                   ('one', 2, 'Shared', 'Later exact model', FALSE, 'broken payload'),
                   ('one', 3, 'other', 'Shared', FALSE, 'broken payload'),
                   ('two', 0, 'Shared', 'Second instance model', TRUE, 'broken payload');"#,
            )
            .unwrap();
        }
        initialize(&mut Connection::open(&path).unwrap()).unwrap();
        let mut db = Connection::open(&path).unwrap();
        initialize(&mut db).unwrap();

        for (provider, id, label, provider_label) in [
            ("one", "Shared", "First exact model", "First instance"),
            ("one", "SHARED", "Uppercase model", "First instance"),
            ("two", "Shared", "Second instance model", "Second instance"),
        ] {
            let model = pinned_model_from(&db, provider, id).unwrap().unwrap();
            assert_eq!(model.label, label);
            assert_eq!(model.provider_label, provider_label);
        }
        assert!(pinned_model_from(&db, "one", "shared").unwrap().is_none());
        assert!(pinned_model_from(&db, "missing", "Shared")
            .unwrap()
            .is_none());

        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {PINNED_MODEL_QUERY}"))
            .unwrap()
            .query_map(["Shared", "one"], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("USING INDEX provider_models_pinned (provider_id=? AND model_id=?)")
                && !plan.contains("TEMP B-TREE"),
            "{plan}"
        );
    }

    #[test]
    fn pinned_model_detail_projects_supported_command_approvals_in_one_indexed_query() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL);",
        )
        .unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(
            r#"INSERT INTO providers VALUES
               ('agy-auto', '{"label":"Antigravity","kind":"antigravity"}', '{"capabilities":{"autoReview":true}}'),
               ('agy-no-auto', '{"label":"Antigravity","kind":"antigravity"}', '{"capabilities":{"autoReview":false}}'),
               ('acp-opencode', '{"label":"OpenCode","kind":"opencode"}', '{"capabilities":{"autoReview":false}}');
               INSERT INTO provider_models VALUES
               ('agy-auto', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('agy-no-auto', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('acp-opencode', 0, 'm1', 'Model 1', TRUE, '{}');"#,
        )
        .unwrap();
        initialize(&mut db).unwrap();
        db.execute(
            "UPDATE providers SET snapshot = 'corrupted snapshot must not be parsed'",
            [],
        )
        .unwrap();

        let auto_model = pinned_model_detail_from(&db, "agy-auto", "m1")
            .unwrap()
            .unwrap();
        assert_eq!(auto_model["is_default"], json!(true));
        assert_eq!(
            auto_model["supported_command_approvals"],
            json!(["manual", "ai", "automatic"])
        );
        let no_auto = pinned_model_detail_from(&db, "agy-no-auto", "m1")
            .unwrap()
            .unwrap();
        assert_eq!(
            no_auto["supported_command_approvals"],
            json!(["manual", "automatic"])
        );
        let opencode = pinned_model_detail_from(&db, "acp-opencode", "m1")
            .unwrap()
            .unwrap();
        assert_eq!(opencode["supported_command_approvals"], json!([]));

        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {PINNED_MODEL_DETAIL_QUERY}"))
            .unwrap()
            .query_map(["m1", "agy-auto"], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("USING INDEX provider_models_pinned (provider_id=? AND model_id=?)")
                && !plan.contains("TEMP B-TREE"),
            "{plan}"
        );
    }

    #[test]
    fn approval_capabilities_migration_isolates_corrupted_snapshots() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL);",
        )
        .unwrap();
        db.execute_batch(SCHEMA).unwrap();
        db.execute_batch(SEARCH_SCHEMA).unwrap();
        db.execute_batch(
            r#"INSERT INTO providers VALUES
               ('agy-corrupt', '{"label":"Antigravity","kind":"antigravity"}', '{not valid json'),
               ('agy-empty', '{"label":"Antigravity","kind":"antigravity"}', ''),
               ('agy-nonbool', '{"label":"Antigravity","kind":"antigravity"}', '{"capabilities":{"autoReview":1}}'),
               ('agy-healthy', '{"label":"Antigravity","kind":"antigravity"}', '{"capabilities":{"autoReview":true}}'),
               ('agy-no-auto', '{"label":"Antigravity","kind":"antigravity"}', '{"capabilities":{"autoReview":false}}'),
               ('acp-opencode', '{"label":"OpenCode","kind":"opencode"}', '{also corrupt');
               INSERT INTO provider_models VALUES
               ('agy-corrupt', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('agy-empty', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('agy-nonbool', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('agy-healthy', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('agy-no-auto', 0, 'm1', 'Model 1', TRUE, '{}'),
               ('acp-opencode', 0, 'm1', 'Model 1', TRUE, '{}');"#,
        )
        .unwrap();

        initialize(&mut db).unwrap();

        let stored_auto_review = |provider_id: &str| -> Option<i64> {
            db.query_row(
                "SELECT auto_review FROM provider_approval_capabilities WHERE provider_id = ?1",
                [provider_id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(stored_auto_review("agy-healthy"), Some(1));
        assert_eq!(stored_auto_review("agy-no-auto"), Some(0));
        for isolated_provider in ["agy-corrupt", "agy-empty", "agy-nonbool", "acp-opencode"] {
            assert_eq!(stored_auto_review(isolated_provider), None);
        }

        assert_eq!(
            pinned_model_detail_from(&db, "agy-healthy", "m1")
                .unwrap()
                .unwrap()["supported_command_approvals"],
            json!(["manual", "ai", "automatic"])
        );
        assert_eq!(
            pinned_model_detail_from(&db, "agy-no-auto", "m1")
                .unwrap()
                .unwrap()["supported_command_approvals"],
            json!(["manual", "automatic"])
        );
        for fallback_provider in ["agy-corrupt", "agy-empty", "agy-nonbool"] {
            assert_eq!(
                pinned_model_detail_from(&db, fallback_provider, "m1")
                    .unwrap()
                    .unwrap()["supported_command_approvals"],
                json!(["manual", "ai", "automatic"])
            );
        }
        assert_eq!(
            pinned_model_detail_from(&db, "acp-opencode", "m1")
                .unwrap()
                .unwrap()["supported_command_approvals"],
            json!([])
        );
    }

    #[test]
    fn fuzzy_lookup_migrates_legacy_models_and_uses_fts_literal_queries() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL);",
        )
        .unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let label = "Alpha İ界 🙂%_+\"\0 END";
        for provider_id in ["provider", "provider-extra"] {
            db.execute(
                "INSERT INTO providers VALUES (?1, '{}', '{}')",
                [provider_id],
            )
            .unwrap();
            db.execute(
                "INSERT INTO provider_models VALUES (?1, 0, 'first', ?2, TRUE, ?3)",
                params![
                    provider_id,
                    label,
                    json!({"provider": provider_id}).to_string()
                ],
            )
            .unwrap();
        }

        initialize(&mut db).unwrap();
        for query in ["I\u{307}", "界", "🙂%", "%_+\"\0", "\0", "PhA", "RS"] {
            let matches = fuzzy_matches(&db, query, Some("provider")).unwrap();
            assert_eq!(matches, [json!({"provider": "provider"})], "{query:?}");
        }
        assert!(fuzzy_matches(&db, "界X", None).unwrap().is_empty());
        assert!(fuzzy_matches(&db, "界", Some("Provider"))
            .unwrap()
            .is_empty());
        assert_eq!(
            fuzzy_matches(&db, "界", None).unwrap(),
            [
                json!({"provider": "provider"}),
                json!({"provider": "provider-extra"}),
            ]
        );

        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {FUZZY_QUERY}"))
            .unwrap()
            .query_map(
                params![
                    format!("label : \"{}\"", search_text("界")),
                    0,
                    i64::MAX,
                    0,
                    0
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("provider_model_search VIRTUAL TABLE INDEX"),
            "{plan}"
        );
        assert!(plan.contains("SEARCH model USING PRIMARY KEY"), "{plan}");
        assert!(!plan.contains("SCAN model"), "{plan}");

        db.execute("DELETE FROM providers WHERE id = 'provider'", [])
            .unwrap();
        let stale_keys: i64 = db
            .query_row(
                "SELECT count(*) FROM provider_model_search WHERE provider_model_search MATCH ?1",
                [format!("scope : \"{}\"", search_scope("provider"))],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stale_keys, 0);
    }

    #[test]
    fn discovery_rollback_preserves_existing_fuzzy_matches() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL);",
        )
        .unwrap();
        initialize(&mut db).unwrap();
        let provider = AcpProvider::antigravity();
        db.execute(
            "INSERT INTO providers VALUES (?1, '{}', '{}')",
            [&provider.id],
        )
        .unwrap();
        let discovery = |ids: &[&str]| Discovery {
            models: ids
                .iter()
                .map(|id| ProviderModel {
                    id: (*id).into(),
                    label: (*id).into(),
                    is_default: false,
                    family: None,
                })
                .collect(),
            ..Discovery::default()
        };
        {
            let tx = db.transaction().unwrap();
            replace(&tx, &provider, &discovery(&["prior-model"])).unwrap();
            tx.commit().unwrap();
        }
        db.execute_batch(
            "CREATE TRIGGER reject_search_insert BEFORE INSERT ON provider_model_search_keys
             WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'blocked index'); END;",
        )
        .unwrap();
        {
            let tx = db.transaction().unwrap();
            assert!(replace(&tx, &provider, &discovery(&["next-model", "rejected"])).is_err());
        }
        assert!(fuzzy_matches(&db, "next", None).unwrap().is_empty());
        assert_eq!(
            fuzzy_matches(&db, "prior", None).unwrap()[0]["model_id"],
            "prior-model"
        );
    }
}

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

// The existing triggers change this token on every provider write. Billing-only
// edits preserve it; never cache billing or credentials with the model summary.
pub(super) fn revision(db: &Connection) -> Result<String, AppIpcError> {
    db.query_row(
        "SELECT revision FROM provider_model_revision WHERE id=1",
        [],
        |r| r.get(0),
    )
    .map_err(store_error)
}

pub(super) struct Summary {
    pub generation: String,
    pub status: Discovery,
}

struct Catalog {
    entries: Vec<(Arc<AcpProvider>, Arc<Summary>)>,
    invalid: Vec<String>,
}

struct Cache {
    revision: String,
    entries: BTreeMap<String, Arc<Summary>>,
    generations: BTreeMap<String, String>,
    catalog: Option<Arc<Catalog>>,
    catalog_dirty: bool,
    corrections: u64,
    defaults: Option<Defaults>,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache {
    revision: String::new(),
    entries: BTreeMap::new(),
    generations: BTreeMap::new(),
    catalog: None,
    catalog_dirty: false,
    corrections: 0,
    defaults: None,
});

fn cached(revision: &str, id: &str) -> Result<Option<Arc<Summary>>, AppIpcError> {
    let cache = CACHE.lock().map_err(store_error)?;
    Ok(if cache.revision == revision {
        cache.entries.get(id).cloned()
    } else {
        None
    })
}

// A private SQLite database has no persistent file to reopen. Its revision
// must not evict corrections from the executor's shared provider catalog.
fn has_backing_file(db: &Connection) -> bool {
    // rusqlite returns Some("") for private databases and None for non-UTF-8 paths.
    db.path() != Some("")
}

fn update_cache<T>(revision: &str, update: impl FnOnce(&mut Cache) -> T) -> Result<T, AppIpcError> {
    // Drop the previous catalog after releasing the lock.
    let _old;
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision != revision {
        _old = std::mem::replace(
            &mut *cache,
            Cache {
                revision: revision.to_owned(),
                entries: BTreeMap::new(),
                generations: BTreeMap::new(),
                catalog: None,
                catalog_dirty: false,
                corrections: 0,
                defaults: None,
            },
        );
    }
    Ok(update(&mut cache))
}

fn remember(
    db: &Connection,
    revision: &str,
    id: &str,
    summary: Summary,
) -> Result<Arc<Summary>, AppIpcError> {
    if !has_backing_file(db) {
        return Ok(Arc::new(summary));
    }
    update_cache(revision, |cache| {
        // A full decode can detect corruption that a same-length edit hides
        // from the compact summary. Never republish the stale summary.
        if let Some(existing) = cache.entries.get(id) {
            if summary.status.error.as_deref() != Some("invalid_provider_snapshot")
                || existing.status.error.as_deref() == Some("invalid_provider_snapshot")
            {
                return existing.clone();
            }
            cache.catalog_dirty = true;
            cache.corrections += 1;
            cache.defaults = None;
        }
        let value = Arc::new(summary);
        cache.entries.insert(id.to_owned(), value.clone());
        value
    })
}

pub(super) fn generation(db: &Connection, id: &str) -> Result<Option<String>, AppIpcError> {
    if id == app_key::ID {
        return Ok(lookup(db, id)?.map(|info| info.generation.clone()));
    }
    let _snapshot = if db.is_autocommit() {
        Some(db.unchecked_transaction().map_err(store_error)?)
    } else {
        None
    };
    let token = revision(db)?;
    {
        let cache = CACHE.lock().map_err(store_error)?;
        if cache.revision == token {
            if let Some(value) = cache
                .entries
                .get(id)
                .map(|info| &info.generation)
                .or_else(|| cache.generations.get(id))
            {
                return Ok(Some(value.clone()));
            }
        }
    }
    // A binding check needs only the version, even for pre-summary rows.
    let sql = if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        "SELECT generation FROM providers INDEXED BY providers_binding WHERE id=?1"
    } else {
        "SELECT coalesce(CASE WHEN json_valid(config) THEN json_extract(config,'$.inventory.generation') END,generation) FROM providers WHERE id=?1"
    };
    let value: Option<String> = db
        .query_row(sql, [id], |row| row.get(0))
        .optional()
        .map_err(store_error)?;
    if let Some(value) = value.as_ref().filter(|_| has_backing_file(db)) {
        update_cache(&token, |cache| {
            cache.generations.insert(id.to_owned(), value.clone());
        })?;
    }
    Ok(value)
}

// Only carry summaries over a known single-provider commit. An external
// writer or an older reader with a different token still forces a fresh read.
pub(super) fn commit_change(
    tx: rusqlite::Transaction<'_>,
    before: String,
    id: &str,
    verified: Option<app_key::ReadVersion>,
    discovery: Option<&Discovery>,
) -> Result<(), AppIpcError> {
    let after = revision(&tx)?;
    if let Some(read) = verified {
        read.commit(tx)?;
    } else {
        tx.commit().map_err(store_error)?;
    }
    // Never hold the cache lock over I/O or report a committed write as failed.
    if let Ok(mut cache) = CACHE.lock() {
        if cache.revision == before && before != after {
            cache.revision = after;
            cache.entries.remove(id);
            cache.generations.remove(id);
            if let Some(defaults) = &mut cache.defaults {
                defaults.update(
                    id,
                    discovery.is_some_and(|d| d.error.is_none() && !d.models.is_empty()),
                );
            }
            cache.catalog_dirty = true;
        }
    }
    Ok(())
}

// Keep the full non-App-Key snapshot readable by older executors. Its first
// config column can serve the small status and generation without loading
// model data. Older writers replace config on save or write a small error
// snapshot on logout. octet_length reads the SQLite record header only.
pub(super) fn config(
    provider: &AcpProvider,
    discovery: &Discovery,
    generation: &str,
    bytes: usize,
) -> Result<String, AppIpcError> {
    let mut config = serde_json::to_value(provider).map_err(store_error)?;
    config["inventory"] =
        json!({"status":compact(discovery),"generation":generation,"bytes":bytes});
    Ok(config.to_string())
}

// A preview install can already have summaries and an invalidation fence.
// Read them without installing any schema. Its snapshot trigger discards
// the old summary on refresh.
fn projection(db: &Connection) -> Result<String, AppIpcError> {
    const STATUS: &str = "CASE WHEN NOT json_valid(p.config) THEN 'invalid'
        WHEN json_extract(p.config,'$.inventory.bytes')=octet_length(p.snapshot)
        THEN json_extract(p.config,'$.inventory.status') ELSE p.snapshot END";
    if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        Ok(format!(
            "SELECT p.id,p.config,CASE WHEN json_valid(p.config) THEN coalesce(i.status,{STATUS}) ELSE 'invalid' END,
            coalesce(i.invalidated_generation,p.generation),i.has_models
            FROM providers p INDEXED BY providers_binding
            LEFT JOIN provider_inventory i ON i.provider_id=p.id"
        ))
    } else {
        Ok(format!("SELECT p.id,p.config,{STATUS},
            coalesce(CASE WHEN json_valid(p.config) THEN json_extract(p.config,'$.inventory.generation') END,p.generation),NULL FROM providers p"))
    }
}

// SQLite has already stepped to the row. Serialize only the CPU work of
// decoding a large legacy snapshot, never the database read or a warm hit.
fn read_summary(
    db: &Connection,
    row: &rusqlite::Row<'_>,
    token: &str,
    id: &str,
) -> Result<Arc<Summary>, AppIpcError> {
    static LARGE_DECODE: Mutex<()> = Mutex::new(());
    let raw = row
        .get_ref(2)
        .map_err(store_error)?
        .as_bytes()
        .map_err(store_error)?;
    let indexed = row.get::<_, Option<bool>>(4).map_err(store_error)?;
    let generation = row.get(3).map_err(store_error)?;
    let _guard = if raw.len() > 4096 {
        let guard = LARGE_DECODE.lock().map_err(store_error)?;
        if let Some(info) = cached(token, id)? {
            return Ok(info);
        }
        Some(guard)
    } else {
        None
    };
    let mut status = compact(&migrate_discovery(raw));
    if let Some(indexed) = indexed {
        status.indexed_models = indexed;
    }
    remember(db, token, id, Summary { generation, status })
}

pub(super) fn compact(discovery: &Discovery) -> Discovery {
    Discovery {
        error: discovery.error.clone(),
        capabilities: discovery.capabilities.clone(),
        indexed_models: discovery.indexed_models || !discovery.models.is_empty(),
        ..Discovery::default()
    }
}

// Read the token and row in the same SQLite snapshot, even on a cold cache.
pub(super) fn lookup(db: &Connection, id: &str) -> Result<Option<Arc<Summary>>, AppIpcError> {
    let _snapshot = if db.is_autocommit() {
        Some(db.unchecked_transaction().map_err(store_error)?)
    } else {
        None
    };
    let token = revision(db)?;
    if let Some(entry) = cached(&token, id)? {
        return Ok(Some(entry));
    }
    let sql = format!("{} WHERE p.id=?1", projection(db)?);
    let mut statement = db.prepare_cached(&sql).map_err(store_error)?;
    let mut rows = statement.query([id]).map_err(store_error)?;
    rows.next()
        .map_err(store_error)?
        .map(|row| read_summary(db, row, &token, id))
        .transpose()
}

impl Summary {
    fn unavailable(&self) -> bool {
        self.status.error.is_some() || !self.status.indexed_models
    }
}

// Search the same summaries as the catalog. Batch cache misses so older
// snapshots are decoded once per revision, not once per match or page.
fn summaries(
    db: &Connection,
    token: &str,
    ids: &[&str],
) -> Result<BTreeMap<String, Arc<Summary>>, AppIpcError> {
    let mut result = BTreeMap::new();
    let mut missing = Vec::new();
    for &id in ids {
        if let Some(info) = cached(token, id)? {
            result.insert(id.to_owned(), info);
        } else {
            missing.push(id);
        }
    }
    if !missing.is_empty() {
        let sql = format!(
            "{} WHERE p.id IN (SELECT value FROM json_each(?1))",
            projection(db)?
        );
        let mut stmt = db.prepare_cached(&sql).map_err(store_error)?;
        let mut rows = stmt
            .query([serde_json::to_string(&missing).map_err(store_error)?])
            .map_err(store_error)?;
        while let Some(row) = rows.next().map_err(store_error)? {
            let id: String = row.get(0).map_err(store_error)?;
            let summary = read_summary(db, row, token, &id)?;
            result.insert(id, summary);
        }
    }
    Ok(result)
}

pub(super) fn hidden_providers(db: &Connection, ids: &[&str]) -> Result<Vec<String>, AppIpcError> {
    let found = summaries(db, &revision(db)?, ids)?;
    Ok(ids
        .iter()
        .filter(|&&id| found.get(id).is_none_or(|s| s.unavailable()))
        .map(|&id| id.to_owned())
        .collect())
}

pub(super) fn unavailable(db: &Connection, id: &str) -> Result<bool, AppIpcError> {
    if id == app_key::ID {
        match app_key::billing(db) {
            Err(e) if e.code == "invalid_billing" => return Ok(true),
            Err(e) => return Err(e),
            Ok(_) => {}
        }
    }
    Ok(lookup(db, id)?.is_some_and(|info| info.unavailable()))
}

// The model index and ordinary snapshots are replaced together. For legacy
// rows without a summary, use that index until a catalog read validates the
// snapshot. A pinned lookup must never decode the entire catalog.
pub(super) fn pinned_unavailable(db: &Connection, id: &str) -> Result<bool, AppIpcError> {
    if id == app_key::ID {
        return unavailable(db, id);
    }
    if let Some(info) = cached(&revision(db)?, id)? {
        return Ok(info.unavailable());
    }
    // Preview databases may have an explicit invalidation despite stale index rows.
    if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        return unavailable(db, id);
    }
    let hidden = db
        .query_row(
            "SELECT CASE WHEN NOT json_valid(config) THEN 1
             WHEN json_type(config,'$.inventory') IS NULL THEN 0
             ELSE json_extract(config,'$.inventory.bytes') IS NOT octet_length(snapshot)
               OR json_extract(config,'$.inventory.status.error') IS NOT NULL
               OR json_extract(config,'$.inventory.status.indexed_models') IS NOT 1
             END FROM providers WHERE id=?1",
            [id],
            |row| row.get::<_, bool>(0),
        )
        .optional()
        .map_err(store_error)?;
    Ok(hidden != Some(false))
}

// Keep the validated prefix even when a new provider sorts before it.
// App Key eligibility depends on live billing, so return two ordinary
// candidates plus App Key when present.
#[derive(Default)]
struct Defaults {
    ids: std::collections::BTreeSet<String>,
    after: Option<String>,
}

impl Defaults {
    fn update(&mut self, id: &str, visible: bool) {
        if self.after.as_deref().is_some_and(|last| id > last) {
            return;
        }
        if visible {
            self.ids.insert(id.to_owned());
        } else {
            self.ids.remove(id);
        }
    }
}

pub(super) fn default_candidates(db: &Connection) -> Result<Vec<String>, AppIpcError> {
    let token = revision(db)?;
    let (mut ids, mut after, corrections) = {
        let cache = CACHE.lock().map_err(store_error)?;
        match cache.defaults.as_ref().filter(|_| cache.revision == token) {
            Some(c) => (
                c.ids.iter().take(3).cloned().collect::<Vec<_>>(),
                c.after.clone(),
                cache.corrections,
            ),
            None => (
                Vec::new(),
                Some(String::new()),
                if cache.revision == token {
                    cache.corrections
                } else {
                    0
                },
            ),
        }
    };
    let mut ordinary = ids.iter().filter(|id| id.as_str() != app_key::ID).count();
    if after.is_none() || ordinary >= 2 {
        return Ok(ids);
    }
    let mut next = db.prepare_cached(
        "SELECT provider_id FROM provider_models WHERE provider_id > ?1 ORDER BY provider_id LIMIT 1",
    ).map_err(store_error)?;
    while ordinary < 2 {
        after = next
            .query_row([&after], |row| row.get::<_, String>(0))
            .optional()
            .map_err(store_error)?;
        let Some(id) = &after else {
            break;
        };
        if id != app_key::ID {
            if unavailable(db, id)? {
                continue;
            }
            ordinary += 1;
        }
        ids.push(id.clone());
    }
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision == token && cache.corrections == corrections {
        cache.defaults = Some(Defaults {
            ids: ids.iter().cloned().collect(),
            after,
        });
    }
    Ok(ids)
}

pub(super) fn cleanup_generation(db: &Connection) -> Result<Option<String>, AppIpcError> {
    Ok(lookup(db, app_key::ID)?
        .filter(|s| s.status.error.as_deref() == Some("app_key_unavailable"))
        .map(|s| s.generation.clone()))
}

// Keep broken configuration out of the execution path. The settings list
// can report the affected primary key without trusting the stored command.
fn read_provider(
    row: &rusqlite::Row<'_>,
    invalid: &mut Vec<String>,
) -> Result<Option<AcpProvider>, AppIpcError> {
    let id: String = row.get(0).map_err(store_error)?;
    let config = row
        .get_ref(1)
        .map_err(store_error)?
        .as_bytes()
        .map_err(store_error)?;
    match serde_json::from_slice::<AcpProvider>(config) {
        Ok(provider)
            if id == provider.id && (id == app_key::ID) == (provider.kind == app_key::ID) =>
        {
            Ok(Some(provider))
        }
        _ => {
            invalid.push(id);
            Ok(None)
        }
    }
}

pub(super) fn visit(
    db: &Connection,
    include_models: bool,
    mut consume: impl FnMut(AcpProvider, Discovery, &str) -> Result<(), AppIpcError>,
) -> Result<Vec<String>, AppIpcError> {
    let token = revision(db)?;
    if include_models {
        return visit_full(db, &token, consume);
    }
    let (previous, dirty, corrections) = {
        let cache = CACHE.lock().map_err(store_error)?;
        (
            cache.catalog.clone().filter(|_| cache.revision == token),
            cache.catalog_dirty,
            cache.corrections,
        )
    };
    if let Some(catalog) = previous.as_ref().filter(|_| !dirty) {
        for (provider, info) in catalog.entries.iter() {
            consume(
                provider.as_ref().clone(),
                info.status.clone(),
                &info.generation,
            )?;
        }
        return Ok(catalog.invalid.clone());
    }
    // Keep the previous sorted catalog off the write path. Reuse a parsed
    // config only if its exact summary survived all intervening commits.
    let mut prior = previous
        .iter()
        .flat_map(|catalog| catalog.entries.iter())
        .peekable();
    let mut providers = Vec::new();
    let mut query = db
        .prepare("SELECT id,config FROM providers ORDER BY id")
        .map_err(store_error)?;
    let mut rows = query.query([]).map_err(store_error)?;
    let mut invalid = Vec::new();
    while let Some(row) = rows.next().map_err(store_error)? {
        let id = row
            .get_ref(0)
            .map_err(store_error)?
            .as_str()
            .map_err(store_error)?;
        while prior.next_if(|(old, _)| old.id.as_str() < id).is_some() {}
        if let Some((old, info)) = prior.next_if(|(old, _)| old.id == id) {
            if cached(&token, id)?.is_some_and(|current| Arc::ptr_eq(&current, info)) {
                providers.push(old.clone());
                continue;
            }
        }
        if let Some(provider) = read_provider(row, &mut invalid)? {
            providers.push(Arc::new(provider));
        }
    }
    let ids = providers.iter().map(|p| p.id.as_str()).collect::<Vec<_>>();
    let mut found = summaries(db, &token, &ids)?;
    let mut catalog = Vec::with_capacity(providers.len());
    let mut defaults = Defaults::default();
    for provider in providers {
        let info = found
            .remove(&provider.id)
            .ok_or_else(|| invalid_provider("Missing ACP provider summary"))?;
        consume(
            provider.as_ref().clone(),
            info.status.clone(),
            &info.generation,
        )?;
        if !info.unavailable() {
            defaults.ids.insert(provider.id.clone());
        }
        catalog.push((provider, info));
    }
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision == token && cache.corrections == corrections {
        cache.defaults = Some(defaults);
        cache.catalog = Some(Arc::new(Catalog {
            entries: catalog,
            invalid: invalid.clone(),
        }));
        cache.catalog_dirty = false;
    }
    Ok(invalid)
}

// Ordinary providers retain their native snapshot. Decode it directly for
// the full catalog instead of reading a larger public JSON payload per model.
fn visit_full(
    db: &Connection,
    token: &str,
    mut consume: impl FnMut(AcpProvider, Discovery, &str) -> Result<(), AppIpcError>,
) -> Result<Vec<String>, AppIpcError> {
    let skipped = {
        let cache = CACHE.lock().map_err(store_error)?;
        let mut ids = BTreeMap::new();
        if cache.revision == token {
            ids.extend(
                cache
                    .entries
                    .iter()
                    .filter(|(_, info)| {
                        info.status.error.as_deref() == Some("invalid_provider_snapshot")
                    })
                    .map(|(id, info)| (id.clone(), info.clone())),
            );
        }
        ids
    };
    let mut query = db
        .prepare(
            "SELECT id,config,
         CASE WHEN id NOT IN (SELECT value FROM json_each(?1)) THEN snapshot END,
         CASE WHEN id NOT IN (SELECT value FROM json_each(?1)) THEN generation END
         FROM providers ORDER BY id",
        )
        .map_err(store_error)?;
    let mut skip_ids = skipped.keys().map(String::as_str).collect::<Vec<_>>();
    skip_ids.push(app_key::ID);
    let mut rows = query
        .query([serde_json::to_string(&skip_ids).map_err(store_error)?])
        .map_err(store_error)?;
    let mut invalid = Vec::new();
    while let Some(row) = rows.next().map_err(store_error)? {
        let Some(provider) = read_provider(row, &mut invalid)? else {
            continue;
        };
        if matches!(
            row.get_ref(2).map_err(store_error)?,
            rusqlite::types::ValueRef::Null
        ) {
            let info = match skipped.get(&provider.id) {
                Some(info) => info.clone(),
                None => lookup(db, &provider.id)?
                    .ok_or_else(|| invalid_provider("Missing ACP provider summary"))?,
            };
            consume(provider, info.status.clone(), &info.generation)?;
        } else {
            let discovery = migrate_discovery(
                row.get_ref(2)
                    .map_err(store_error)?
                    .as_bytes()
                    .map_err(store_error)?,
            );
            let generation: String = row.get(3).map_err(store_error)?;
            if discovery.error.as_deref() == Some("invalid_provider_snapshot")
                || cached(token, &provider.id)?.is_none()
            {
                remember(
                    db,
                    token,
                    &provider.id,
                    Summary {
                        generation: generation.clone(),
                        status: compact(&discovery),
                    },
                )?;
            }
            consume(provider, discovery, &generation)?;
        }
    }
    Ok(invalid)
}

pub(super) fn append_app_models(
    db: &Connection,
    generation: &str,
    models: &mut Vec<Value>,
) -> Result<bool, AppIpcError> {
    let mut query = db
        .prepare("SELECT payload FROM provider_models WHERE provider_id=?1 ORDER BY ordinal")
        .map_err(store_error)?;
    let mut rows = query.query([app_key::ID]).map_err(store_error)?;
    let start = models.len();
    while let Some(row) = rows.next().map_err(store_error)? {
        let payload = row
            .get_ref(0)
            .map_err(store_error)?
            .as_bytes()
            .map_err(store_error)?;
        match model_index::decode_payload(app_key::ID, payload) {
            Some(model) => models.push(model),
            None => {
                models.truncate(start);
                break;
            }
        }
    }
    if models.len() > start {
        return Ok(true);
    }
    remember(
        db,
        &revision(db)?,
        app_key::ID,
        Summary {
            generation: generation.to_owned(),
            status: invalid_snapshot(),
        },
    )?;
    Ok(false)
}

pub(super) fn migrate_discovery(snapshot: &[u8]) -> Discovery {
    match serde_json::from_slice(snapshot) {
        Ok(discovery) => discovery,
        Err(_) => invalid_snapshot(),
    }
}

fn invalid_snapshot() -> Discovery {
    Discovery {
        error: Some("invalid_provider_snapshot".into()),
        ..Discovery::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_pinned_lookup_respects_preview_invalidation() {
        crate::test_env::run_with_executor_home(async {
            let provider = AcpProvider::opencode();
            persist_provider(&provider, &Discovery::available_for_test(), None).unwrap();
            let db = provider_db().unwrap();
            db.execute_batch(
                "CREATE INDEX providers_binding ON providers(id, generation);
                CREATE TABLE provider_inventory(provider_id TEXT PRIMARY KEY, status TEXT NOT NULL,
                    has_models INTEGER NOT NULL, invalidated_generation TEXT) WITHOUT ROWID;
                UPDATE providers SET config=json_remove(config,'$.inventory'), snapshot='invalid';
                INSERT INTO provider_inventory SELECT id,json_object('models',json_array(),'capabilities',null),0,NULL FROM providers;",
            )
            .unwrap();
            assert!(model_index::pinned_model(&provider.id, "test-model")
                .unwrap()
                .is_none());
            assert!(model_index::pinned_labels(&provider.id, "test-model")
                .unwrap()
                .is_none());
        });
    }

    #[test]
    fn full_read_invalidates_a_stale_same_size_summary() {
        crate::test_env::run_with_executor_home(async {
            let id = AcpProvider::opencode().id;
            persist_provider(
                &AcpProvider::opencode(),
                &Discovery::available_for_test(),
                None,
            )
            .unwrap();
            let db = provider_db().unwrap();
            let raw = serde_json::to_string(&Discovery::available_for_test()).unwrap();
            let mut other = Connection::open_in_memory().unwrap();
            other.execute_batch(model_index::TEST_PROVIDERS).unwrap();
            other
                .execute(
                    "INSERT INTO providers(id,config,snapshot) VALUES (?1,?2,?3)",
                    params![
                        id,
                        serde_json::to_string(&AcpProvider::opencode()).unwrap(),
                        raw
                    ],
                )
                .unwrap();
            model_index::initialize(&mut other).unwrap();
            for summary_first in [true, false] {
                db.execute(
                    "UPDATE providers SET snapshot=?2 WHERE id=?1",
                    params![
                        id,
                        raw.replace("models", if summary_first { "broken" } else { "absent" })
                    ],
                )
                .unwrap();
                if summary_first {
                    read_catalog(false, false).unwrap();
                    model_index::default_model(None).unwrap();
                }
                let (full, models) = read_catalog(false, true).unwrap();
                assert!(models.is_empty());
                assert_eq!(read_catalog(false, false).unwrap().0, full);
                // Interleave an independent model index before resolving the default.
                assert!(!lookup(&other, &id).unwrap().unwrap().unavailable());
                assert!(model_index::default_model(None).unwrap().is_none());
                assert!(model_index::pinned_model(&id, "test-model")
                    .unwrap()
                    .is_none());
                assert!(model_index::search("test-model", None).unwrap().is_empty());
            }
        });
    }

    #[test]
    fn defaults_continue_after_a_removed_candidate_and_see_reinsertions() {
        crate::test_env::run_with_executor_home(async {
            let available = Discovery::available_for_test();
            let provider = |id: &str| AcpProvider {
                id: id.into(),
                kind: "acp".into(),
                ..AcpProvider::opencode()
            };
            for id in ["a", "b", "c"] {
                persist_provider(&provider(id), &available, None).unwrap();
            }
            let default = || model_index::default_model(None).unwrap();
            assert!(default().is_none());
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            handler.remove_acp_provider(json!({"id":"a"})).unwrap();
            assert!(default().is_none());
            handler.remove_acp_provider(json!({"id":"b"})).unwrap();
            assert_eq!(default().unwrap()["provider_instance_id"], "c");
            persist_provider(&provider("a"), &available, None).unwrap();
            assert!(default().is_none());
        });
    }

    #[test]
    fn inventory_isolates_invalid_snapshots_and_refreshes_after_legacy_writes() {
        use crate::runtime_work::handler::RuntimeWorkRpcHandler;
        crate::test_env::run_with_executor_home(async {
            let db = provider_db().unwrap();
            let healthy = AcpProvider::opencode();
            let broken = AcpProvider::antigravity_app();
            let mut discovery = Discovery::available_for_test();
            discovery.capabilities =
                json!({"autoReview":false, "promptCapabilities":{"image":true}});
            // A legacy writer knows only about providers and its model index.
            for (provider, snapshot) in [
                (&healthy, serde_json::to_string(&discovery).unwrap()),
                (&broken, "invalid legacy data".to_owned()),
            ] {
                db.execute(
                    "INSERT INTO providers VALUES (?1, ?2, ?3, 'legacy')",
                    params![
                        provider.id,
                        serde_json::to_string(provider).unwrap(),
                        snapshot
                    ],
                )
                .unwrap();
            }
            db.execute(
                "INSERT INTO provider_models VALUES (?1,0,'stale','Stale',1,'{}')",
                [&broken.id],
            )
            .unwrap();
            assert!(model_index::pinned_model(&broken.id, "stale")
                .unwrap()
                .is_none());
            assert!(model_index::search("stale", None).unwrap().is_empty());
            assert_eq!(
                generation_in(&db, &healthy.id).unwrap().as_deref(),
                Some("legacy")
            );
            let before = lookup(&db, &healthy.id).unwrap().unwrap();
            assert!(before.status.models.is_empty());
            assert_eq!(before.status.capabilities["autoReview"], false);
            persist_provider(&AcpProvider::antigravity(), &discovery, None).unwrap();
            let (catalog, _) = read_catalog(false, false).unwrap();
            assert_eq!(
                catalog.iter().find(|p| p["id"] == healthy.id).unwrap()["capabilities"],
                discovery.capabilities
            );
            discovery.capabilities["autoReview"] = json!(true);
            db.execute(
                "UPDATE providers SET snapshot=?1, generation='next' WHERE id=?2",
                params![serde_json::to_string(&discovery).unwrap(), healthy.id],
            )
            .unwrap();
            assert_eq!(
                generation_in(&db, &healthy.id).unwrap().as_deref(),
                Some("next")
            );
            let handler = RuntimeWorkRpcHandler::new("device", "unused");
            let result = handler
                .dispatch_method("runtime.runner.catalog", json!({"inventoryOnly":true}))
                .await
                .unwrap();
            assert_eq!(result["models"], json!([]));
            let instances = result["provider_instances"].as_array().unwrap();
            let find = |id: &str| instances.iter().find(|p| p["id"] == id).unwrap();
            assert_eq!(find(&healthy.id)["available"], true);
            assert_eq!(find(&healthy.id)["capabilities"], discovery.capabilities);
            assert_eq!(find(&broken.id)["available"], false);
            assert_eq!(find(&broken.id)["error"], "invalid_provider_snapshot");
        });
    }
}

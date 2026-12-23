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

type Catalog = Vec<(AcpProvider, Arc<Summary>)>;

struct Cache {
    revision: String,
    entries: BTreeMap<String, Arc<Summary>>,
    catalog: Option<Arc<Catalog>>,
    defaults: Option<Vec<String>>,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache {
    revision: String::new(),
    entries: BTreeMap::new(),
    catalog: None,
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

fn remember(revision: &str, id: &str, summary: Summary) -> Result<Arc<Summary>, AppIpcError> {
    // Drop the previous catalog after releasing the lock.
    let _old;
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision != revision {
        _old = std::mem::replace(
            &mut *cache,
            Cache {
                revision: revision.to_owned(),
                entries: BTreeMap::new(),
                catalog: None,
                defaults: None,
            },
        );
    }
    let value = Arc::new(summary);
    cache.entries.insert(id.to_owned(), value.clone());
    Ok(value)
}

// Only carry summaries over a known single-provider commit. An external
// writer or an older reader with a different token still forces a fresh read.
pub(super) fn commit_change(
    tx: rusqlite::Transaction<'_>,
    before: String,
    id: &str,
    verified: Option<app_key::ReadVersion>,
) -> Result<(), AppIpcError> {
    let after = revision(&tx)?;
    if let Some(read) = verified {
        read.commit(tx)?;
    } else {
        tx.commit().map_err(store_error)?;
    }
    // Never hold the cache lock over I/O or report a committed write as failed.
    let _previous;
    if let Ok(mut cache) = CACHE.lock() {
        if cache.revision == before && before != after {
            cache.revision = after;
            cache.entries.remove(id);
            cache.defaults = None;
            _previous = cache.catalog.take();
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
    const STATUS: &str =
        "CASE WHEN json_extract(p.config,'$.inventory.bytes')=octet_length(p.snapshot)
        THEN json_extract(p.config,'$.inventory.status') ELSE p.snapshot END";
    if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        Ok(format!(
            "SELECT p.id,p.config,coalesce(i.status,{STATUS}),
            coalesce(i.invalidated_generation,p.generation),i.has_models
            FROM providers p INDEXED BY providers_binding
            LEFT JOIN provider_inventory i ON i.provider_id=p.id"
        ))
    } else {
        Ok(format!("SELECT p.id,p.config,{STATUS},
            coalesce(json_extract(p.config,'$.inventory.generation'),p.generation),NULL FROM providers p"))
    }
}

fn read_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<Summary> {
    let raw = row.get_ref(2)?.as_bytes()?;
    let mut status = compact(&migrate_discovery(raw));
    if let Some(indexed) = row.get::<_, Option<bool>>(4)? {
        status.indexed_models = indexed;
    }
    Ok(Summary {
        generation: row.get(3)?,
        status,
    })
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
    let info = db
        .query_row(&sql, [id], read_summary)
        .optional()
        .map_err(store_error)?;
    info.map(|info| remember(&token, id, info)).transpose()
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
            let summary = remember(token, &id, read_summary(row).map_err(store_error)?)?;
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

// A default is unambiguous only with one visible provider. Keep up to two
// ordinary candidates plus App Key, whose billing validity is checked live.
pub(super) fn default_candidates(db: &Connection) -> Result<Vec<String>, AppIpcError> {
    let token = revision(db)?;
    {
        let cache = CACHE.lock().map_err(store_error)?;
        if cache.revision == token {
            if let Some(ids) = &cache.defaults {
                return Ok(ids.clone());
            }
        }
    }
    let mut next = db.prepare_cached(
        "SELECT provider_id FROM provider_models WHERE provider_id > ?1 ORDER BY provider_id LIMIT 1",
    ).map_err(store_error)?;
    let mut after = String::new();
    let mut ids = Vec::new();
    let mut ordinary = 0;
    while let Some(id) = next
        .query_row([&after], |row| row.get::<_, String>(0))
        .optional()
        .map_err(store_error)?
    {
        after.clone_from(&id);
        if id != app_key::ID {
            if unavailable(db, &id)? {
                continue;
            }
            ordinary += 1;
        }
        ids.push(id);
        if ordinary == 2 {
            break;
        }
    }
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision == token {
        cache.defaults = Some(ids.clone());
    }
    Ok(ids)
}

pub(super) fn cleanup_generation(db: &Connection) -> Result<Option<String>, AppIpcError> {
    Ok(lookup(db, app_key::ID)?
        .filter(|s| s.status.error.as_deref() == Some("app_key_unavailable"))
        .map(|s| s.generation.clone()))
}

pub(super) fn visit(
    db: &Connection,
    mut consume: impl FnMut(AcpProvider, Discovery, &str) -> Result<(), AppIpcError>,
) -> Result<(), AppIpcError> {
    let token = revision(db)?;
    {
        let warm = {
            let cache = CACHE.lock().map_err(store_error)?;
            cache.catalog.clone().filter(|_| cache.revision == token)
        };
        if let Some(catalog) = warm {
            for (provider, info) in catalog.iter() {
                consume(provider.clone(), info.status.clone(), &info.generation)?;
            }
            return Ok(());
        }
    }
    let mut providers = Vec::new();
    let mut query = db
        .prepare("SELECT id,config FROM providers ORDER BY id")
        .map_err(store_error)?;
    let mut rows = query.query([]).map_err(store_error)?;
    while let Some(row) = rows.next().map_err(store_error)? {
        let id: String = row.get(0).map_err(store_error)?;
        let config: String = row.get(1).map_err(store_error)?;
        let provider: AcpProvider = serde_json::from_str(&config).map_err(store_error)?;
        if id != provider.id || (id == app_key::ID) != (provider.kind == app_key::ID) {
            return Err(invalid_provider("Invalid ACP provider identity"));
        }
        providers.push(provider);
    }
    let ids = providers.iter().map(|p| p.id.as_str()).collect::<Vec<_>>();
    let mut found = summaries(db, &token, &ids)?;
    let mut catalog = Vec::with_capacity(providers.len());
    for provider in providers {
        let info = found
            .remove(&provider.id)
            .ok_or_else(|| invalid_provider("Missing ACP provider summary"))?;
        consume(provider.clone(), info.status.clone(), &info.generation)?;
        catalog.push((provider, info));
    }
    let mut cache = CACHE.lock().map_err(store_error)?;
    if cache.revision == token {
        cache.catalog = Some(Arc::new(catalog));
    }
    Ok(())
}

// Read only visible provider ranges in primary-key order, including aliases
// and model families. An invalidated provider can still have pending cleanup.
pub(super) fn catalog_models(
    db: &Connection,
    visible: &[String],
    descriptors: &mut [Value],
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Result<Vec<Value>, AppIpcError> {
    let mut models = Vec::new();
    if visible.is_empty() {
        return Ok(models);
    }
    let mut query = db
        .prepare(
            "SELECT provider_id, payload FROM provider_models
         WHERE provider_id IN (SELECT value FROM json_each(?1))
         ORDER BY provider_id, ordinal",
        )
        .map_err(store_error)?;
    let mut rows = query
        .query([serde_json::to_string(visible).map_err(store_error)?])
        .map_err(store_error)?;
    let mut damaged = std::collections::BTreeSet::new();
    let mut current = String::new();
    let mut start = 0;
    let mut skip = false;
    while let Some(row) = rows.next().map_err(store_error)? {
        let id = row
            .get_ref(0)
            .map_err(store_error)?
            .as_str()
            .map_err(store_error)?;
        if id != current {
            current.clear();
            current.push_str(id);
            start = models.len();
            skip = false;
        }
        if skip {
            continue;
        }
        let payload = row
            .get_ref(1)
            .map_err(store_error)?
            .as_bytes()
            .map_err(store_error)?;
        let mut model = match serde_json::from_slice::<Value>(payload) {
            Ok(model) if model["provider_instance_id"] == id => model,
            _ => {
                // The index is ordered by provider. Discard any earlier models
                // from this provider without losing other healthy instances.
                models.truncate(start);
                damaged.insert(id.to_owned());
                skip = true;
                continue;
            }
        };
        if let Some(overlay) = overlay {
            if overlay.is_stale_payload(&model) {
                continue;
            }
            overlay.normalize_payload(&mut model);
        }
        models.push(model);
    }
    if !damaged.is_empty() {
        for descriptor in descriptors {
            if descriptor["id"]
                .as_str()
                .is_some_and(|id| damaged.contains(id))
            {
                descriptor["available"] = json!(false);
                descriptor["error"] = json!("invalid_provider_snapshot");
            }
        }
    }
    Ok(models)
}

pub(super) fn migrate_discovery(snapshot: &[u8]) -> Discovery {
    match serde_json::from_slice(snapshot) {
        Ok(discovery) => discovery,
        Err(_) => Discovery {
            error: Some("invalid_provider_snapshot".into()),
            ..Discovery::default()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_index_payload_only_disables_its_provider() {
        crate::test_env::run_with_executor_home(async {
            let broken = AcpProvider::opencode();
            let healthy = AcpProvider::antigravity();
            let mut available = Discovery::available_for_test();
            persist_provider(&healthy, &available, None).unwrap();
            available.models.push(ProviderModel {
                id: "other".into(),
                ..available.models[0].clone()
            });
            persist_provider(&broken, &available, None).unwrap();
            assert!(model_index::default_model(None).unwrap().is_none());
            for invalid in ["invalid", r#"{"provider_instance_id":"other"}"#] {
                provider_db()
                    .unwrap()
                    .execute(
                        "UPDATE provider_models SET payload=?1 WHERE provider_id=?2 AND ordinal=1",
                        params![invalid, broken.id],
                    )
                    .unwrap();
                let (instances, models) = read_catalog(false, true).unwrap();
                assert_eq!(models.len(), 1);
                assert_eq!(models[0]["provider_instance_id"], healthy.id);
                assert!(instances.iter().any(|p| p["id"] == broken.id
                    && p["available"] == false
                    && p["error"] == "invalid_provider_snapshot"));
            }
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

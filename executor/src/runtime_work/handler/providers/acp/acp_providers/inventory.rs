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
}

static CACHE: Mutex<Cache> = Mutex::new(Cache {
    revision: String::new(),
    entries: BTreeMap::new(),
    catalog: None,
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
            },
        );
    }
    let value = Arc::new(summary);
    cache.entries.insert(id.to_owned(), value.clone());
    Ok(value)
}

// A preview install can already have summaries and an invalidation fence.
// Read them without installing any schema. Its snapshot trigger discards the
// old summary on refresh, so rows saved here use the regular compact snapshot.
fn projection(db: &Connection) -> Result<&'static str, AppIpcError> {
    if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        Ok("SELECT p.id,p.config,coalesce(i.status,p.snapshot),
            coalesce(i.invalidated_generation,p.generation),i.has_models
            FROM providers p INDEXED BY providers_binding
            LEFT JOIN provider_inventory i ON i.provider_id=p.id")
    } else {
        Ok("SELECT p.id,p.config,p.snapshot,p.generation,NULL FROM providers p")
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

pub(super) fn unavailable(db: &Connection, id: &str) -> Result<bool, AppIpcError> {
    Ok(lookup(db, id)?
        .is_some_and(|info| info.status.error.is_some() || !info.status.indexed_models))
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
    let mut catalog = Vec::new();
    let mut query = db
        .prepare(&format!("{} ORDER BY p.id", projection(db)?))
        .map_err(store_error)?;
    let mut rows = query.query([]).map_err(store_error)?;
    while let Some(row) = rows.next().map_err(store_error)? {
        let id: String = row.get(0).map_err(store_error)?;
        let config: String = row.get(1).map_err(store_error)?;
        let provider: AcpProvider = serde_json::from_str(&config).map_err(store_error)?;
        if id != provider.id || (id == app_key::ID) != (provider.kind == app_key::ID) {
            return Err(invalid_provider("Invalid ACP provider identity"));
        }
        let info = match cached(&token, &id)? {
            Some(info) => info,
            None => remember(&token, &id, read_summary(row).map_err(store_error)?)?,
        };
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
    while let Some(row) = rows.next().map_err(store_error)? {
        let id = row
            .get_ref(0)
            .map_err(store_error)?
            .as_str()
            .map_err(store_error)?;
        let payload = row
            .get_ref(1)
            .map_err(store_error)?
            .as_str()
            .map_err(store_error)?;
        let mut model: Value = serde_json::from_str(payload).map_err(store_error)?;
        if model["provider_instance_id"] != id {
            return Err(invalid_provider("Invalid ACP model identity"));
        }
        if let Some(overlay) = overlay {
            if overlay.is_stale_payload(&model) {
                continue;
            }
            overlay.normalize_payload(&mut model);
        }
        models.push(model);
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
            let before = lookup(&db, &healthy.id).unwrap().unwrap();
            assert!(before.status.models.is_empty());
            assert_eq!(before.status.capabilities["autoReview"], false);
            let (catalog, _) = read_catalog(false, false).unwrap();
            assert_eq!(
                catalog.iter().find(|p| p["id"] == healthy.id).unwrap()["capabilities"],
                discovery.capabilities
            );
            discovery.capabilities["autoReview"] = json!(true);
            db.execute(
                "UPDATE providers SET snapshot=?1 WHERE id=?2",
                params![serde_json::to_string(&discovery).unwrap(), healthy.id],
            )
            .unwrap();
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

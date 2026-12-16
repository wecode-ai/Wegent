// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use rusqlite::{params, Connection, OptionalExtension};
use wegent_acp_harness::retain_available_antigravity_models;

use super::*;

const MAX_CLEANED_CACHE_ENTRIES: usize = 32;

static CLEANED_ANTIGRAVITY_CACHE: LazyLock<Mutex<HashMap<PathBuf, (String, String)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn should_check_provider(provider: Option<&str>) -> bool {
    provider.is_none_or(|id| id == ANTIGRAVITY_ID)
}

pub(super) fn read_revision(conn: &Connection) -> Option<String> {
    conn.query_row(
        "SELECT revision FROM provider_model_revision WHERE id = 1",
        [],
        |row| row.get(0),
    )
    .ok()
}

pub(super) fn record_cleaned(path: &Path, generation: String, revision: String) {
    if let Ok(mut cache) = CLEANED_ANTIGRAVITY_CACHE.lock() {
        if cache.len() >= MAX_CLEANED_CACHE_ENTRIES && !cache.contains_key(path) {
            cache.clear();
        }
        cache.insert(path.to_path_buf(), (generation, revision));
    }
}

fn prune_discovery(discovery: &mut Discovery) -> bool {
    let removed = retain_available_antigravity_models(
        &mut discovery.models,
        |model| &model.id,
        |model| &model.label,
    );
    if removed.is_empty() {
        return false;
    }
    if !discovery.models.is_empty() && !discovery.models.iter().any(|model| model.is_default) {
        discovery.models[0].is_default = true;
    }
    let removed_set: HashSet<&str> = removed.iter().map(String::as_str).collect();
    discovery
        .provider_model_aliases
        .retain(|alias| !removed_set.contains(alias.as_str()));
    true
}

pub(super) fn prune_antigravity_cache(db: &mut Connection, path: &Path) -> Result<(), AppIpcError> {
    let Some((generation, revision)): Option<(String, String)> = db
        .query_row(
            "SELECT p.generation, r.revision
             FROM providers p
             JOIN provider_model_revision r ON r.id = 1
             WHERE p.id = ?1",
            [ANTIGRAVITY_ID],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(store_error)?
    else {
        return Ok(());
    };
    if let Ok(cache) = CLEANED_ANTIGRAVITY_CACHE.lock() {
        if cache.get(path).is_some_and(|(cached_gen, cached_rev)| {
            *cached_gen == generation && *cached_rev == revision
        }) {
            return Ok(());
        }
    }

    let Some((config, snapshot)): Option<(String, String)> = db
        .query_row(
            "SELECT config, snapshot FROM providers WHERE id = ?1 AND generation = ?2",
            params![ANTIGRAVITY_ID, &generation],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(store_error)?
    else {
        return Ok(());
    };
    let Ok(provider) = serde_json::from_str::<AcpProvider>(&config) else {
        record_cleaned(path, generation, revision);
        return Ok(());
    };
    if provider.kind != ANTIGRAVITY_ID {
        record_cleaned(path, generation, revision);
        return Ok(());
    }
    let Ok(mut discovery) = serde_json::from_str::<Discovery>(&snapshot) else {
        record_cleaned(path, generation, revision);
        return Ok(());
    };
    if !prune_discovery(&mut discovery) {
        record_cleaned(path, generation, revision);
        return Ok(());
    }

    let updated_snapshot = serde_json::to_string(&discovery).map_err(store_error)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    let written = tx
        .execute(
            "UPDATE providers SET snapshot = ?2
             WHERE id = ?1 AND generation = ?3 AND snapshot = ?4",
            params![ANTIGRAVITY_ID, updated_snapshot, &generation, &snapshot],
        )
        .map_err(store_error)?;
    let new_revision = if written > 0 {
        model_index::replace(&tx, &provider, &discovery)?;
        read_revision(&tx)
    } else {
        None
    };
    tx.commit().map_err(store_error)?;
    if let Some(new_revision) = new_revision {
        record_cleaned(path, generation, new_revision);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_antigravity_snapshot_prunes_unavailable_orchestrator_models_from_store_and_index() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("acp-providers.sqlite");
        let mut db = Connection::open(&path).unwrap();
        db.execute(
            "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, config TEXT NOT NULL, snapshot TEXT NOT NULL, generation TEXT NOT NULL)",
            [],
        )
        .unwrap();
        model_index::initialize(&mut db).unwrap();
        let provider = AcpProvider::antigravity();
        let stale = Discovery {
            models: vec![
                ProviderModel {
                    id: "gemini-pro-orchestrator-argon".into(),
                    label: "Orchestrator (Argon)".into(),
                    is_default: true,
                    family: None,
                },
                ProviderModel {
                    id: "gemini-4-neon-high".into(),
                    label: "Gemini 4 Neon (High)".into(),
                    is_default: false,
                    family: None,
                },
                ProviderModel {
                    id: "gemini-pro-orchestrator-neon".into(),
                    label: "Orchestrator (Neon)".into(),
                    is_default: false,
                    family: None,
                },
            ],
            provider_model_aliases: vec![
                "gemini-4-neon".into(),
                "gemini-pro-orchestrator-argon".into(),
            ],
            ..Discovery::default()
        };
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO providers (id, config, snapshot, generation) VALUES (?1, ?2, ?3, ?4)",
            params![
                ANTIGRAVITY_ID,
                serde_json::to_string(&provider).unwrap(),
                serde_json::to_string(&stale).unwrap(),
                "gen-stale"
            ],
        )
        .unwrap();
        model_index::replace(&tx, &provider, &stale).unwrap();
        tx.commit().unwrap();

        prune_antigravity_cache(&mut db, &path).unwrap();

        let stored_snapshot: String = db
            .query_row(
                "SELECT snapshot FROM providers WHERE id = ?1",
                [ANTIGRAVITY_ID],
                |row| row.get(0),
            )
            .unwrap();
        let cleaned: Discovery = serde_json::from_str(&stored_snapshot).unwrap();
        let ids: Vec<&str> = cleaned.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["gemini-4-neon-high", "gemini-pro-orchestrator-neon"]);
        assert!(cleaned.models[0].is_default);
        assert_eq!(cleaned.provider_model_aliases, ["gemini-4-neon"]);
        let indexed_count: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM provider_models WHERE provider_id = ?1 AND model_id = 'gemini-pro-orchestrator-argon'",
                [ANTIGRAVITY_ID],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indexed_count, 0);
    }
}

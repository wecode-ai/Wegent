// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;

use rusqlite::{params, Connection};
use wegent_acp_harness::retain_available_antigravity_models;

use super::*;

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

/// Prunes unavailable legacy Antigravity orchestrator models from an already
/// deserialized catalog snapshot and persists the cleaned snapshot + index in
/// one CAS transaction without affecting indexed lookup paths.
pub(super) fn heal_antigravity_snapshot(
    db: &mut Connection,
    provider: &AcpProvider,
    generation: &str,
    raw_snapshot: &str,
    discovery: &mut Discovery,
) -> Result<(), AppIpcError> {
    if provider.kind != ANTIGRAVITY_ID || !prune_discovery(discovery) {
        return Ok(());
    }
    let updated_snapshot = serde_json::to_string(discovery).map_err(store_error)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    let written = tx
        .execute(
            "UPDATE providers SET snapshot = ?2
             WHERE id = ?1 AND generation = ?3 AND snapshot = ?4",
            params![provider.id, updated_snapshot, generation, raw_snapshot],
        )
        .map_err(store_error)?;
    if written > 0 {
        model_index::replace(&tx, provider, discovery)?;
    }
    tx.commit().map_err(store_error)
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
        let mut stale = Discovery {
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
        let raw_snapshot = serde_json::to_string(&stale).unwrap();
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO providers (id, config, snapshot, generation) VALUES (?1, ?2, ?3, ?4)",
            params![
                ANTIGRAVITY_ID,
                serde_json::to_string(&provider).unwrap(),
                &raw_snapshot,
                "gen-stale"
            ],
        )
        .unwrap();
        model_index::replace(&tx, &provider, &stale).unwrap();
        tx.commit().unwrap();

        heal_antigravity_snapshot(&mut db, &provider, "gen-stale", &raw_snapshot, &mut stale)
            .unwrap();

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

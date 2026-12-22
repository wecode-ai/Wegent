// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// Keep the send and inventory paths off the overflow pages of providers.snapshot.
// The invalidation fence survives a crash, including partial index cleanup.
pub(super) fn initialize(db: &mut Connection) -> Result<(), AppIpcError> {
    if model_index::table_exists(db, "provider_inventory").map_err(store_error)? {
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    if model_index::table_exists(&tx, "provider_inventory").map_err(store_error)? {
        return tx.commit().map_err(store_error);
    }
    tx.execute_batch(
        "
        CREATE TABLE provider_inventory (
            provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
            status TEXT NOT NULL,
            has_models INTEGER NOT NULL,
            invalidated_generation TEXT
        ) WITHOUT ROWID;
        CREATE INDEX provider_inventory_active ON provider_inventory(provider_id)
            WHERE has_models = 1;
        CREATE INDEX provider_inventory_invalid ON provider_inventory(provider_id)
            WHERE invalidated_generation IS NOT NULL;
        CREATE VIEW invalidated_providers AS
            SELECT provider_id FROM provider_inventory WHERE invalidated_generation IS NOT NULL;
        CREATE VIEW provider_bindings AS
            SELECT p.id, p.config, coalesce(i.invalidated_generation, p.generation) AS generation
            FROM providers AS p INDEXED BY providers_binding
            LEFT JOIN provider_inventory AS i ON i.provider_id = p.id;
    ",
    )
    .map_err(store_error)?;
    backfill(&tx)?;
    tx.commit().map_err(store_error)
}

fn backfill(tx: &rusqlite::Transaction<'_>) -> Result<(), AppIpcError> {
    // Older stores without a model index are populated by model_index::initialize.
    if !model_index::table_exists(tx, "provider_models").map_err(store_error)? {
        return Ok(());
    }
    let has_snapshot: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('providers') WHERE name = 'snapshot')",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if !has_snapshot {
        return Ok(());
    }
    let mut query = tx
        .prepare("SELECT id, snapshot FROM providers")
        .map_err(store_error)?;
    let mut rows = query.query([]).map_err(store_error)?;
    while let Some(row) = rows.next().map_err(store_error)? {
        let id: String = row.get(0).map_err(store_error)?;
        let snapshot = row.get_ref(1).map_err(store_error)?;
        let discovery = migrate_discovery(snapshot.as_bytes().map_err(store_error)?);
        replace(tx, &id, &discovery)?;
    }
    Ok(())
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

pub(super) fn replace(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    discovery: &Discovery,
) -> Result<(), AppIpcError> {
    let status = Discovery {
        error: discovery.error.clone(),
        capabilities: discovery.capabilities.clone(),
        ..Discovery::default()
    };
    tx.execute(
        "INSERT OR REPLACE INTO provider_inventory(provider_id, status, has_models)
         VALUES (?1, ?2, ?3)",
        params![
            id,
            serde_json::to_string(&status).map_err(store_error)?,
            !discovery.models.is_empty()
        ],
    )
    .map_err(store_error)?;
    Ok(())
}

pub(super) const SUMMARY: &str = "
    SELECT p.config, i.status, p.generation FROM providers AS p INDEXED BY providers_binding
    JOIN provider_inventory AS i ON i.provider_id = p.id ORDER BY p.id";

pub(super) const FULL: &str = "
    SELECT p.config, CASE WHEN i.has_models = 1 THEN p.snapshot ELSE i.status END,
           p.generation FROM providers AS p
    JOIN provider_inventory AS i ON i.provider_id = p.id ORDER BY p.id";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_migrates_each_provider_once_and_ignores_model_payloads_on_read() {
        use crate::runtime_work::handler::RuntimeWorkRpcHandler;
        crate::test_env::run_with_executor_home(async {
            let mut db = provider_db().unwrap();
            let healthy = AcpProvider::opencode();
            let broken = AcpProvider::antigravity_app();
            let mut discovery = Discovery::available_for_test();
            discovery.capabilities =
                json!({"autoReview":false, "promptCapabilities":{"image":true}});
            db.execute_batch("DROP VIEW provider_bindings; DROP VIEW invalidated_providers; DROP TABLE provider_inventory;").unwrap();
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
            initialize(&mut db).unwrap();
            db.execute(
                "UPDATE providers SET snapshot='unreadable' WHERE id=?1",
                [&healthy.id],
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

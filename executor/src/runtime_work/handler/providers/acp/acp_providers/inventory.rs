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
            WHERE has_models = 0;
        CREATE VIEW invalidated_providers AS
            SELECT provider_id FROM provider_inventory WHERE has_models = 0;
        CREATE TABLE pending_inventory (
            provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE
        ) WITHOUT ROWID;
        INSERT INTO pending_inventory SELECT id FROM providers;
        CREATE TRIGGER inventory_insert AFTER INSERT ON providers BEGIN
            INSERT OR IGNORE INTO pending_inventory VALUES (NEW.id);
        END;
        CREATE TRIGGER inventory_update AFTER UPDATE OF snapshot ON providers BEGIN
            DELETE FROM provider_inventory WHERE provider_id=NEW.id;
            INSERT OR IGNORE INTO pending_inventory VALUES (NEW.id);
        END;
        CREATE VIEW provider_bindings AS
            SELECT p.id, p.config, coalesce(i.invalidated_generation, p.generation) AS generation
            FROM providers AS p INDEXED BY providers_binding
            LEFT JOIN provider_inventory AS i ON i.provider_id = p.id;
    ",
    )
    .map_err(store_error)?;

    tx.commit().map_err(store_error)
}

// Current writers consume their own marker in the same transaction. Only old
// executors and pre-migration rows leave work for the next catalog connection.
pub(super) fn sync_pending(db: &mut Connection) -> Result<(), AppIpcError> {
    let pending: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pending_inventory)",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
    if !pending {
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    loop {
        let next = tx
            .query_row(
                "SELECT p.id, p.snapshot FROM pending_inventory AS pending
             CROSS JOIN providers AS p ON p.id=pending.provider_id LIMIT 1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(store_error)?;
        let Some((id, snapshot)) = next else { break };
        replace(&tx, &id, &migrate_discovery(snapshot.as_bytes()))?;
    }
    tx.commit().map_err(store_error)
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
            discovery.error.is_none() && !discovery.models.is_empty()
        ],
    )
    .map_err(store_error)?;
    tx.execute("DELETE FROM pending_inventory WHERE provider_id=?1", [id])
        .map_err(store_error)?;
    Ok(())
}

pub(super) const SUMMARY: &str = "
    SELECT p.config, i.status, p.generation FROM providers AS p INDEXED BY providers_binding
    JOIN provider_inventory AS i ON i.provider_id = p.id ORDER BY p.id";

pub(super) const FULL: &str = "
    SELECT p.config, CASE WHEN i.has_models = 1 THEN p.snapshot ELSE i.status END,
           p.generation FROM providers AS p INDEXED BY providers_binding
    JOIN provider_inventory AS i ON i.provider_id = p.id ORDER BY p.id";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_migrates_each_provider_once_and_ignores_model_payloads_on_read() {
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
            let summary: String = db
                .query_row(
                    "SELECT status FROM provider_inventory WHERE provider_id=?1",
                    [&healthy.id],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(serde_json::from_str::<Discovery>(&summary)
                .unwrap()
                .models
                .is_empty());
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

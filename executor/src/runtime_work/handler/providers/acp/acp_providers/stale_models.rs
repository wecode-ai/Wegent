// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use rusqlite::{params, Connection, OptionalExtension};
use wegent_acp_harness::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models,
};

use super::*;

const CLEAN_CACHE_CAPACITY: usize = 32;
const HEAL_BUSY_TIMEOUT: Duration = Duration::from_millis(50);
const ORCHESTRATOR_RANGE_START: &str = "gemini-pro-orchestrator";
// ASCII '.' (0x2E) immediately follows '-' (0x2D), bounding `gemini-pro-orchestrator`
// and every `gemini-pro-orchestrator-*` ID in `provider_models_pinned` (COLLATE BINARY).
const ORCHESTRATOR_RANGE_END: &str = "gemini-pro-orchestrator.";

const ORCHESTRATOR_RANGE_QUERY: &str = "
    SELECT model_id, label FROM provider_models INDEXED BY provider_models_pinned
    WHERE provider_id = ?1 AND model_id >= ?2 AND model_id < ?3
";

const HAS_STANDALONE_OUTSIDE_RANGE_QUERY: &str = "
    SELECT EXISTS(
        SELECT 1 FROM provider_models INDEXED BY provider_models_pinned
        WHERE provider_id = ?1 AND model_id < ?2
    ) OR EXISTS(
        SELECT 1 FROM provider_models INDEXED BY provider_models_pinned
        WHERE provider_id = ?1 AND model_id >= ?3
    )
";

const PLANNER_CANDIDATES_QUERY: &str = "
    SELECT model.model_id, model.label FROM provider_model_search
    CROSS JOIN provider_model_search_keys AS key ON key.rowid = provider_model_search.rowid
    CROSS JOIN provider_models AS model USING (provider_id, ordinal)
    WHERE provider_model_search MATCH ?1
";

static CLEANED_ANTIGRAVITY: LazyLock<Mutex<HashMap<PathBuf, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn should_check_provider(provider: Option<&str>) -> bool {
    provider.is_none() || provider == Some(ANTIGRAVITY_ID)
}

pub(super) fn record_cleaned(path: &Path, generation: String) {
    let mut cache = CLEANED_ANTIGRAVITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cache.len() >= CLEAN_CACHE_CAPACITY && !cache.contains_key(path) {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), generation);
}

pub(super) fn invalidate_cleaned(path: &Path) {
    let mut cache = CLEANED_ANTIGRAVITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.remove(path);
}

fn is_cached_clean(path: &Path, generation: &str) -> bool {
    let cache = CLEANED_ANTIGRAVITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.get(path).is_some_and(|cached| cached == generation)
}

pub(super) fn has_stale_models(discovery: &Discovery) -> bool {
    if !discovery
        .models
        .iter()
        .any(|model| is_antigravity_orchestrator_model_id(&model.id))
    {
        return false;
    }
    let mut refs: Vec<(&str, &str)> = discovery
        .models
        .iter()
        .map(|model| (model.id.as_str(), model.label.as_str()))
        .collect();
    !retain_available_antigravity_models(&mut refs, |(id, _)| id, |(_, label)| label).is_empty()
}

pub(super) fn prune_discovery(discovery: &mut Discovery) -> bool {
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

/// Read-only O(log n) detection of stale Antigravity orchestrator model IDs.
/// Uses the per-(path, generation) cache so steady-state reads perform only a
/// single primary-key lookup and never scan models or deserialize snapshots.
pub(super) fn detect_stale_antigravity_models(db: &Connection, path: &Path) -> HashSet<String> {
    detect_stale_with_generation(db, path)
        .map(|(_, stale_ids)| stale_ids)
        .unwrap_or_default()
}

/// Ensures stale legacy Antigravity orchestrator models are pruned once per
/// Antigravity generation. Write failures are isolated so healthy providers
/// remain readable; when healing cannot persist, returns the stale model IDs
/// so the caller can still filter them in memory.
pub(super) fn ensure_antigravity_clean(db: &mut Connection, path: &Path) -> HashSet<String> {
    let Some((_, stale_ids)) = detect_stale_with_generation(db, path) else {
        return HashSet::new();
    };
    let _ = db.busy_timeout(HEAL_BUSY_TIMEOUT);
    let result = try_heal_antigravity_row(db);
    let _ = db.busy_timeout(DB_BUSY_TIMEOUT);
    match result {
        Ok(Some(generation)) => {
            record_cleaned(path, generation);
            HashSet::new()
        }
        Ok(None) => {
            invalidate_cleaned(path);
            HashSet::new()
        }
        Err(()) => stale_ids,
    }
}

fn detect_stale_with_generation(db: &Connection, path: &Path) -> Option<(String, HashSet<String>)> {
    let generation: String = db
        .query_row(
            "SELECT generation FROM providers WHERE id = ?1",
            [ANTIGRAVITY_ID],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    if is_cached_clean(path, &generation) {
        return None;
    }

    let (orchestrators, has_standalone_in_range) = fetch_orchestrator_range(db).ok()?;
    if orchestrators.is_empty() {
        record_cleaned(path, generation);
        return None;
    }
    let has_standalone = has_standalone_in_range
        || db
            .query_row(
                HAS_STANDALONE_OUTSIDE_RANGE_QUERY,
                params![
                    ANTIGRAVITY_ID,
                    ORCHESTRATOR_RANGE_START,
                    ORCHESTRATOR_RANGE_END
                ],
                |row| row.get::<_, bool>(0),
            )
            .ok()?;
    if !has_standalone {
        record_cleaned(path, generation);
        return None;
    }

    let mut stale_ids = HashSet::new();
    let mut query_failed = false;
    for (model_id, label) in orchestrators {
        let Some(planner_key) = antigravity_orchestrator_planner_key(&model_id, &label) else {
            continue;
        };
        match has_backing_standalone_model(db, &planner_key) {
            Ok(true) => {}
            Ok(false) => {
                stale_ids.insert(model_id);
            }
            Err(()) => {
                query_failed = true;
            }
        }
    }
    if stale_ids.is_empty() {
        if !query_failed {
            record_cleaned(path, generation);
        }
        return None;
    }
    Some((generation, stale_ids))
}

fn fetch_orchestrator_range(db: &Connection) -> Result<(Vec<(String, String)>, bool), ()> {
    let mut stmt = db
        .prepare_cached(ORCHESTRATOR_RANGE_QUERY)
        .map_err(|_| ())?;
    let rows = stmt
        .query_map(
            params![
                ANTIGRAVITY_ID,
                ORCHESTRATOR_RANGE_START,
                ORCHESTRATOR_RANGE_END
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .map_err(|_| ())?;
    let mut orchestrators = Vec::new();
    let mut has_standalone_in_range = false;
    for row in rows {
        let (model_id, label) = row.map_err(|_| ())?;
        if is_antigravity_orchestrator_model_id(&model_id) {
            orchestrators.push((model_id, label));
        } else {
            has_standalone_in_range = true;
        }
    }
    Ok((orchestrators, has_standalone_in_range))
}

fn planner_search_query(planner_key: &str) -> Option<String> {
    let mut query = format!("scope : \"{}\"", model_index::search_scope(ANTIGRAVITY_ID));
    let mut has_word = false;
    let mut seen = HashSet::new();
    for word in planner_key.split('-').filter(|word| !word.is_empty()) {
        has_word = true;
        if seen.insert(word) {
            query.push_str(" AND {model_id label} : \"");
            query.push_str(&model_index::search_text(word));
            query.push('"');
        }
    }
    has_word.then_some(query)
}

fn has_backing_standalone_model(db: &Connection, planner_key: &str) -> Result<bool, ()> {
    let Some(query) = planner_search_query(planner_key) else {
        return Ok(true);
    };
    let mut stmt = db
        .prepare_cached(PLANNER_CANDIDATES_QUERY)
        .map_err(|_| ())?;
    let mut rows = stmt.query([query]).map_err(|_| ())?;
    while let Some(row) = rows.next().map_err(|_| ())? {
        let model_id: String = row.get(0).map_err(|_| ())?;
        let label: String = row.get(1).map_err(|_| ())?;
        if antigravity_model_matches_planner(&model_id, &label, planner_key) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn try_heal_antigravity_row(db: &mut Connection) -> Result<Option<String>, ()> {
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| ())?;
    let row: Option<(String, String, String)> = tx
        .query_row(
            "SELECT config, snapshot, generation FROM providers WHERE id = ?1",
            [ANTIGRAVITY_ID],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|_| ())?;
    let Some((config, raw_snapshot, generation)) = row else {
        return Ok(None);
    };
    let provider: AcpProvider = serde_json::from_str(&config).map_err(|_| ())?;
    let mut discovery: Discovery = serde_json::from_str(&raw_snapshot).map_err(|_| ())?;
    if !prune_discovery(&mut discovery) {
        return Ok(Some(generation));
    }
    let updated_snapshot = serde_json::to_string(&discovery).map_err(|_| ())?;
    let written = tx
        .execute(
            "UPDATE providers SET snapshot = ?2
             WHERE id = ?1 AND generation = ?3 AND snapshot = ?4",
            params![provider.id, updated_snapshot, generation, raw_snapshot],
        )
        .map_err(|_| ())?;
    if written > 0 {
        model_index::replace(&tx, &provider, &discovery).map_err(|_| ())?;
    }
    tx.commit().map_err(|_| ())?;
    Ok(Some(generation))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stale_antigravity_discovery() -> Discovery {
        Discovery {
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
        }
    }

    fn opencode_discovery() -> Discovery {
        Discovery {
            models: vec![
                ProviderModel {
                    id: "opencode/gpt-5".into(),
                    label: "GPT-5".into(),
                    is_default: true,
                    family: None,
                },
                ProviderModel {
                    id: "opencode/claude-4".into(),
                    label: "Claude 4".into(),
                    is_default: false,
                    family: None,
                },
            ],
            ..Discovery::default()
        }
    }

    fn seed_legacy_db(antigravity_discovery: &Discovery, generation: &str) -> Connection {
        let mut db = provider_db().unwrap();
        let antigravity = AcpProvider::antigravity();
        let opencode = AcpProvider::opencode();
        let opencode_models = opencode_discovery();
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO providers (id, config, snapshot, generation) VALUES (?1, ?2, ?3, ?4)",
            params![
                antigravity.id,
                serde_json::to_string(&antigravity).unwrap(),
                serde_json::to_string(antigravity_discovery).unwrap(),
                generation
            ],
        )
        .unwrap();
        model_index::replace(&tx, &antigravity, antigravity_discovery).unwrap();
        tx.execute(
            "INSERT INTO providers (id, config, snapshot, generation) VALUES (?1, ?2, ?3, ?4)",
            params![
                opencode.id,
                serde_json::to_string(&opencode).unwrap(),
                serde_json::to_string(&opencode_models).unwrap(),
                "gen-opencode"
            ],
        )
        .unwrap();
        model_index::replace(&tx, &opencode, &opencode_models).unwrap();
        tx.commit().unwrap();
        db
    }

    fn argon_indexed_count(db: &Connection) -> i64 {
        db.query_row(
            "SELECT COUNT(*) FROM provider_models
             WHERE provider_id = ?1 AND model_id = 'gemini-pro-orchestrator-argon'",
            [ANTIGRAVITY_ID],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn stale_cache_queries_prune_unavailable_argon_before_catalog_read() {
        let _lock = crate::test_env::lock();

        // 1. model_index::search heals stale cache on first lookup
        {
            let root = tempfile::tempdir().unwrap();
            let _home = crate::test_env::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-search");
            let path = provider_db_path();

            assert!(model_index::search("argon", None).unwrap().is_empty());
            assert!(
                model_index::search("Orchestrator (Argon)", Some(ANTIGRAVITY_ID))
                    .unwrap()
                    .is_empty()
            );
            let orchestrators = model_index::search("Orchestrator", Some(ANTIGRAVITY_ID)).unwrap();
            let ids: Vec<&str> = orchestrators
                .iter()
                .filter_map(|model| model["model_id"].as_str())
                .collect();
            assert_eq!(ids, ["gemini-pro-orchestrator-neon"]);
            assert_eq!(argon_indexed_count(&db), 0);
            assert!(is_cached_clean(&path, "gen-search"));

            // Updating an unrelated provider must not invalidate Antigravity's clean cache.
            persist_provider(
                &AcpProvider::opencode(),
                &opencode_discovery(),
                Some("gen-opencode"),
            )
            .unwrap();
            assert!(is_cached_clean(&path, "gen-search"));
        }

        // 2. model_index::search_page heals stale cache on first lookup
        {
            let root = tempfile::tempdir().unwrap();
            let _home = crate::test_env::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-page");

            assert!(model_index::search_page("argon", None, None)
                .unwrap()
                .models
                .is_empty());
            let page =
                model_index::search_page("Orchestrator", Some(ANTIGRAVITY_ID), None).unwrap();
            let ids: Vec<&str> = page
                .models
                .iter()
                .filter_map(|model| model["model_id"].as_str())
                .collect();
            assert_eq!(ids, ["gemini-pro-orchestrator-neon"]);
            assert_eq!(argon_indexed_count(&db), 0);
        }

        // 3. model_index::pinned_model / pinned_labels reject stale Argon before catalog read
        {
            let root = tempfile::tempdir().unwrap();
            let _home = crate::test_env::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-pinned");

            assert!(
                model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                    .unwrap()
                    .is_none()
            );
            assert!(
                model_index::pinned_labels(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                    .unwrap()
                    .is_none()
            );
            assert!(
                model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
                    .unwrap()
                    .is_some()
            );
            assert_eq!(argon_indexed_count(&db), 0);
        }

        // 4. model_index::default_model promotes the surviving model when stale Argon was default
        {
            let root = tempfile::tempdir().unwrap();
            let _home = crate::test_env::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-default");

            let default = model_index::default_model(Some(ANTIGRAVITY_ID))
                .unwrap()
                .unwrap();
            assert_eq!(default["model_id"], "gemini-4-neon-high");
            assert_eq!(default["is_default"], true);
            assert_eq!(argon_indexed_count(&db), 0);
        }
    }

    #[test]
    fn stale_cache_detection_uses_indexed_query_plans() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-plan");

        let range_plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {ORCHESTRATOR_RANGE_QUERY}"))
            .unwrap()
            .query_map(
                params![
                    ANTIGRAVITY_ID,
                    ORCHESTRATOR_RANGE_START,
                    ORCHESTRATOR_RANGE_END
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            range_plan.contains("USING INDEX provider_models_pinned")
                && !range_plan.contains("SCAN provider_models")
                && !range_plan.contains("TEMP B-TREE"),
            "{range_plan}"
        );

        let standalone_plan = db
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {HAS_STANDALONE_OUTSIDE_RANGE_QUERY}"
            ))
            .unwrap()
            .query_map(
                params![
                    ANTIGRAVITY_ID,
                    ORCHESTRATOR_RANGE_START,
                    ORCHESTRATOR_RANGE_END
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            standalone_plan.contains("USING COVERING INDEX provider_models_pinned")
                && !standalone_plan.contains("SCAN provider_models"),
            "{standalone_plan}"
        );

        let fts_plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {PLANNER_CANDIDATES_QUERY}"))
            .unwrap()
            .query_map([planner_search_query("argon").unwrap()], |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            fts_plan.contains("provider_model_search VIRTUAL TABLE INDEX")
                && fts_plan.contains("SEARCH model USING PRIMARY KEY")
                && !fts_plan.contains("SCAN model"),
            "{fts_plan}"
        );
    }

    #[test]
    fn stale_cache_write_failure_isolates_fault_and_preserves_healthy_providers() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-readonly");
        let path = provider_db_path();

        db.execute_batch(
            "CREATE TRIGGER block_antigravity_heal BEFORE UPDATE ON providers
             WHEN NEW.id = 'antigravity'
             BEGIN SELECT RAISE(ABORT, 'simulated cleanup write failure'); END;",
        )
        .unwrap();

        // Catalog read succeeds, keeps OpenCode healthy, and still filters stale Argon in memory.
        let (_, catalog_models) = read_catalog(false, true).unwrap();
        let antigravity_models: Vec<&Value> = catalog_models
            .iter()
            .filter(|model| model["provider_instance_id"] == ANTIGRAVITY_ID)
            .collect();
        let antigravity_ids: Vec<&str> = antigravity_models
            .iter()
            .filter_map(|model| model["model_id"].as_str())
            .collect();
        assert_eq!(
            antigravity_ids,
            ["gemini-4-neon-high", "gemini-pro-orchestrator-neon"]
        );
        assert_eq!(antigravity_models[0]["is_default"], true);
        assert_eq!(
            antigravity_models[0]["provider_model_aliases"],
            json!(["gemini-4-neon"])
        );
        let opencode_ids: Vec<&str> = catalog_models
            .iter()
            .filter(|model| model["provider_instance_id"] == OPENCODE_ID)
            .filter_map(|model| model["model_id"].as_str())
            .collect();
        assert_eq!(opencode_ids, ["opencode/gpt-5", "opencode/claude-4"]);

        // Search, paged search, pinned lookup, and default lookup all succeed and hide stale Argon.
        assert!(model_index::search("argon", None).unwrap().is_empty());
        assert_eq!(
            model_index::search("Orchestrator", Some(ANTIGRAVITY_ID))
                .unwrap()
                .iter()
                .filter_map(|model| model["model_id"].as_str())
                .collect::<Vec<_>>(),
            ["gemini-pro-orchestrator-neon"]
        );
        assert_eq!(
            model_index::search("gpt-5", None)
                .unwrap()
                .iter()
                .filter_map(|model| model["model_id"].as_str())
                .collect::<Vec<_>>(),
            ["opencode/gpt-5"]
        );

        assert!(
            model_index::search_page("argon", Some(ANTIGRAVITY_ID), None)
                .unwrap()
                .models
                .is_empty()
        );
        assert_eq!(
            model_index::search_page("Orchestrator", None, None)
                .unwrap()
                .models
                .iter()
                .filter_map(|model| model["model_id"].as_str())
                .collect::<Vec<_>>(),
            ["gemini-pro-orchestrator-neon"]
        );

        assert!(
            model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                .unwrap()
                .is_none()
        );
        assert!(
            model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
                .unwrap()
                .is_some()
        );
        assert!(model_index::pinned_model(OPENCODE_ID, "opencode/gpt-5")
            .unwrap()
            .is_some());

        let antigravity_default = model_index::default_model(Some(ANTIGRAVITY_ID))
            .unwrap()
            .unwrap();
        assert_eq!(antigravity_default["model_id"], "gemini-4-neon-high");
        assert_eq!(antigravity_default["is_default"], true);
        let opencode_default = model_index::default_model(Some(OPENCODE_ID))
            .unwrap()
            .unwrap();
        assert_eq!(opencode_default["model_id"], "opencode/gpt-5");

        // Write failure must not poison the clean cache; once writes recover, cleanup persists.
        assert!(!is_cached_clean(&path, "gen-readonly"));
        assert_eq!(argon_indexed_count(&db), 1);

        db.execute("DROP TRIGGER block_antigravity_heal", [])
            .unwrap();
        let (_, healed_models) = read_catalog(false, true).unwrap();
        assert!(healed_models
            .iter()
            .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
        assert_eq!(argon_indexed_count(&db), 0);
        assert!(is_cached_clean(&path, "gen-readonly"));
    }

    #[test]
    fn enterprise_argon_is_retained_and_cached_clean() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let enterprise = Discovery {
            models: vec![
                ProviderModel {
                    id: "gemini-4-argon-high".into(),
                    label: "Gemini 4 Argon (High)".into(),
                    is_default: true,
                    family: None,
                },
                ProviderModel {
                    id: "gemini-pro-orchestrator-argon".into(),
                    label: "Orchestrator (Argon)".into(),
                    is_default: false,
                    family: None,
                },
            ],
            ..Discovery::default()
        };
        let db = seed_legacy_db(&enterprise, "gen-enterprise");
        let path = provider_db_path();

        assert!(
            model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                .unwrap()
                .is_some()
        );
        let matches = model_index::search("argon", Some(ANTIGRAVITY_ID)).unwrap();
        let ids: Vec<&str> = matches
            .iter()
            .filter_map(|model| model["model_id"].as_str())
            .collect();
        assert_eq!(
            ids,
            ["gemini-4-argon-high", "gemini-pro-orchestrator-argon"]
        );
        assert_eq!(argon_indexed_count(&db), 1);
        assert!(is_cached_clean(&path, "gen-enterprise"));
    }
}

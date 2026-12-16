// SPDX-License-Identifier: Apache-2.0

use super::*;

fn is_cached_clean(path: &Path, generation: &str) -> bool {
    let cache = ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    matches!(
        cache.get(path),
        Some(CachedAntigravityState::Clean { generation: cached }) if cached == generation
    )
}

fn expire_deferred_heal_for_test(path: &Path) {
    let mut cache = ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(CachedAntigravityState::DeferredHeal { retry_after, .. }) = cache.get_mut(path) {
        *retry_after = Instant::now() - Duration::from_secs(1);
    }
}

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

fn assert_neon_normalized(model: &Value, expected_aliases: Option<&[&str]>) {
    assert_eq!(model["model_id"], "gemini-4-neon-high");
    assert_eq!(model["is_default"], true);
    match expected_aliases {
        Some(aliases) => assert_eq!(model["provider_model_aliases"], json!(aliases)),
        None => assert!(model.get("provider_model_aliases").is_none()),
    }
}

#[test]
fn stale_cache_queries_prune_unavailable_argon_before_catalog_read() {
    let _lock = crate::test_env::lock();

    // 1. model_index::search heals stale cache on first lookup
    {
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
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
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-page");

        assert!(model_index::search_page("argon", None, None)
            .unwrap()
            .models
            .is_empty());
        let page = model_index::search_page("Orchestrator", Some(ANTIGRAVITY_ID), None).unwrap();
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
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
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
        let pinned = model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
            .unwrap()
            .unwrap();
        assert_eq!(pinned["is_default"], true);
        assert_eq!(argon_indexed_count(&db), 0);
    }

    // 4. model_index::default_model promotes the surviving model when stale Argon was default
    {
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-default");

        let default = model_index::default_model(Some(ANTIGRAVITY_ID))
            .unwrap()
            .unwrap();
        assert_neon_normalized(&default, Some(&["gemini-4-neon"]));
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

    for (sql, expected) in [
        (
            FIRST_SURVIVING_QUERY,
            "SEARCH provider_models USING PRIMARY KEY (provider_id=?)",
        ),
        (
            DEFAULT_MODELS_QUERY,
            "SEARCH provider_models USING INDEX provider_models_default",
        ),
        (
            FIRST_ALIASES_QUERY,
            "SEARCH provider_models USING PRIMARY KEY (provider_id=? AND ordinal=?)",
        ),
    ] {
        let plan = db
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([ANTIGRAVITY_ID], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains(expected)
                && !plan.contains("SCAN provider_models")
                && !plan.contains("TEMP B-TREE"),
            "{sql}\n{plan}"
        );
    }
}

#[test]
fn stale_cache_write_failure_normalizes_aliases_and_defaults_across_all_readers() {
    let _lock = crate::test_env::lock();

    // Layout A: stale Argon at ordinal 0 (carrying provider_model_aliases and is_default=true)
    // followed by surviving `gemini-4-neon-high` at ordinal 1.
    {
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-layout-a");
        db.execute_batch(
            "CREATE TRIGGER block_antigravity_heal BEFORE UPDATE ON providers
             WHEN NEW.id = 'antigravity'
             BEGIN SELECT RAISE(ABORT, 'simulated cleanup write failure'); END;",
        )
        .unwrap();

        let (_, catalog_models) = read_catalog(false, true).unwrap();
        let antigravity_models: Vec<&Value> = catalog_models
            .iter()
            .filter(|model| model["provider_instance_id"] == ANTIGRAVITY_ID)
            .collect();
        assert_eq!(antigravity_models.len(), 2);
        assert_neon_normalized(antigravity_models[0], Some(&["gemini-4-neon"]));
        assert_eq!(
            antigravity_models[1]["model_id"],
            "gemini-pro-orchestrator-neon"
        );
        assert!(antigravity_models[1]
            .get("provider_model_aliases")
            .is_none());
        let opencode_ids: Vec<&str> = catalog_models
            .iter()
            .filter(|model| model["provider_instance_id"] == OPENCODE_ID)
            .filter_map(|model| model["model_id"].as_str())
            .collect();
        assert_eq!(opencode_ids, ["opencode/gpt-5", "opencode/claude-4"]);

        // Exact and fuzzy search preserve valid aliases, strip Argon alias, and promote default.
        let exact = model_index::search("gemini-4-neon-high", Some(ANTIGRAVITY_ID)).unwrap();
        assert_eq!(exact.len(), 1);
        assert_neon_normalized(&exact[0], Some(&["gemini-4-neon"]));

        let fuzzy = model_index::search("neon", Some(ANTIGRAVITY_ID)).unwrap();
        assert_eq!(fuzzy.len(), 2);
        assert_neon_normalized(&fuzzy[0], Some(&["gemini-4-neon"]));
        assert!(fuzzy[1].get("provider_model_aliases").is_none());

        // Paged search returns identically normalized entries.
        let page = model_index::search_page("neon", Some(ANTIGRAVITY_ID), None).unwrap();
        assert_eq!(page.models.len(), 2);
        assert_neon_normalized(&page.models[0], Some(&["gemini-4-neon"]));
        assert!(page.models[1].get("provider_model_aliases").is_none());

        // Default lookup preserves valid aliases and promoted default.
        let default = model_index::default_model(Some(ANTIGRAVITY_ID))
            .unwrap()
            .unwrap();
        assert_neon_normalized(&default, Some(&["gemini-4-neon"]));

        // Pinned lookup hides stale Argon and exposes promoted default on surviving model.
        assert!(
            model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                .unwrap()
                .is_none()
        );
        let pinned = model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
            .unwrap()
            .unwrap();
        assert_eq!(pinned["is_default"], true);
        assert!(model_index::pinned_model(OPENCODE_ID, "opencode/gpt-5")
            .unwrap()
            .is_some());
    }

    // Layout B: surviving model at ordinal 0 carries stale Argon alias, while stale Argon
    // at ordinal 1 holds is_default=true.
    {
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let discovery = Discovery {
            models: vec![
                ProviderModel {
                    id: "gemini-4-neon-high".into(),
                    label: "Gemini 4 Neon (High)".into(),
                    is_default: false,
                    family: None,
                },
                ProviderModel {
                    id: "gemini-pro-orchestrator-argon".into(),
                    label: "Orchestrator (Argon)".into(),
                    is_default: true,
                    family: None,
                },
            ],
            provider_model_aliases: vec![
                "gemini-4-neon".into(),
                "gemini-pro-orchestrator-argon".into(),
            ],
            ..Discovery::default()
        };
        let db = seed_legacy_db(&discovery, "gen-layout-b");
        db.execute_batch(
            "CREATE TRIGGER block_antigravity_heal BEFORE UPDATE ON providers
             WHEN NEW.id = 'antigravity'
             BEGIN SELECT RAISE(ABORT, 'simulated cleanup write failure'); END;",
        )
        .unwrap();

        let exact = model_index::search("gemini-4-neon-high", None).unwrap();
        assert_eq!(exact.len(), 1);
        assert_neon_normalized(&exact[0], Some(&["gemini-4-neon"]));

        let page = model_index::search_page("neon", None, None).unwrap();
        assert_eq!(page.models.len(), 1);
        assert_neon_normalized(&page.models[0], Some(&["gemini-4-neon"]));

        let default = model_index::default_model(Some(ANTIGRAVITY_ID))
            .unwrap()
            .unwrap();
        assert_neon_normalized(&default, Some(&["gemini-4-neon"]));
    }

    // Layout C: ordinal 0 only carried the retired Argon alias -> alias field is removed.
    {
        let root = tempfile::tempdir().unwrap();
        let _home =
            crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let discovery = Discovery {
            models: vec![
                ProviderModel {
                    id: "gemini-4-neon-high".into(),
                    label: "Gemini 4 Neon (High)".into(),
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
            provider_model_aliases: vec!["gemini-pro-orchestrator-argon".into()],
            ..Discovery::default()
        };
        let db = seed_legacy_db(&discovery, "gen-layout-c");
        db.execute_batch(
            "CREATE TRIGGER block_antigravity_heal BEFORE UPDATE ON providers
             WHEN NEW.id = 'antigravity'
             BEGIN SELECT RAISE(ABORT, 'simulated cleanup write failure'); END;",
        )
        .unwrap();

        let exact = model_index::search("gemini-4-neon-high", Some(ANTIGRAVITY_ID)).unwrap();
        assert_eq!(exact.len(), 1);
        assert_neon_normalized(&exact[0], None);
    }
}

#[test]
fn persistent_write_lock_throttles_detection_and_write_retries_until_cooldown() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-locked");
    let path = provider_db_path();

    // Hold a real SQLite write lock on a separate connection.
    let lock_conn = Connection::open(&path).unwrap();
    lock_conn.execute_batch("BEGIN IMMEDIATE").unwrap();

    let detect_before = DETECTION_RUNS.load(Ordering::SeqCst);
    let heal_before = HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst);

    // Run all five query entry points under the persistent write lock.
    let (_, catalog_models) = read_catalog(false, true).unwrap();
    assert!(catalog_models
        .iter()
        .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
    assert!(catalog_models
        .iter()
        .any(|model| model["model_id"] == "opencode/gpt-5"));

    let searched = model_index::search("neon", Some(ANTIGRAVITY_ID)).unwrap();
    assert_neon_normalized(&searched[0], Some(&["gemini-4-neon"]));

    let paged = model_index::search_page("neon", Some(ANTIGRAVITY_ID), None).unwrap();
    assert_neon_normalized(&paged.models[0], Some(&["gemini-4-neon"]));

    assert!(
        model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
            .unwrap()
            .unwrap()["is_default"],
        true
    );

    let default = model_index::default_model(Some(ANTIGRAVITY_ID))
        .unwrap()
        .unwrap();
    assert_neon_normalized(&default, Some(&["gemini-4-neon"]));

    // Only the first query ran detection and attempted a write; subsequent queries
    // reused the deferred-heal overlay without rescanning or contending on the lock.
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 1);
    assert!(!is_cached_clean(&path, "gen-locked"));
    assert_eq!(argon_indexed_count(&db), 1);

    // Release the write lock and expire the retry cooldown: persistence succeeds on the
    // next query without re-running detection, then transitions the cache to Clean.
    lock_conn.execute_batch("ROLLBACK").unwrap();
    drop(lock_conn);
    expire_deferred_heal_for_test(&path);

    let (_, healed_models) = read_catalog(false, true).unwrap();
    assert!(healed_models
        .iter()
        .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 2);
    assert_eq!(argon_indexed_count(&db), 0);
    assert!(is_cached_clean(&path, "gen-locked"));

    // Further reads hit the Clean cache with zero additional detections or writes.
    let _ = model_index::search("neon", Some(ANTIGRAVITY_ID)).unwrap();
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 2);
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
    let heal_before = HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst);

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
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 0);
    assert!(is_cached_clean(&path, "gen-enterprise"));
}

struct TestFlightGateHandle {
    gate: Arc<TestFlightGate>,
}

impl TestFlightGateHandle {
    fn install() -> Self {
        let gate = Arc::new(TestFlightGate {
            entered: Mutex::new(false),
            entered_cv: Condvar::new(),
            released: Mutex::new(false),
            released_cv: Condvar::new(),
        });
        *TEST_FLIGHT_GATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&gate));
        Self { gate }
    }

    fn wait_entered(&self) {
        let mut entered = self
            .gate
            .entered
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*entered {
            let (next, timeout) = self
                .gate
                .entered_cv
                .wait_timeout(entered, Duration::from_secs(5))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            entered = next;
            assert!(!timeout.timed_out(), "timed out waiting for leader flight");
        }
    }

    fn release(&self) {
        let mut released = self
            .gate
            .released
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *released = true;
        self.gate.released_cv.notify_all();
    }
}

impl Drop for TestFlightGateHandle {
    fn drop(&mut self) {
        self.release();
        TEST_FLIGHT_GATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
    }
}

fn wait_for_coalesced_waiters(target: usize) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while FLIGHT_COALESCED_WAITERS.load(Ordering::SeqCst) < target {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {target} coalesced waiters (got {})",
            FLIGHT_COALESCED_WAITERS.load(Ordering::SeqCst)
        );
        std::thread::yield_now();
    }
}

fn run_concurrent_mixed_readers() -> Vec<std::thread::JoinHandle<()>> {
    vec![
        std::thread::spawn(|| {
            let searched = model_index::search("neon", Some(ANTIGRAVITY_ID)).unwrap();
            assert_neon_normalized(&searched[0], Some(&["gemini-4-neon"]));
        }),
        std::thread::spawn(|| {
            let paged = model_index::search_page("neon", Some(ANTIGRAVITY_ID), None).unwrap();
            assert_neon_normalized(&paged.models[0], Some(&["gemini-4-neon"]));
        }),
        std::thread::spawn(|| {
            assert!(
                model_index::pinned_model(ANTIGRAVITY_ID, "gemini-pro-orchestrator-argon")
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                model_index::pinned_model(ANTIGRAVITY_ID, "gemini-4-neon-high")
                    .unwrap()
                    .unwrap()["is_default"],
                true
            );
        }),
        std::thread::spawn(|| {
            let default = model_index::default_model(Some(ANTIGRAVITY_ID))
                .unwrap()
                .unwrap();
            assert_neon_normalized(&default, Some(&["gemini-4-neon"]));
        }),
        std::thread::spawn(|| {
            let (_, catalog_models) = read_catalog(false, true).unwrap();
            assert!(catalog_models
                .iter()
                .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
            let neon = catalog_models
                .iter()
                .find(|model| model["model_id"] == "gemini-4-neon-high")
                .unwrap();
            assert_neon_normalized(neon, Some(&["gemini-4-neon"]));
        }),
    ]
}

#[test]
fn read_catalog_reuses_cached_overlay_without_rescanning_after_write_failure() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-no-rescan");
    db.execute_batch(
        "CREATE TRIGGER block_antigravity_heal BEFORE UPDATE ON providers
         WHEN NEW.id = 'antigravity'
         BEGIN SELECT RAISE(ABORT, 'simulated cleanup write failure'); END;",
    )
    .unwrap();

    let detect_before = DETECTION_RUNS.load(Ordering::SeqCst);
    let heal_before = HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst);
    let prune_before = PRUNE_DISCOVERY_RUNS.load(Ordering::SeqCst);

    for _ in 0..5 {
        let (_, catalog_models) = read_catalog(false, true).unwrap();
        let antigravity_models: Vec<&Value> = catalog_models
            .iter()
            .filter(|model| model["provider_instance_id"] == ANTIGRAVITY_ID)
            .collect();
        assert_eq!(antigravity_models.len(), 2);
        assert_neon_normalized(antigravity_models[0], Some(&["gemini-4-neon"]));
        assert_eq!(
            antigravity_models[1]["model_id"],
            "gemini-pro-orchestrator-neon"
        );
        assert!(antigravity_models[1]
            .get("provider_model_aliases")
            .is_none());
        assert!(catalog_models
            .iter()
            .any(|model| model["model_id"] == "opencode/gpt-5"));
    }

    // Only the initial failed heal attempt scanned models or ran prune_discovery;
    // subsequent full-catalog reads reused the cached overlay directly.
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 1);
    assert_eq!(
        PRUNE_DISCOVERY_RUNS.load(Ordering::SeqCst) - prune_before,
        1
    );
}

#[test]
fn concurrent_first_queries_coalesce_detection_and_heal_write() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-concurrent-cold");
    let path = provider_db_path();

    let detect_before = DETECTION_RUNS.load(Ordering::SeqCst);
    let heal_before = HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst);
    let waiters_before = FLIGHT_COALESCED_WAITERS.load(Ordering::SeqCst);

    let gate = TestFlightGateHandle::install();
    let leader = std::thread::spawn(|| {
        let (_, catalog_models) = read_catalog(false, true).unwrap();
        assert!(catalog_models
            .iter()
            .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
    });
    gate.wait_entered();

    let followers = run_concurrent_mixed_readers();
    wait_for_coalesced_waiters(waiters_before + followers.len());
    gate.release();

    leader.join().unwrap();
    for handle in followers {
        handle.join().unwrap();
    }

    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 1);
    assert_eq!(argon_indexed_count(&db), 0);
    assert!(is_cached_clean(&path, "gen-concurrent-cold"));
}

#[test]
fn concurrent_cooldown_retry_coalesces_write_attempts() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let db = seed_legacy_db(&stale_antigravity_discovery(), "gen-concurrent-retry");
    let path = provider_db_path();

    let lock_conn = Connection::open(&path).unwrap();
    lock_conn.execute_batch("BEGIN IMMEDIATE").unwrap();

    let detect_before = DETECTION_RUNS.load(Ordering::SeqCst);
    let heal_before = HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst);

    let _ = read_catalog(false, true).unwrap();
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 1);

    // Cooldown expires while the write lock is still held: all 6 concurrent queries
    // coalesce into a single retry attempt with zero re-detections.
    expire_deferred_heal_for_test(&path);
    let waiters_before = FLIGHT_COALESCED_WAITERS.load(Ordering::SeqCst);
    let gate = TestFlightGateHandle::install();
    let leader = std::thread::spawn(|| {
        let (_, catalog_models) = read_catalog(false, true).unwrap();
        assert!(catalog_models
            .iter()
            .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
    });
    gate.wait_entered();
    let followers = run_concurrent_mixed_readers();
    wait_for_coalesced_waiters(waiters_before + followers.len());
    gate.release();
    leader.join().unwrap();
    for handle in followers {
        handle.join().unwrap();
    }
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 2);
    assert_eq!(argon_indexed_count(&db), 1);

    // Release lock and expire cooldown again: all 6 concurrent queries coalesce into
    // one successful heal without re-running detection, transitioning cache to Clean.
    lock_conn.execute_batch("ROLLBACK").unwrap();
    drop(lock_conn);
    expire_deferred_heal_for_test(&path);
    let waiters_before = FLIGHT_COALESCED_WAITERS.load(Ordering::SeqCst);
    let gate = TestFlightGateHandle::install();
    let leader = std::thread::spawn(|| {
        let (_, catalog_models) = read_catalog(false, true).unwrap();
        assert!(catalog_models
            .iter()
            .all(|model| model["model_id"] != "gemini-pro-orchestrator-argon"));
    });
    gate.wait_entered();
    let followers = run_concurrent_mixed_readers();
    wait_for_coalesced_waiters(waiters_before + followers.len());
    gate.release();
    leader.join().unwrap();
    for handle in followers {
        handle.join().unwrap();
    }
    assert_eq!(DETECTION_RUNS.load(Ordering::SeqCst) - detect_before, 1);
    assert_eq!(HEAL_WRITE_ATTEMPTS.load(Ordering::SeqCst) - heal_before, 3);
    assert_eq!(argon_indexed_count(&db), 0);
    assert!(is_cached_clean(&path, "gen-concurrent-retry"));
}

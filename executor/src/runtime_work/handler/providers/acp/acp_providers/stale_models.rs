// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, LazyLock, Mutex},
    time::{Duration, Instant},
};

#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use wegent_acp_harness::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models,
};

use super::*;

const CLEAN_CACHE_CAPACITY: usize = 32;
const HEAL_BUSY_TIMEOUT: Duration = Duration::from_millis(50);
const HEAL_RETRY_COOLDOWN: Duration = Duration::from_secs(30);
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

const FIRST_SURVIVING_QUERY: &str = "
    SELECT model_id FROM provider_models
    WHERE provider_id = ?1
    ORDER BY ordinal
";

const DEFAULT_MODELS_QUERY: &str = "
    SELECT model_id FROM provider_models INDEXED BY provider_models_default
    WHERE provider_id = ?1 AND is_default = 1
    ORDER BY ordinal
";

const FIRST_ALIASES_QUERY: &str = "
    SELECT json_extract(payload, '$.provider_model_aliases')
    FROM provider_models
    WHERE provider_id = ?1 AND ordinal = 0
";

/// Read-only in-memory projection applied uniformly across all query entry
/// points when stale legacy Antigravity models cannot be persisted immediately
/// (e.g. read-only SQLite store, persistent write lock, or cursor continuation).
#[derive(Clone, Debug)]
pub(super) struct StaleAntigravityOverlay {
    generation: String,
    stale_ids: HashSet<String>,
    first_surviving_model_id: Option<String>,
    promote_first_to_default: bool,
    cleaned_aliases: Vec<String>,
}

impl StaleAntigravityOverlay {
    pub(super) fn generation(&self) -> &str {
        &self.generation
    }

    pub(super) fn cleaned_aliases(&self) -> &[String] {
        &self.cleaned_aliases
    }

    pub(super) fn promotes_first_to_default(&self) -> bool {
        self.promote_first_to_default
    }

    pub(super) fn is_stale(&self, model_id: &str) -> bool {
        self.stale_ids.contains(model_id)
    }

    pub(super) fn is_stale_payload(&self, value: &Value) -> bool {
        value["provider_instance_id"].as_str() == Some(ANTIGRAVITY_ID)
            && value["model_id"]
                .as_str()
                .is_some_and(|model_id| self.stale_ids.contains(model_id))
    }

    pub(super) fn is_promoted_default(&self, model_id: &str) -> bool {
        self.promote_first_to_default && self.first_surviving_model_id.as_deref() == Some(model_id)
    }

    /// Reconciles `is_default` and `provider_model_aliases` on surviving
    /// Antigravity payloads so unhealed index reads match `prune_discovery` +
    /// `AcpProvider::public_models` identically.
    pub(super) fn normalize_payload(&self, value: &mut Value) {
        if value["provider_instance_id"].as_str() != Some(ANTIGRAVITY_ID) {
            return;
        }
        let is_first = self.first_surviving_model_id.as_deref() == value["model_id"].as_str();
        let Some(obj) = value.as_object_mut() else {
            return;
        };
        if is_first {
            if self.promote_first_to_default {
                obj.insert("is_default".into(), Value::Bool(true));
            }
            if self.cleaned_aliases.is_empty() {
                obj.remove("provider_model_aliases");
            } else {
                obj.insert("provider_model_aliases".into(), json!(self.cleaned_aliases));
            }
        } else {
            obj.remove("provider_model_aliases");
        }
    }
}

#[derive(Clone)]
enum FlightOutcome {
    Clean,
    Overlay(Arc<StaleAntigravityOverlay>),
}

struct InFlightCleanup {
    result: Mutex<Option<FlightOutcome>>,
    ready: Condvar,
}

impl InFlightCleanup {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            result: Mutex::new(None),
            ready: Condvar::new(),
        })
    }

    fn wait(&self) -> Option<Arc<StaleAntigravityOverlay>> {
        #[cfg(test)]
        FLIGHT_COALESCED_WAITERS.fetch_add(1, Ordering::SeqCst);

        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.is_none() {
            guard = self
                .ready
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        match guard.as_ref() {
            Some(FlightOutcome::Overlay(overlay)) => Some(Arc::clone(overlay)),
            _ => None,
        }
    }

    fn publish(&self, outcome: FlightOutcome) {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(outcome);
        self.ready.notify_all();
    }
}

struct InFlightGuard {
    path: PathBuf,
    flight: Arc<InFlightCleanup>,
    completed: bool,
}

impl InFlightGuard {
    fn finish(
        mut self,
        outcome: FlightOutcome,
        next_state: Option<CachedAntigravityState>,
    ) -> Option<Arc<StaleAntigravityOverlay>> {
        self.completed = true;
        self.commit_state(outcome.clone(), next_state);
        match outcome {
            FlightOutcome::Clean => None,
            FlightOutcome::Overlay(overlay) => Some(overlay),
        }
    }

    fn commit_state(&self, outcome: FlightOutcome, next_state: Option<CachedAntigravityState>) {
        {
            let mut cache = ANTIGRAVITY_CACHE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let still_current = matches!(
                cache.get(&self.path),
                Some(CachedAntigravityState::InFlight { flight, .. })
                    if Arc::ptr_eq(flight, &self.flight)
            );
            if still_current {
                match next_state {
                    Some(state) => {
                        cache.insert(self.path.clone(), state);
                    }
                    None => {
                        cache.remove(&self.path);
                    }
                }
            }
        }
        self.flight.publish(outcome);
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            self.commit_state(FlightOutcome::Clean, None);
        }
    }
}

enum CachedAntigravityState {
    Clean {
        generation: String,
    },
    DeferredHeal {
        generation: String,
        overlay: Arc<StaleAntigravityOverlay>,
        retry_after: Instant,
    },
    InFlight {
        generation: String,
        existing_overlay: Option<Arc<StaleAntigravityOverlay>>,
        flight: Arc<InFlightCleanup>,
    },
}

static ANTIGRAVITY_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedAntigravityState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static DETECTION_RUNS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static HEAL_WRITE_ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static PRUNE_DISCOVERY_RUNS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static FLIGHT_COALESCED_WAITERS: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
struct TestFlightGate {
    entered: Mutex<bool>,
    entered_cv: Condvar,
    released: Mutex<bool>,
    released_cv: Condvar,
}

#[cfg(test)]
static TEST_FLIGHT_GATE: LazyLock<Mutex<Option<Arc<TestFlightGate>>>> =
    LazyLock::new(|| Mutex::new(None));

#[cfg(test)]
fn wait_on_test_flight_gate() {
    let gate = TEST_FLIGHT_GATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    let Some(gate) = gate else {
        return;
    };
    {
        let mut entered = gate
            .entered
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *entered = true;
        gate.entered_cv.notify_all();
    }
    let mut released = gate
        .released
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    while !*released {
        let (next, timeout) = gate
            .released_cv
            .wait_timeout(released, Duration::from_secs(5))
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        released = next;
        if timeout.timed_out() {
            break;
        }
    }
}

pub(super) fn should_check_provider(provider: Option<&str>) -> bool {
    provider.is_none() || provider == Some(ANTIGRAVITY_ID)
}

fn insert_cache_locked(
    cache: &mut HashMap<PathBuf, CachedAntigravityState>,
    path: &Path,
    state: CachedAntigravityState,
) {
    if cache.len() >= CLEAN_CACHE_CAPACITY && !cache.contains_key(path) {
        cache.retain(|_, entry| matches!(entry, CachedAntigravityState::InFlight { .. }));
    }
    cache.insert(path.to_path_buf(), state);
}

pub(super) fn record_cleaned(path: &Path, generation: String) {
    let mut cache = ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    insert_cache_locked(
        &mut cache,
        path,
        CachedAntigravityState::Clean { generation },
    );
}

pub(super) fn invalidate_cleaned(path: &Path) {
    let mut cache = ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.remove(path);
}

enum ClaimDecision {
    Clean,
    Deferred(Arc<StaleAntigravityOverlay>),
    Wait(Arc<InFlightCleanup>),
    Lead {
        guard: InFlightGuard,
        existing_overlay: Option<Arc<StaleAntigravityOverlay>>,
    },
}

fn claim_flight(path: &Path, generation: &str, allow_heal: bool, now: Instant) -> ClaimDecision {
    let mut cache = ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match cache.get(path) {
        Some(CachedAntigravityState::Clean { generation: cached }) if cached == generation => {
            return ClaimDecision::Clean;
        }
        Some(CachedAntigravityState::DeferredHeal {
            generation: cached,
            overlay,
            retry_after,
        }) if cached == generation => {
            if !allow_heal || now < *retry_after {
                return ClaimDecision::Deferred(Arc::clone(overlay));
            }
            let existing = Arc::clone(overlay);
            let flight = InFlightCleanup::new();
            insert_cache_locked(
                &mut cache,
                path,
                CachedAntigravityState::InFlight {
                    generation: generation.to_owned(),
                    existing_overlay: Some(Arc::clone(&existing)),
                    flight: Arc::clone(&flight),
                },
            );
            return ClaimDecision::Lead {
                guard: InFlightGuard {
                    path: path.to_path_buf(),
                    flight,
                    completed: false,
                },
                existing_overlay: Some(existing),
            };
        }
        Some(CachedAntigravityState::InFlight {
            generation: cached,
            existing_overlay,
            flight,
        }) if cached == generation => {
            if !allow_heal {
                if let Some(overlay) = existing_overlay {
                    return ClaimDecision::Deferred(Arc::clone(overlay));
                }
            }
            return ClaimDecision::Wait(Arc::clone(flight));
        }
        _ => {}
    }

    let flight = InFlightCleanup::new();
    insert_cache_locked(
        &mut cache,
        path,
        CachedAntigravityState::InFlight {
            generation: generation.to_owned(),
            existing_overlay: None,
            flight: Arc::clone(&flight),
        },
    );
    ClaimDecision::Lead {
        guard: InFlightGuard {
            path: path.to_path_buf(),
            flight,
            completed: false,
        },
        existing_overlay: None,
    }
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
    #[cfg(test)]
    PRUNE_DISCOVERY_RUNS.fetch_add(1, Ordering::SeqCst);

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

/// Read-only O(log n) lookup of stale Antigravity overlay. Reuses the bounded
/// per-(path, generation) cache and coalesces concurrent cold detections so
/// steady-state and deferred-heal reads perform only a single index lookup.
pub(super) fn detect_stale_antigravity_models(
    db: &Connection,
    path: &Path,
) -> Result<Option<Arc<StaleAntigravityOverlay>>, AppIpcError> {
    let Some(generation) = generation_in(db, ANTIGRAVITY_ID)? else {
        return Ok(None);
    };
    let now = Instant::now();
    Ok(match claim_flight(path, &generation, false, now) {
        ClaimDecision::Clean => None,
        ClaimDecision::Deferred(overlay) => Some(overlay),
        ClaimDecision::Wait(flight) => flight.wait(),
        ClaimDecision::Lead { guard, .. } => {
            #[cfg(test)]
            wait_on_test_flight_gate();

            match detect_stale_overlay(db, &generation) {
                DetectResult::Clean => guard.finish(
                    FlightOutcome::Clean,
                    Some(CachedAntigravityState::Clean { generation }),
                ),
                DetectResult::Uncertain => guard.finish(FlightOutcome::Clean, None),
                DetectResult::Stale(overlay) => {
                    // Mark retry_after = now so the next writable query can attempt
                    // persistence once without re-running detection.
                    guard.finish(
                        FlightOutcome::Overlay(Arc::clone(&overlay)),
                        Some(CachedAntigravityState::DeferredHeal {
                            generation,
                            overlay,
                            retry_after: now,
                        }),
                    )
                }
            }
        }
    })
}

/// Ensures stale legacy Antigravity orchestrator models are pruned once per
/// Antigravity generation. Concurrent callers for the same `(path, generation)`
/// coalesce onto a single leader (both on cold detection and on cooldown retry)
/// to avoid duplicate detection and write-lock contention. Write failures are
/// isolated with a bounded cooldown and return the unified overlay for callers.
pub(super) fn ensure_antigravity_clean(
    db: &mut Connection,
    path: &Path,
) -> Result<Option<Arc<StaleAntigravityOverlay>>, AppIpcError> {
    Ok(generation_in(db, ANTIGRAVITY_ID)?
        .and_then(|generation| ensure_generation_clean(db, path, generation)))
}

fn ensure_generation_clean(
    db: &mut Connection,
    path: &Path,
    generation: String,
) -> Option<Arc<StaleAntigravityOverlay>> {
    let now = Instant::now();
    let (guard, overlay) = match claim_flight(path, &generation, true, now) {
        ClaimDecision::Clean => return None,
        ClaimDecision::Deferred(overlay) => return Some(overlay),
        ClaimDecision::Wait(flight) => return flight.wait(),
        ClaimDecision::Lead {
            guard,
            existing_overlay: Some(overlay),
        } => {
            #[cfg(test)]
            wait_on_test_flight_gate();
            (guard, overlay)
        }
        ClaimDecision::Lead {
            guard,
            existing_overlay: None,
        } => {
            #[cfg(test)]
            wait_on_test_flight_gate();

            match detect_stale_overlay(db, &generation) {
                DetectResult::Clean => {
                    return guard.finish(
                        FlightOutcome::Clean,
                        Some(CachedAntigravityState::Clean { generation }),
                    );
                }
                DetectResult::Uncertain => {
                    return guard.finish(FlightOutcome::Clean, None);
                }
                DetectResult::Stale(overlay) => (guard, overlay),
            }
        }
    };

    let _ = db.busy_timeout(HEAL_BUSY_TIMEOUT);
    let result = try_heal_antigravity_row(db);
    let _ = db.busy_timeout(DB_BUSY_TIMEOUT);
    match result {
        Ok(Some(healed_generation)) => guard.finish(
            FlightOutcome::Clean,
            Some(CachedAntigravityState::Clean {
                generation: healed_generation,
            }),
        ),
        Ok(None) => guard.finish(FlightOutcome::Clean, None),
        Err(()) => guard.finish(
            FlightOutcome::Overlay(Arc::clone(&overlay)),
            Some(CachedAntigravityState::DeferredHeal {
                generation,
                overlay,
                retry_after: Instant::now() + HEAL_RETRY_COOLDOWN,
            }),
        ),
    }
}

enum DetectResult {
    Clean,
    Uncertain,
    Stale(Arc<StaleAntigravityOverlay>),
}

fn detect_stale_overlay(db: &Connection, generation: &str) -> DetectResult {
    #[cfg(test)]
    DETECTION_RUNS.fetch_add(1, Ordering::SeqCst);

    let Ok((orchestrators, has_standalone_in_range)) = fetch_orchestrator_range(db) else {
        return DetectResult::Uncertain;
    };
    if orchestrators.is_empty() {
        return DetectResult::Clean;
    }
    let Ok(has_standalone) = (if has_standalone_in_range {
        Ok(true)
    } else {
        db.query_row(
            HAS_STANDALONE_OUTSIDE_RANGE_QUERY,
            params![
                ANTIGRAVITY_ID,
                ORCHESTRATOR_RANGE_START,
                ORCHESTRATOR_RANGE_END
            ],
            |row| row.get::<_, bool>(0),
        )
    }) else {
        return DetectResult::Uncertain;
    };
    if !has_standalone {
        return DetectResult::Clean;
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
        return if query_failed {
            DetectResult::Uncertain
        } else {
            DetectResult::Clean
        };
    }
    DetectResult::Stale(Arc::new(build_stale_overlay(db, generation, stale_ids)))
}

fn build_stale_overlay(
    db: &Connection,
    generation: &str,
    stale_ids: HashSet<String>,
) -> StaleAntigravityOverlay {
    let first_surviving_model_id = first_surviving_model(db, &stale_ids);
    let promote_first_to_default =
        first_surviving_model_id.is_some() && !has_surviving_default(db, &stale_ids);
    let cleaned_aliases = read_cleaned_aliases(db, &stale_ids);
    StaleAntigravityOverlay {
        generation: generation.to_owned(),
        stale_ids,
        first_surviving_model_id,
        promote_first_to_default,
        cleaned_aliases,
    }
}

fn first_surviving_model(db: &Connection, stale_ids: &HashSet<String>) -> Option<String> {
    let mut stmt = db.prepare_cached(FIRST_SURVIVING_QUERY).ok()?;
    let mut rows = stmt.query([ANTIGRAVITY_ID]).ok()?;
    while let Some(row) = rows.next().ok()? {
        let model_id: String = row.get(0).ok()?;
        if !stale_ids.contains(&model_id) {
            return Some(model_id);
        }
    }
    None
}

fn has_surviving_default(db: &Connection, stale_ids: &HashSet<String>) -> bool {
    let Ok(mut stmt) = db.prepare_cached(DEFAULT_MODELS_QUERY) else {
        return true;
    };
    let Ok(mut rows) = stmt.query([ANTIGRAVITY_ID]) else {
        return true;
    };
    while let Ok(Some(row)) = rows.next() {
        if let Ok(model_id) = row.get::<_, String>(0) {
            if !stale_ids.contains(&model_id) {
                return true;
            }
        }
    }
    false
}

fn read_cleaned_aliases(db: &Connection, stale_ids: &HashSet<String>) -> Vec<String> {
    let raw_aliases: Option<String> = db
        .query_row(FIRST_ALIASES_QUERY, [ANTIGRAVITY_ID], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()
        .ok()
        .flatten()
        .flatten();
    let Some(raw) = raw_aliases else {
        return Vec::new();
    };
    let mut aliases: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    aliases.retain(|alias| !stale_ids.contains(alias));
    aliases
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
    #[cfg(test)]
    HEAL_WRITE_ATTEMPTS.fetch_add(1, Ordering::SeqCst);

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
    let before = inventory::revision(&tx).map_err(|_| ())?;
    let updated_snapshot = serde_json::to_string(&discovery).map_err(|_| ())?;
    let config = inventory::config(&provider, &discovery, &generation, updated_snapshot.len())
        .map_err(|_| ())?;
    let written = tx
        .execute(
            "UPDATE providers SET snapshot = ?2, config = ?5
             WHERE id = ?1 AND generation = ?3 AND snapshot = ?4",
            params![
                provider.id,
                updated_snapshot,
                generation,
                raw_snapshot,
                config
            ],
        )
        .map_err(|_| ())?;
    if written > 0 {
        model_index::replace(&tx, &provider, &discovery).map_err(|_| ())?;
    }
    inventory::commit_change(tx, before, ANTIGRAVITY_ID, None, Some(&discovery)).map_err(|_| ())?;
    Ok(Some(generation))
}

#[cfg(test)]
#[path = "stale_models/tests.rs"]
mod tests;

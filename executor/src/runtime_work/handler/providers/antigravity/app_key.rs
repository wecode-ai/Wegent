// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{model_index, provider_db, store_error, stored_provider, AppIpcError, Discovery};
use crate::server::local_model_proxy::HarnessTurnRoute;
use rusqlite::{Connection, OptionalExtension};
use std::{sync::Mutex, time::Duration};
use wegent_acp_harness::Launch;

#[path = "app_key/turn.rs"]
pub(in crate::runtime_work::handler) mod turn;

#[cfg(test)]
#[path = "app_key/tests.rs"]
mod tests;

#[cfg(all(test, target_os = "macos"))]
use tests as fixture;

#[cfg(all(not(test), target_os = "macos", feature = "antigravity-desktop-e2e"))]
mod fixture {
    use super::UNAVAILABLE;

    pub(super) fn keychain_path() -> Result<std::path::PathBuf, &'static str> {
        Ok(crate::runtime_work::store::runtime_work_dir().join("billing.keychain-db"))
    }

    pub(super) fn model_port() -> Result<u16, &'static str> {
        std::env::var("WEWORK_E2E_MODEL_SERVER_PORT")
            .map_err(|_| UNAVAILABLE)?
            .parse()
            .map_err(|_| UNAVAILABLE)
    }
}

// Pin the credential source and model destination together for the process lifetime.
#[cfg(target_os = "macos")]
fn isolated_billing() -> bool {
    static ISOLATED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ISOLATED
        .get_or_init(|| cfg!(test) || std::env::var("VITE_WEWORK_E2E").as_deref() == Ok("true"))
}

// Older executors accept only ASCII alphanumerics and hyphens. They must
// reject this binding instead of launching a generic ACP session with OAuth.
pub(in crate::runtime_work::handler) const ID: &str = "antigravity_app";
pub(in crate::runtime_work::handler) const LABEL: &str = "Antigravity · App Key";
pub(in crate::runtime_work::handler) const UNAVAILABLE: &str =
    "Antigravity App Key is unavailable. Check the Gemini API key in Antigravity and allow Keychain access.";

impl super::AcpProvider {
    pub(super) fn antigravity_app() -> Self {
        Self {
            id: ID.into(),
            kind: ID.into(),
            label: LABEL.into(),
            ..Self::antigravity()
        }
    }
}

// An explicit App Key setup predating the selector is already opted in.
// Store the preference in the existing provider config, separate from model data.
#[derive(serde::Deserialize, serde::Serialize)]
struct Preference {
    enabled: bool,
    version: i64,
}

// Derived fields reject duplicate keys. A missing preference is a preview
// install, while an explicit null or a non-object is damaged configuration.
#[derive(serde::Deserialize)]
struct BillingConfig {
    #[serde(default, deserialize_with = "present_preference")]
    billing: Option<Preference>,
}

fn present_preference<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<Preference>, D::Error> {
    use serde::Deserialize;
    let value = <&serde_json::value::RawValue>::deserialize(input)?;
    if !value.get().starts_with('{') {
        return Err(serde::de::Error::custom("Expected a billing object"));
    }
    serde_json::from_str(value.get())
        .map(Some)
        .map_err(serde::de::Error::custom)
}

fn invalid_billing() -> AppIpcError {
    AppIpcError::new("invalid_billing", "Invalid Antigravity billing preference")
}

pub(super) fn billing(db: &Connection) -> Result<(bool, i64), AppIpcError> {
    let config: Option<String> = db
        .query_row("SELECT config FROM providers WHERE id=?1", [ID], |row| {
            row.get(0)
        })
        .optional()
        .map_err(store_error)?;
    let Some(config) = config else {
        return Ok((true, 0));
    };
    if !config.trim_start().starts_with('{') {
        return Err(invalid_billing());
    }
    let config: BillingConfig = serde_json::from_str(&config).map_err(|_| invalid_billing())?;
    if let Some(pref) = config.billing {
        if pref.version < 0 {
            return Err(invalid_billing());
        }
        return Ok((pref.enabled, pref.version));
    }
    // Read a preview install without creating, migrating or clearing its tables.
    if !model_index::table_exists(db, "antigravity_billing").map_err(store_error)? {
        return Ok((true, 0));
    }
    let row = db
        .query_row(
            "SELECT enabled, version FROM antigravity_billing WHERE id=?1",
            [ID],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|error| match error {
            rusqlite::Error::InvalidColumnType(..) => invalid_billing(),
            other => store_error(other),
        })?;
    match row {
        None => Ok((true, 0)),
        Some((enabled @ (0 | 1), version)) if version > 0 => Ok((enabled == 1, version)),
        _ => Err(invalid_billing()),
    }
}

fn next_preference(
    db: &Connection,
    enabled: bool,
    expected: Option<i64>,
) -> Result<(Preference, bool), AppIpcError> {
    let (current, version) = billing(db)?;
    if expected.is_some_and(|expected| version != expected) {
        return Err(AppIpcError::new(
            "acp_provider_update_conflict",
            "Antigravity billing changed",
        ));
    }
    let changed = enabled != current;
    let version = version
        .checked_add(i64::from(changed))
        .ok_or_else(|| super::invalid_provider("Invalid Antigravity billing version"))?;
    Ok((Preference { enabled, version }, changed))
}

pub(super) fn saved_config(
    db: &Connection,
    provider: &super::AcpProvider,
) -> Result<String, AppIpcError> {
    let (preference, _) = next_preference(db, true, Some(provider.billing_version))?;
    let mut config = serde_json::to_value(provider).map_err(store_error)?;
    config["billing"] = serde_json::to_value(preference).map_err(store_error)?;
    Ok(config.to_string())
}

// A quick-chat window can submit an old draft before a settings notification
// reaches it. A new chat must start with the explicitly selected billing method.
pub(super) fn new_chat_revision(id: &str) -> Result<String, AppIpcError> {
    let mut db = provider_db()?;
    let tx = db.transaction().map_err(store_error)?;
    let provider = stored_provider(&tx, id)?
        .filter(|p| p.id == id && p.kind == id)
        .ok_or_else(|| AppIpcError::new("provider_unavailable", "Antigravity is not configured"))?;
    if turn::selection(&tx)?.0 != (id == ID) {
        return Err(AppIpcError::new(
            "provider_binding_changed",
            "Antigravity billing changed. Select Antigravity again.",
        ));
    }
    Ok(provider.revision())
}

pub(super) fn prepare_save(
    provider: &mut super::AcpProvider,
    input: &super::SaveProvider,
) -> Result<Option<String>, AppIpcError> {
    if provider.id != ID {
        return super::provider_generation(&provider.id);
    }
    let mut db = provider_db()?;
    let tx = db.transaction().map_err(store_error)?;
    let connection = super::app_key_connection_generation(&tx)?;
    let (generation, enabled, version) = versions_in(&tx)?;
    // A form opened before a switch to subscription must not opt back in.
    // Discovery is separately guarded by the captured generation and version.
    if input.expected_app_key != Some(generation.is_some() && enabled)
        || input.id.is_some() != generation.is_some()
        || input.expected_generation != connection
    {
        return Err(AppIpcError::new(
            "acp_provider_update_conflict",
            "Antigravity configuration changed. Reopen settings to retry.",
        ));
    }
    provider.billing_version = version;
    Ok(generation)
}

fn current_versions() -> Result<(Option<String>, bool, i64), AppIpcError> {
    let mut db = provider_db()?;
    let tx = db.transaction().map_err(store_error)?;
    versions_in(&tx)
}

fn versions_in(db: &Connection) -> Result<(Option<String>, bool, i64), AppIpcError> {
    let generation = super::generation_in(db, ID)?;
    let (enabled, version) = billing(db)?;
    Ok((generation, enabled, version))
}

// Cross-window billing changes do not invalidate the model snapshots.
pub(in crate::runtime_work::handler) async fn billing_snapshot(
) -> Result<serde_json::Value, AppIpcError> {
    let (generation, enabled, _) = tokio::task::spawn_blocking(current_versions)
        .await
        .map_err(store_error)??;
    Ok(serde_json::json!({"models": [], "antigravity_app_key": generation.is_some() && enabled}))
}

fn has_models(db: &Connection) -> Result<bool, AppIpcError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM provider_models WHERE provider_id=?1)",
        [ID],
        |r| r.get(0),
    )
    .map_err(store_error)
}

fn write_billing(
    tx: &rusqlite::Transaction<'_>,
    enabled: bool,
    expected: Option<i64>,
) -> Result<(), AppIpcError> {
    let (preference, changed) = next_preference(tx, enabled, expected)?;
    if !changed {
        return Ok(());
    }
    // The existing AFTER UPDATE trigger invalidates every catalog cursor. This
    // transaction only changes billing, so retain its original model revision.
    let revision = super::inventory::revision(tx)?;
    let json = serde_json::to_string(&preference).map_err(store_error)?;
    let info = super::inventory::lookup(tx, ID)?
        .ok_or_else(|| super::invalid_provider("Missing App Key provider"))?;
    // A preview row can still contain the full model list. Reuse the committed
    // index on the first actual edit. Leave invalid snapshots and fences intact.
    let updated = if info.status.error.is_none() && info.status.indexed_models && has_models(tx)? {
        let snapshot = serde_json::to_string(&info.status).map_err(store_error)?;
        tx.execute("UPDATE providers SET config=json_set(config, '$.billing', json(?2)), snapshot=?3 WHERE id=?1",
            rusqlite::params![ID, json, snapshot])
    } else {
        tx.execute("UPDATE providers SET config=json_set(config, '$.billing', json(?2)) WHERE id=?1",
            rusqlite::params![ID, json])
    }.map_err(store_error)?;
    if updated != 1
        || tx
            .execute(
                "UPDATE provider_model_revision SET revision=?1 WHERE id=1",
                [revision],
            )
            .map_err(store_error)?
            != 1
    {
        return Err(super::invalid_provider(
            "Missing Antigravity billing configuration",
        ));
    }
    Ok(())
}

// A connected account only needs a fresh Keychain check. Do not launch agy
// or replace the model index when changing billing.
pub(super) async fn select_billing(
    input: super::SaveProvider,
    enabled: bool,
) -> Result<serde_json::Value, AppIpcError> {
    if !cfg!(target_os = "macos") || input.id.as_deref() != Some(ID) || input.kind != ID {
        return Err(super::invalid_provider("Invalid App Key provider identity"));
    }
    let verified = if enabled {
        let (generation, _, billing_version) = tokio::task::spawn_blocking(current_versions)
            .await
            .map_err(store_error)??;
        let generation =
            generation.ok_or_else(|| super::invalid_provider("App Key is not configured"))?;
        match read_current_key(Some(&generation)).await {
            Ok((_, version)) => Some((generation, billing_version, version)),
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "app_key_unavailable" | "app_key_pending"
                ) =>
            {
                return Ok(serde_json::json!({"error":error.code}))
            }
            Err(error) => return Err(error),
        }
    } else {
        None
    };
    tokio::task::spawn_blocking(move || persist_billing(verified))
        .await
        .map_err(store_error)??;
    Ok(serde_json::json!({"use_for_new_chats":enabled}))
}

fn persist_billing(verified: Option<(String, i64, ReadVersion)>) -> Result<(), AppIpcError> {
    let mut db = provider_db()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    stored_provider(&tx, ID)?
        .filter(|p| p.id == ID && p.kind == ID)
        .ok_or_else(|| super::invalid_provider("Invalid App Key provider identity"))?;
    if let Some((generation, _, _)) = &verified {
        if super::generation_in(&tx, ID)?.as_ref() != Some(generation)
            || super::inventory::unavailable(&tx, ID)?
            || !has_models(&tx)?
        {
            return Err(AppIpcError::new(
                "acp_provider_update_conflict",
                "Refresh App Key before switching",
            ));
        }
    }
    match verified {
        Some((_, expected, version)) => {
            write_billing(&tx, true, Some(expected))?;
            version.commit(tx)
        }
        None => {
            write_billing(&tx, false, None)?;
            tx.commit().map_err(store_error)
        }
    }
}

pub(super) async fn discover_models(
    launch: &mut Launch,
    generation: Option<&str>,
) -> Result<Discovery, AppIpcError> {
    let binding = match bind(launch, generation).await {
        Ok(binding) => binding,
        Err(error)
            if matches!(
                error.code.as_str(),
                "app_key_unavailable" | "app_key_pending"
            ) =>
        {
            return Ok(Discovery {
                error: Some(error.code),
                ..Discovery::default()
            })
        }
        Err(error) => return Err(error),
    };
    let mut discovery = super::discover(launch).await;
    discovery.app_key_read = Some(binding.version);
    Ok(discovery)
}

fn pending() -> AppIpcError {
    AppIpcError::new(
        "app_key_pending",
        "Check the pending macOS Keychain access prompt and try again.",
    )
}

// A first setup has no database generation yet. An already disconnected row
// also does not change on repeated failures. In both cases invalidate any
// outstanding probes when a later Keychain read fails.
static FAILED_READS: Mutex<u64> = Mutex::new(0);

// The App IPC deadline is 75s. Reserve 20s for discovery and 10s for
// queuing, opening the catalog and committing the model index.
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(45);

pub(in crate::runtime_work::handler) struct Binding {
    _route: HarnessTurnRoute,
    pub(super) version: ReadVersion,
}

#[derive(Clone, Copy)]
pub(super) struct ReadVersion(u64);

impl ReadVersion {
    fn observe(failed: bool) -> Result<Self, AppIpcError> {
        let mut version = FAILED_READS.lock().map_err(store_error)?;
        if failed {
            *version += 1;
        }
        Ok(Self(*version))
    }

    // Serialize only the final commit against failure observations. Never
    // hold this lock during a Keychain prompt, discovery or index update.
    pub(super) fn commit(self, tx: rusqlite::Transaction<'_>) -> Result<(), AppIpcError> {
        let version = FAILED_READS.lock().map_err(store_error)?;
        if self.0 != *version {
            return Err(AppIpcError::new("app_key_unavailable", UNAVAILABLE));
        }
        tx.commit().map_err(store_error)
    }
}

pub(in crate::runtime_work::handler) async fn bind(
    launch: &mut Launch,
    generation: Option<&str>,
) -> Result<Binding, AppIpcError> {
    if !launch.is_antigravity() {
        return Err(super::invalid_provider("Expected an Antigravity launcher"));
    }
    let (key, version) = read_current_key(generation).await?;
    let route = gemini_route(&key)?;
    launch.use_gemini_proxy(route.base_url());
    Ok(Binding {
        _route: route,
        version,
    })
}

/// Bind App Key for a background reply prediction without ever starving foreground turns.
/// Yields (`Ok(None)`) immediately if a Keychain read is already in flight or unavailable,
/// and shares its in-flight read with any foreground turn that arrives concurrently.
pub(in crate::runtime_work::handler) async fn bind_for_prediction(
    launch: &mut Launch,
) -> Result<Option<Binding>, AppIpcError> {
    if !launch.is_antigravity() {
        return Err(super::invalid_provider("Expected an Antigravity launcher"));
    }
    let Some((key, version)) = read_key_for_prediction().await? else {
        return Ok(None);
    };
    let route = gemini_route(&key)?;
    launch.use_gemini_proxy(route.base_url());
    Ok(Some(Binding {
        _route: route,
        version,
    }))
}

type SharedKeyOutcome = Result<(Result<Vec<u8>, &'static str>, ReadVersion), String>;
type InFlightKeyReceiver = tokio::sync::watch::Receiver<Option<SharedKeyOutcome>>;
static IN_FLIGHT_KEY_READ: Mutex<Option<InFlightKeyReceiver>> = Mutex::new(None);

struct InFlightKeySlotGuard;

impl Drop for InFlightKeySlotGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = IN_FLIGHT_KEY_READ.lock() {
            *slot = None;
        }
    }
}

fn acquire_or_start_key_read(
    yield_if_busy: bool,
    reader: impl FnOnce() -> Result<Vec<u8>, &'static str> + Send + 'static,
) -> Result<Option<InFlightKeyReceiver>, AppIpcError> {
    let mut slot = IN_FLIGHT_KEY_READ.lock().map_err(store_error)?;
    if let Some(existing) = slot.as_ref() {
        if yield_if_busy {
            return Ok(None);
        }
        return Ok(Some(existing.clone()));
    }
    let (tx, rx) = tokio::sync::watch::channel(None);
    *slot = Some(rx.clone());
    drop(slot);
    tokio::task::spawn_blocking(move || {
        // Clear the slot before broadcasting so subsequent turns always read fresh Keychain state.
        let outcome = {
            let _clear = InFlightKeySlotGuard;
            let key = reader();
            match ReadVersion::observe(key.is_err()) {
                Ok(version) => Ok((key, version)),
                Err(error) => Err(error.message),
            }
        };
        let _ = tx.send(Some(outcome));
    });
    Ok(Some(rx))
}

async fn await_shared_key_read(
    mut rx: InFlightKeyReceiver,
    timeout: Duration,
) -> Result<(Result<Vec<u8>, &'static str>, ReadVersion), AppIpcError> {
    let outcome = tokio::time::timeout(timeout, rx.wait_for(Option::is_some))
        .await
        .map_err(|_| pending())?
        .map_err(|_| pending())?
        .clone()
        .ok_or_else(pending)?;
    outcome.map_err(|message| AppIpcError::new("internal_error", message))
}

async fn read_key_for_prediction() -> Result<Option<(Vec<u8>, ReadVersion)>, AppIpcError> {
    let Some(rx) = acquire_or_start_key_read(true, read_key)? else {
        return Ok(None);
    };
    let (result, version) = match await_shared_key_read(rx, Duration::from_secs(5)).await {
        Ok(outcome) => outcome,
        Err(error) if error.code == "app_key_pending" => return Ok(None),
        Err(error) => return Err(error),
    };
    match result {
        Ok(key) => Ok(Some((key, version))),
        Err(_) => Ok(None),
    }
}

async fn read_current_key(generation: Option<&str>) -> Result<(Vec<u8>, ReadVersion), AppIpcError> {
    let rx = acquire_or_start_key_read(false, read_key)?.ok_or_else(pending)?;
    let (result, version) = await_shared_key_read(rx, KEYCHAIN_TIMEOUT).await?;
    let key = match result {
        Ok(value) => value,
        Err(message) => {
            if let Some(generation) = generation.map(str::to_owned) {
                tokio::task::spawn_blocking(move || {
                    if let Some((db, fence)) = mark_unavailable(&generation)? {
                        schedule_cleanup(db, fence)?;
                    }
                    Ok::<_, AppIpcError>(())
                })
                .await
                .map_err(store_error)??;
            }
            return Err(AppIpcError::new("app_key_unavailable", message));
        }
    };
    Ok((key, version))
}

// Advance the discovery generation, keeping the executable revision intact.
// Both a stale probe and a late failure must lose to a newer connection.
fn mark_unavailable(generation: &str) -> Result<Option<(Connection, String)>, AppIpcError> {
    let mut db = provider_db()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(store_error)?;
    if super::generation_in(&tx, ID)?.as_deref() != Some(generation)
        || super::inventory::unavailable(&tx, ID)?
    {
        return Ok(None);
    }
    stored_provider(&tx, ID)?
        .filter(|p| p.id == ID && p.kind == ID)
        .ok_or_else(|| super::invalid_provider("Invalid App Key provider identity"))?;
    let status = Discovery {
        error: Some("app_key_unavailable".into()),
        ..Discovery::default()
    };
    let before = super::inventory::revision(&tx)?;
    let fence = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "UPDATE providers SET snapshot=?2, generation=?3 WHERE id=?1",
        rusqlite::params![
            ID,
            serde_json::to_string(&status).map_err(store_error)?,
            fence
        ],
    )
    .map_err(store_error)?;
    super::inventory::commit_change(tx, before, ID, None, None)?;
    Ok(Some((db, fence)))
}

// Reuse the exact database connection. A cancelled sender or a previous
// process may have committed the fence without finishing the cleanup.
pub(super) fn resume_cleanup(db: Connection) -> Result<(), AppIpcError> {
    let fence = {
        let tx = db.unchecked_transaction().map_err(store_error)?;
        let Some(fence) = super::inventory::cleanup_generation(&tx)? else {
            return Ok(());
        };
        let pending = has_models(&tx)?;
        pending.then_some(fence)
    };
    if let Some(fence) = fence {
        schedule_cleanup(db, fence)?;
    }
    Ok(())
}

fn schedule_cleanup(mut db: Connection, fence: String) -> Result<(), AppIpcError> {
    use std::collections::BTreeSet;
    static RUNNING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        // Synchronous callers leave the durable marker for the next runtime read.
        return Ok(());
    };
    if !RUNNING.lock().map_err(store_error)?.insert(fence.clone()) {
        return Ok(());
    }
    runtime.spawn_blocking(move || {
        let result = clean_invalidated_models(&mut db, &fence);
        match RUNNING.lock() {
            Ok(mut jobs) => {
                jobs.remove(&fence);
            }
            Err(_) => {
                crate::logging::log_executor_event("App Key cleanup registry unavailable", &[])
            }
        }
        if let Err(error) = result {
            crate::logging::log_executor_event(
                "App Key model cleanup deferred",
                &[("code", error.code)],
            );
        }
    });
    Ok(())
}

// The fence hides the entire old index before cleanup starts. Reconnection
// replaces the provider snapshot atomically, stopping even a partially completed job.
fn clean_invalidated_models(db: &mut Connection, fence: &str) -> Result<(), AppIpcError> {
    const BATCH: usize = 32;
    loop {
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(store_error)?;
        if super::inventory::cleanup_generation(&tx)?.as_deref() != Some(fence) {
            return Ok(());
        }
        let count = tx
            .execute(
                "DELETE FROM provider_models WHERE provider_id=?1 AND ordinal IN
             (SELECT ordinal FROM provider_models WHERE provider_id=?1 ORDER BY ordinal LIMIT ?2)",
                rusqlite::params![ID, BATCH],
            )
            .map_err(store_error)?;
        tx.commit().map_err(store_error)?;
        if count < BATCH {
            return Ok(());
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn read_key() -> Result<Vec<u8>, &'static str> {
    Err(UNAVAILABLE)
}

fn gemini_route(key: &[u8]) -> Result<HarnessTurnRoute, AppIpcError> {
    #[cfg(all(target_os = "macos", any(test, feature = "antigravity-desktop-e2e")))]
    if isolated_billing() {
        return HarnessTurnRoute::gemini_for_test(key, fixture::model_port().map_err(store_error)?)
            .map_err(store_error);
    }
    HarnessTurnRoute::gemini(key).map_err(store_error)
}

#[cfg(target_os = "macos")]
fn read_key() -> Result<Vec<u8>, &'static str> {
    use security_framework::os::macos::keychain::SecKeychain;
    if !isolated_billing() {
        return read_from(&SecKeychain::default().map_err(|_| UNAVAILABLE)?);
    }
    // A stock binary launched by the desktop runner must not read the login Keychain.
    #[cfg(not(any(test, feature = "antigravity-desktop-e2e")))]
    return Err(UNAVAILABLE);
    #[cfg(any(test, feature = "antigravity-desktop-e2e"))]
    {
        let chain = SecKeychain::open(fixture::keychain_path()?).map_err(|_| UNAVAILABLE)?;
        let key = read_from(&chain)?;
        #[cfg(not(test))]
        if key != b"desktop-fixture" {
            return Err(UNAVAILABLE);
        }
        Ok(key)
    }
}

#[cfg(target_os = "macos")]
fn read_from(
    keychain: &security_framework::os::macos::keychain::SecKeychain,
) -> Result<Vec<u8>, &'static str> {
    use security_framework::item::{ItemClass, ItemSearchOptions, SearchResult};
    // Ask Keychain as this process so macOS enforces the item's access policy.
    let items = ItemSearchOptions::new()
        .keychains(std::slice::from_ref(keychain))
        .class(ItemClass::generic_password())
        .service("antigravity.byok")
        .limit(2)
        .load_data(true)
        .search()
        .map_err(|_| UNAVAILABLE)?;
    let [SearchResult::Data(data)] = items.as_slice() else {
        return Err(UNAVAILABLE);
    };
    decode_key(data)
}

#[cfg(any(target_os = "macos", test))]
fn decode_key(data: &[u8]) -> Result<Vec<u8>, &'static str> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let encoded = data
        .strip_prefix(b"go-keyring-base64:")
        .ok_or(UNAVAILABLE)?;
    if encoded.len() > 4096 {
        return Err(UNAVAILABLE);
    }
    let key = STANDARD.decode(encoded).map_err(|_| UNAVAILABLE)?;
    if key.is_empty() || !key.iter().all(u8::is_ascii_graphic) {
        return Err(UNAVAILABLE);
    }
    Ok(key)
}

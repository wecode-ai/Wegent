// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::Duration,
};

use tokio::sync::oneshot;

use super::{
    codex_rpc_timeout_seconds, log_executor_event, restart_state_if_idle,
    shared_codex_app_server_states,
    state_registry::{SharedCodexState, SharedState},
    stop_codex_app_server_process_with_timeout, CodexAppServerClient,
    CODEX_APP_SERVER_EXECUTOR_SHUTDOWN, CODEX_APP_SERVER_TURN_CANCELLED,
};

const PRUNE_GATE_REGISTRY_WATERMARK: usize = 64;
const CODEX_CONFIG_GATE_STALLED_WRITE_GRACE: Duration = Duration::from_secs(5);
pub(super) const CODEX_CONFIG_GATE_RECOVERY_BUDGET: Duration = Duration::from_secs(5);
const CODEX_CONFIG_GATE_SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(100);

pub(crate) struct CodexConfigFileReadGuard {
    // Release the inner RwLock read guard before dropping the outer gate Arc.
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
    _gate: Arc<CodexConfigFileGate>,
}

struct ConfigGatePreparingWaiter<'a> {
    state: &'a SharedCodexState,
}

impl<'a> ConfigGatePreparingWaiter<'a> {
    fn new(state: &'a SharedCodexState) -> Self {
        state.begin_config_gate_preparing_wait();
        Self { state }
    }
}

impl Drop for ConfigGatePreparingWaiter<'_> {
    fn drop(&mut self) {
        self.state.end_config_gate_preparing_wait();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PreWriteConfigSnapshot {
    NoFile,
    Present(Vec<u8>),
    Absent,
    CaptureFailed(String),
}

fn sync_parent_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        let parent = path.parent().ok_or_else(|| {
            format!(
                "Codex config path {} has no parent directory",
                path.display()
            )
        })?;
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| {
                format!(
                    "failed to sync parent directory {} for {}: {error}",
                    parent.display(),
                    path.display()
                )
            })?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(super) struct CodexConfigFileGate {
    registry_key: Option<PathBuf>,
    config_path: Option<PathBuf>,
    lock: Arc<tokio::sync::RwLock<()>>,
    owners: Mutex<Vec<Weak<SharedCodexState>>>,
    recovery_lock: tokio::sync::Mutex<()>,
    stalled_config_writes: AtomicUsize,
    stalled_write_notified: Arc<tokio::sync::Notify>,
    has_pending_recovery: AtomicBool,
    pending_recovery: Mutex<Option<PreWriteConfigSnapshot>>,
}

impl CodexConfigFileGate {
    pub(super) fn new() -> Arc<Self> {
        Self::new_with_config_path(None, None, None)
    }

    fn new_for_home(
        codex_home: &Path,
        pending_recovery: Option<PreWriteConfigSnapshot>,
    ) -> Arc<Self> {
        Self::new_with_config_path(
            Some(codex_home.to_path_buf()),
            Some(codex_home.join("config.toml")),
            pending_recovery,
        )
    }

    fn new_with_config_path(
        registry_key: Option<PathBuf>,
        config_path: Option<PathBuf>,
        pending_recovery: Option<PreWriteConfigSnapshot>,
    ) -> Arc<Self> {
        Arc::new(Self {
            registry_key,
            config_path,
            lock: Arc::new(tokio::sync::RwLock::new(())),
            owners: Mutex::new(Vec::new()),
            recovery_lock: tokio::sync::Mutex::new(()),
            stalled_config_writes: AtomicUsize::new(0),
            stalled_write_notified: Arc::new(tokio::sync::Notify::new()),
            has_pending_recovery: AtomicBool::new(pending_recovery.is_some()),
            pending_recovery: Mutex::new(pending_recovery),
        })
    }

    pub(super) fn capture_config_snapshot(&self) -> PreWriteConfigSnapshot {
        let Some(path) = self.config_path.as_deref() else {
            return PreWriteConfigSnapshot::NoFile;
        };
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return PreWriteConfigSnapshot::Absent;
            }
            Err(error) => {
                return PreWriteConfigSnapshot::CaptureFailed(format!(
                    "failed to inspect Codex config.toml at {} before write: {error}",
                    path.display()
                ));
            }
        };
        let read_path = if metadata.file_type().is_file() {
            path.to_path_buf()
        } else if metadata.file_type().is_symlink() {
            let Some(home_root) = self.registry_key.as_deref() else {
                return PreWriteConfigSnapshot::CaptureFailed(format!(
                    "refusing to snapshot symlinked Codex config.toml at {} without home boundary",
                    path.display()
                ));
            };
            let resolved = match fs::canonicalize(path) {
                Ok(resolved) => resolved,
                Err(error) => {
                    return PreWriteConfigSnapshot::CaptureFailed(format!(
                        "failed to resolve symlinked Codex config.toml at {}: {error}",
                        path.display()
                    ));
                }
            };
            if !resolved.starts_with(home_root)
                || !fs::metadata(&resolved).is_ok_and(|meta| meta.file_type().is_file())
            {
                return PreWriteConfigSnapshot::CaptureFailed(format!(
                    "refusing to snapshot Codex config.toml symlink outside home directory: {}",
                    path.display()
                ));
            }
            resolved
        } else {
            return PreWriteConfigSnapshot::CaptureFailed(format!(
                "Codex config.toml at {} is not a regular file",
                path.display()
            ));
        };
        match fs::read(&read_path) {
            Ok(bytes) => PreWriteConfigSnapshot::Present(bytes),
            Err(error) => PreWriteConfigSnapshot::CaptureFailed(format!(
                "failed to read Codex config.toml at {} before write: {error}",
                read_path.display()
            )),
        }
    }

    pub(super) fn has_pending_recovery(&self) -> bool {
        self.has_pending_recovery.load(Ordering::Acquire)
    }

    fn apply_snapshot(path: &Path, snapshot: &PreWriteConfigSnapshot) -> Result<(), String> {
        match snapshot {
            PreWriteConfigSnapshot::NoFile => Ok(()),
            PreWriteConfigSnapshot::Present(bytes) => {
                wegent_filesystem::atomic_file::write_atomic_file(path, bytes).map_err(
                    |error| {
                        format!(
                            "atomic write failed for Codex config.toml at {}: {error}",
                            path.display()
                        )
                    },
                )?;
                sync_parent_directory(path)
            }
            PreWriteConfigSnapshot::Absent => match fs::remove_file(path) {
                Ok(()) => sync_parent_directory(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(format!(
                    "failed to remove partial Codex config.toml at {}: {error}",
                    path.display()
                )),
            },
            PreWriteConfigSnapshot::CaptureFailed(reason) => Err(reason.clone()),
        }
    }

    fn persist_pending_recovery(&self, recovery: Option<PreWriteConfigSnapshot>) {
        let is_pending = recovery.is_some();
        *self
            .pending_recovery
            .lock()
            .expect("Codex config pending recovery lock should not be poisoned") = recovery.clone();
        if let Some(key) = self.registry_key.as_ref() {
            let mut registry = gate_registry()
                .lock()
                .expect("Codex config file gate registry should not be poisoned");
            if is_pending {
                let entry = registry
                    .entry(key.clone())
                    .or_insert_with(|| GateRegistryEntry {
                        gate: Weak::new(),
                        pending_recovery: None,
                    });
                entry.pending_recovery = recovery;
            } else if let Some(entry) = registry.get_mut(key) {
                entry.pending_recovery = None;
            }
        }
        self.has_pending_recovery
            .store(is_pending, Ordering::Release);
    }

    /// Atomically restores `config.toml` to the complete pre-write snapshot once the
    /// interrupted `codex app-server` child is confirmed exited and while the exclusive
    /// config write lock is still held.
    pub(super) fn restore_interrupted_write(&self, snapshot: PreWriteConfigSnapshot) {
        if matches!(snapshot, PreWriteConfigSnapshot::NoFile) {
            return;
        }
        let Some(path) = self.config_path.as_deref() else {
            return;
        };
        match Self::apply_snapshot(path, &snapshot) {
            Ok(()) => {
                log_executor_event(
                    "codex config.toml restored after interrupted write",
                    &[("path", path.display().to_string())],
                );
            }
            Err(error) => {
                log_executor_event(
                    "codex config.toml restore failed after interrupted write",
                    &[("path", path.display().to_string()), ("error", error)],
                );
                self.persist_pending_recovery(Some(snapshot));
            }
        }
    }

    /// Retries pending atomic restoration while holding the exclusive write lock.
    pub(super) fn recover_pending_snapshot_with_write_guard(&self) -> Result<(), String> {
        if !self.has_pending_recovery() {
            return Ok(());
        }
        let pending = self
            .pending_recovery
            .lock()
            .expect("Codex config pending recovery lock should not be poisoned")
            .clone();
        let Some(snapshot) = pending else {
            self.persist_pending_recovery(None);
            return Ok(());
        };
        let Some(path) = self.config_path.as_deref() else {
            self.persist_pending_recovery(None);
            return Ok(());
        };
        match Self::apply_snapshot(path, &snapshot) {
            Ok(()) => {
                self.persist_pending_recovery(None);
                log_executor_event(
                    "codex config.toml recovered from pending snapshot",
                    &[("path", path.display().to_string())],
                );
                Ok(())
            }
            Err(error) => Err(format!(
                "Failed to restore Codex config.toml at {} after an interrupted config write: {error}",
                path.display()
            )),
        }
    }

    pub(super) fn lock(&self) -> Arc<tokio::sync::RwLock<()>> {
        Arc::clone(&self.lock)
    }

    pub(super) fn register_owner(&self, state: &SharedState) {
        let mut owners = self
            .owners
            .lock()
            .expect("Codex config file gate owners should not be poisoned");
        owners.retain(|weak| weak.strong_count() > 0);
        if !owners
            .iter()
            .any(|weak| Weak::ptr_eq(weak, &Arc::downgrade(state)))
        {
            owners.push(Arc::downgrade(state));
        }
    }

    pub(super) fn increment_stalled_writes(&self) {
        self.stalled_config_writes.fetch_add(1, Ordering::AcqRel);
    }

    pub(super) fn notify_stalled_writes(&self) {
        self.stalled_write_notified.notify_waiters();
    }

    pub(super) fn unmark_stalled_write(&self) {
        let previous = self.stalled_config_writes.fetch_sub(1, Ordering::AcqRel);
        debug_assert!(previous > 0, "stalled config write counter underflowed");
    }

    pub(super) fn has_stalled_writes(&self) -> bool {
        self.stalled_config_writes.load(Ordering::Acquire) > 0
    }

    async fn recover_processes(&self, budget: Duration, closed_only: bool) -> bool {
        let deadline = tokio::time::Instant::now() + budget;
        let Ok(_recovery_guard) = tokio::time::timeout(budget, self.recovery_lock.lock()).await
        else {
            return false;
        };
        if !self.has_stalled_writes() {
            return false;
        }
        let owners = {
            let mut owners = self
                .owners
                .lock()
                .expect("Codex config file gate owners should not be poisoned");
            owners.retain(|weak| weak.strong_count() > 0);
            owners
                .iter()
                .filter_map(Weak::upgrade)
                .collect::<Vec<SharedState>>()
        };
        let mut recovered = false;
        for state_handle in owners {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let Ok(mut state) = tokio::time::timeout(remaining, state_handle.lock()).await else {
                continue;
            };
            let (is_closed, timed_out_ids) = match state.process.as_ref() {
                Some(process) if process.notifications.has_timed_out_config_writes() => (
                    process.notifications.is_closed(),
                    process.notifications.timed_out_config_write_ids(),
                ),
                _ => continue,
            };
            if closed_only && !is_closed {
                continue;
            }
            let remaining_stop = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining_stop.is_zero() {
                break;
            }
            if is_closed {
                // Transport is already closed/errored; terminate the child and wait for OS
                // exit confirmation before restoring `config.toml` and releasing the write lock.
                if Box::pin(stop_codex_app_server_process_with_timeout(
                    &mut state,
                    Some("codex app-server disconnected during config.toml write"),
                    Some(remaining_stop),
                ))
                .await
                {
                    log_executor_event(
                        "codex app-server stopped after disconnect during config write",
                        &[],
                    );
                    recovered = true;
                }
                continue;
            }
            let ignored_preparing_turns = state_handle.config_gate_preparing_waiters();
            if let Ok(true) = restart_state_if_idle(
                &mut state,
                Some(&timed_out_ids),
                ignored_preparing_turns,
                Some("codex app-server stopped after stalled config.toml write"),
                Some(remaining_stop),
            )
            .await
            {
                log_executor_event("codex app-server stopped after stalled config write", &[]);
                recovered = true;
            }
        }
        recovered
    }

    pub(super) async fn recover_closed_processes(&self, budget: Duration) -> bool {
        self.recover_processes(budget, true).await
    }

    async fn recover_stalled_processes(&self, budget: Duration) -> bool {
        self.recover_processes(budget, false).await
    }
}

struct GateRegistryEntry {
    gate: Weak<CodexConfigFileGate>,
    pending_recovery: Option<PreWriteConfigSnapshot>,
}

fn gate_registry() -> &'static Mutex<HashMap<PathBuf, GateRegistryEntry>> {
    static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, GateRegistryEntry>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalized_codex_home_key(codex_home: &Path) -> PathBuf {
    fs::canonicalize(codex_home).unwrap_or_else(|_| codex_home.to_path_buf())
}

/// Coordinates host-side `config.toml` reads with `codex app-server` RPCs that
/// rewrite `CODEX_HOME/config.toml` in place using non-atomic truncation.
pub(super) fn codex_config_file_gate(codex_home: &Path) -> Arc<CodexConfigFileGate> {
    let key = normalized_codex_home_key(codex_home);
    let mut registry = gate_registry()
        .lock()
        .expect("Codex config file gate registry should not be poisoned");
    if let Some(existing) = registry.get(&key).and_then(|entry| entry.gate.upgrade()) {
        return existing;
    }
    let pending_recovery = registry
        .get(&key)
        .and_then(|entry| entry.pending_recovery.clone());
    if registry.len() >= PRUNE_GATE_REGISTRY_WATERMARK {
        registry.retain(|entry_key, entry| {
            entry.gate.strong_count() > 0
                || (entry.pending_recovery.is_some() && entry_key.exists())
        });
    }
    let gate = CodexConfigFileGate::new_for_home(&key, pending_recovery.clone());
    registry.insert(
        key,
        GateRegistryEntry {
            gate: Arc::downgrade(&gate),
            pending_recovery,
        },
    );
    gate
}

enum ReadGateWaitOutcome {
    Acquired(tokio::sync::OwnedRwLockReadGuard<()>),
    TimedOut,
    Cancelled,
    Shutdown,
}

async fn await_read_gate(
    gate: &CodexConfigFileGate,
    overall_deadline: tokio::time::Instant,
    stalled_grace: Option<Duration>,
    shutdown_requested: &AtomicBool,
    mut cancellation: Option<&mut oneshot::Receiver<()>>,
) -> ReadGateWaitOutcome {
    if let Ok(guard) = gate.lock().try_read_owned() {
        return ReadGateWaitOutcome::Acquired(guard);
    }
    let read_fut = gate.lock().read_owned();
    tokio::pin!(read_fut);
    let mut stalled_deadline = stalled_grace.and_then(|grace| {
        gate.has_stalled_writes()
            .then(|| overall_deadline.min(tokio::time::Instant::now() + grace))
    });
    loop {
        if shutdown_requested.load(Ordering::Acquire) {
            return ReadGateWaitOutcome::Shutdown;
        }
        let active_deadline = stalled_deadline.unwrap_or(overall_deadline);
        let now = tokio::time::Instant::now();
        if now >= active_deadline {
            return ReadGateWaitOutcome::TimedOut;
        }
        let poll_deadline = active_deadline.min(now + CODEX_CONFIG_GATE_SHUTDOWN_POLL_INTERVAL);
        let watch_stalled = stalled_grace.is_some() && stalled_deadline.is_none();
        let stalled_notified = gate.stalled_write_notified.notified();
        tokio::pin!(stalled_notified);
        if watch_stalled {
            stalled_notified.as_mut().enable();
            if gate.has_stalled_writes() {
                stalled_deadline = stalled_grace
                    .map(|grace| overall_deadline.min(tokio::time::Instant::now() + grace));
                continue;
            }
        }
        let cancel_fut = async {
            match cancellation.as_deref_mut() {
                Some(rx) => {
                    let _ = rx.await;
                }
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            _ = cancel_fut => return ReadGateWaitOutcome::Cancelled,
            guard = &mut read_fut => return ReadGateWaitOutcome::Acquired(guard),
            _ = stalled_notified, if watch_stalled => {
                if gate.has_stalled_writes() {
                    stalled_deadline = stalled_grace
                        .map(|grace| overall_deadline.min(tokio::time::Instant::now() + grace));
                }
            }
            _ = tokio::time::sleep_until(poll_deadline) => {}
        }
    }
}

enum RecoveryWaitOutcome {
    Completed,
    TimedOut,
    Cancelled,
    Shutdown,
}

async fn await_recovery_until_deadline(
    gate: &Arc<CodexConfigFileGate>,
    overall_deadline: tokio::time::Instant,
    shutdown_requested: &AtomicBool,
    mut cancellation: Option<&mut oneshot::Receiver<()>>,
) -> RecoveryWaitOutcome {
    let remaining = overall_deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        return RecoveryWaitOutcome::TimedOut;
    }
    let recovery_budget = remaining.min(CODEX_CONFIG_GATE_RECOVERY_BUDGET);
    let recovery_gate = Arc::clone(gate);
    let mut recovery_task = tokio::spawn(async move {
        recovery_gate
            .recover_stalled_processes(recovery_budget)
            .await
    });
    loop {
        if shutdown_requested.load(Ordering::Acquire) {
            return RecoveryWaitOutcome::Shutdown;
        }
        let now = tokio::time::Instant::now();
        if now >= overall_deadline {
            return RecoveryWaitOutcome::TimedOut;
        }
        let poll_deadline = overall_deadline.min(now + CODEX_CONFIG_GATE_SHUTDOWN_POLL_INTERVAL);
        let cancel_fut = async {
            match cancellation.as_deref_mut() {
                Some(rx) => {
                    let _ = rx.await;
                }
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            _ = cancel_fut => return RecoveryWaitOutcome::Cancelled,
            _result = &mut recovery_task => {
                return RecoveryWaitOutcome::Completed;
            }
            _ = tokio::time::sleep_until(poll_deadline) => {}
        }
    }
}

enum WriteGateWaitOutcome {
    Acquired(tokio::sync::OwnedRwLockWriteGuard<()>),
    TimedOut,
    Cancelled,
    Shutdown,
}

async fn await_write_gate(
    gate: &CodexConfigFileGate,
    overall_deadline: tokio::time::Instant,
    stalled_grace: Option<Duration>,
    shutdown_requested: &AtomicBool,
    mut cancellation: Option<&mut oneshot::Receiver<()>>,
) -> WriteGateWaitOutcome {
    if let Ok(guard) = gate.lock().try_write_owned() {
        return WriteGateWaitOutcome::Acquired(guard);
    }
    let write_fut = gate.lock().write_owned();
    tokio::pin!(write_fut);
    let mut stalled_deadline = stalled_grace.and_then(|grace| {
        gate.has_stalled_writes()
            .then(|| overall_deadline.min(tokio::time::Instant::now() + grace))
    });
    loop {
        if shutdown_requested.load(Ordering::Acquire) {
            return WriteGateWaitOutcome::Shutdown;
        }
        let active_deadline = stalled_deadline.unwrap_or(overall_deadline);
        let now = tokio::time::Instant::now();
        if now >= active_deadline {
            return WriteGateWaitOutcome::TimedOut;
        }
        let poll_deadline = active_deadline.min(now + CODEX_CONFIG_GATE_SHUTDOWN_POLL_INTERVAL);
        let watch_stalled = stalled_grace.is_some() && stalled_deadline.is_none();
        let stalled_notified = gate.stalled_write_notified.notified();
        tokio::pin!(stalled_notified);
        if watch_stalled {
            stalled_notified.as_mut().enable();
            if gate.has_stalled_writes() {
                stalled_deadline = stalled_grace
                    .map(|grace| overall_deadline.min(tokio::time::Instant::now() + grace));
                continue;
            }
        }
        let cancel_fut = async {
            match cancellation.as_deref_mut() {
                Some(rx) => {
                    let _ = rx.await;
                }
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            biased;
            _ = cancel_fut => return WriteGateWaitOutcome::Cancelled,
            guard = &mut write_fut => return WriteGateWaitOutcome::Acquired(guard),
            _ = stalled_notified, if watch_stalled => {
                if gate.has_stalled_writes() {
                    stalled_deadline = stalled_grace
                        .map(|grace| overall_deadline.min(tokio::time::Instant::now() + grace));
                }
            }
            _ = tokio::time::sleep_until(poll_deadline) => {}
        }
    }
}

async fn read_codex_config_file_gate_with_deadline(
    codex_home: &Path,
    overall_deadline: tokio::time::Instant,
    timeout_label: Duration,
    stalled_grace: Duration,
    shutdown_requested: &AtomicBool,
    caller_preparing_state: Option<&SharedState>,
    mut cancellation: Option<&mut oneshot::Receiver<()>>,
) -> Result<CodexConfigFileReadGuard, String> {
    if cancellation
        .as_deref_mut()
        .is_some_and(|rx| rx.try_recv().is_ok())
    {
        return Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned());
    }
    if shutdown_requested.load(Ordering::Acquire) {
        return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned());
    }
    let gate = codex_config_file_gate(codex_home);
    if !gate.has_pending_recovery() {
        if let Ok(guard) = gate.lock().try_read_owned() {
            if !gate.has_pending_recovery() {
                return Ok(CodexConfigFileReadGuard {
                    _guard: guard,
                    _gate: gate,
                });
            }
        }
    }
    // Box the contended wait/recovery state machine so hot callers like `drive_codex_turn`
    // keep a small future frame on debug stacks while paying zero allocation on the fast path.
    Box::pin(read_codex_config_file_gate_contended(
        gate,
        overall_deadline,
        timeout_label,
        stalled_grace,
        shutdown_requested,
        caller_preparing_state,
        cancellation,
    ))
    .await
}

#[cfg(test)]
async fn read_codex_config_file_gate_with_options(
    codex_home: &Path,
    timeout: Duration,
    stalled_grace: Duration,
    shutdown_requested: &AtomicBool,
    caller_preparing_state: Option<&SharedState>,
    cancellation: Option<&mut oneshot::Receiver<()>>,
) -> Result<CodexConfigFileReadGuard, String> {
    let overall_deadline = tokio::time::Instant::now() + timeout;
    read_codex_config_file_gate_with_deadline(
        codex_home,
        overall_deadline,
        timeout,
        stalled_grace,
        shutdown_requested,
        caller_preparing_state,
        cancellation,
    )
    .await
}

async fn read_codex_config_file_gate_contended(
    gate: Arc<CodexConfigFileGate>,
    overall_deadline: tokio::time::Instant,
    timeout_label: Duration,
    stalled_grace: Duration,
    shutdown_requested: &AtomicBool,
    caller_preparing_state: Option<&SharedState>,
    mut cancellation: Option<&mut oneshot::Receiver<()>>,
) -> Result<CodexConfigFileReadGuard, String> {
    let _preparing_waiter =
        caller_preparing_state.map(|state| ConfigGatePreparingWaiter::new(state));
    loop {
        if gate.has_pending_recovery() {
            match await_write_gate(
                &gate,
                overall_deadline,
                Some(stalled_grace),
                shutdown_requested,
                cancellation.as_deref_mut(),
            )
            .await
            {
                WriteGateWaitOutcome::Acquired(write_guard) => {
                    gate.recover_pending_snapshot_with_write_guard()?;
                    return Ok(CodexConfigFileReadGuard {
                        _guard: write_guard.downgrade(),
                        _gate: gate,
                    });
                }
                WriteGateWaitOutcome::Cancelled => {
                    return Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned());
                }
                WriteGateWaitOutcome::Shutdown => {
                    return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned());
                }
                WriteGateWaitOutcome::TimedOut => {}
            }
        } else {
            match await_read_gate(
                &gate,
                overall_deadline,
                Some(stalled_grace),
                shutdown_requested,
                cancellation.as_deref_mut(),
            )
            .await
            {
                ReadGateWaitOutcome::Acquired(guard) => {
                    if !gate.has_pending_recovery() {
                        return Ok(CodexConfigFileReadGuard {
                            _guard: guard,
                            _gate: gate,
                        });
                    }
                    drop(guard);
                    continue;
                }
                ReadGateWaitOutcome::Cancelled => {
                    return Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned());
                }
                ReadGateWaitOutcome::Shutdown => {
                    return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned());
                }
                ReadGateWaitOutcome::TimedOut => {}
            }

            if !gate.has_pending_recovery() {
                if let Ok(guard) = gate.lock().try_read_owned() {
                    if !gate.has_pending_recovery() {
                        return Ok(CodexConfigFileReadGuard {
                            _guard: guard,
                            _gate: gate,
                        });
                    }
                }
            }
        }

        if gate.has_stalled_writes() {
            match await_recovery_until_deadline(
                &gate,
                overall_deadline,
                shutdown_requested,
                cancellation.as_deref_mut(),
            )
            .await
            {
                RecoveryWaitOutcome::Completed => {}
                RecoveryWaitOutcome::Cancelled => {
                    return Err(CODEX_APP_SERVER_TURN_CANCELLED.to_owned());
                }
                RecoveryWaitOutcome::Shutdown => {
                    return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned());
                }
                RecoveryWaitOutcome::TimedOut => break,
            }
        }
        if !gate.has_pending_recovery() {
            if let Ok(guard) = gate.lock().try_read_owned() {
                if !gate.has_pending_recovery() {
                    return Ok(CodexConfigFileReadGuard {
                        _guard: guard,
                        _gate: gate,
                    });
                }
            }
        }
        if tokio::time::Instant::now() >= overall_deadline {
            break;
        }
    }

    Err(format!(
        "timed out waiting for Codex config.toml read lock after {}s",
        timeout_label.as_secs()
    ))
}

pub(crate) async fn read_codex_config_file_gate(
    codex_home: &Path,
) -> Result<CodexConfigFileReadGuard, String> {
    let shutdown_requested = shared_codex_app_server_states().shutdown_flag();
    let timeout = Duration::from_secs(codex_rpc_timeout_seconds());
    let overall_deadline = tokio::time::Instant::now() + timeout;
    read_codex_config_file_gate_with_deadline(
        codex_home,
        overall_deadline,
        timeout,
        CODEX_CONFIG_GATE_STALLED_WRITE_GRACE,
        &shutdown_requested,
        None,
        None,
    )
    .await
}

pub(super) async fn read_codex_config_file_gate_for_client(
    codex_home: &Path,
    client: &CodexAppServerClient,
    caller_is_preparing_turn: bool,
    deadline: Option<(tokio::time::Instant, Duration)>,
    cancellation: Option<&mut oneshot::Receiver<()>>,
) -> Result<CodexConfigFileReadGuard, String> {
    let shutdown_requested = client.state.shutdown_flag();
    let (overall_deadline, timeout_label) = match deadline {
        Some((deadline, budget)) => (deadline, budget),
        None => {
            let timeout = Duration::from_secs(codex_rpc_timeout_seconds());
            (tokio::time::Instant::now() + timeout, timeout)
        }
    };
    read_codex_config_file_gate_with_deadline(
        codex_home,
        overall_deadline,
        timeout_label,
        CODEX_CONFIG_GATE_STALLED_WRITE_GRACE,
        &shutdown_requested,
        caller_is_preparing_turn.then_some(&client.state),
        cancellation,
    )
    .await
}

pub(super) fn request_mutates_codex_config_file(method: &str) -> bool {
    matches!(
        method,
        "config/batchWrite"
            | "config/value/write"
            | "marketplace/add"
            | "marketplace/remove"
            | "marketplace/upgrade"
            | "plugin/install"
            | "plugin/uninstall"
            | "skills/config/write"
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::*;
    use super::*;

    async fn client_with_shell_script(home: PathBuf, script: &str) -> CodexAppServerClient {
        let mut command = Command::new("sh");
        command
            .args(["-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        configure_codex_app_server_process_group(&mut command);
        let mut child: CodexAppServerChild =
            command.spawn().expect("spawn fake codex shell").into();
        let mut client =
            CodexAppServerClient::isolated_for_test("config-file-gate-test", home.clone());
        client.detach_shutdown_state_for_test();
        let stdin = Arc::new(tokio::sync::Mutex::new(
            child.stdin.take().expect("child stdin"),
        ));
        let stdout = child.stdout.take().expect("child stdout");
        let mut state = client.state.lock().await;
        state.auth_mode = CodexAuthMode::WeworkRouter;
        state.process_environment = client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        state.next_id = 2;
        let pending = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let gate = codex_config_file_gate(&home);
        gate.register_owner(&client.state);
        let notifications = CodexNotificationHub::for_runtime(
            Arc::clone(&state.runtime_notifications),
            Arc::clone(&state.thread_activity_changed),
            Arc::clone(&state.executor_shutdown_requested),
        )
        .with_config_file_gate(gate);
        state.process = Some(CodexAppServerProcess {
            child,
            stdin: Arc::clone(&stdin),
            pending: Arc::clone(&pending),
            notifications: notifications.clone(),
            reader_task: tokio::spawn(read_persistent_codex_app_server_stdout(
                CodexStdout::new(stdout, None),
                CodexAppServerHandle {
                    stdin,
                    pending,
                    notifications,
                },
            )),
        });
        drop(state);
        client
    }

    #[tokio::test]
    async fn config_mutating_app_server_rpc_blocks_concurrent_endpoint_config_reads() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let expected_url = "http://127.0.0.1:43123/backend-api/codex";
        fs::write(
            &config_path,
            format!("openai_base_url = \"{expected_url}\"\nmodel = \"gpt-6.2-sol\"\n"),
        )
        .expect("seed config.toml");

        let truncated_marker = dir.path().join("truncated");
        let release_marker = dir.path().join("release");
        let script = format!(
            "while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"config/batchWrite\"'*)\n\
                   id=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   : > '{}'\n\
                   : > '{}'\n\
                   while [ ! -f '{}' ]; do sleep 0.01; done\n\
                   printf 'openai_base_url = \"%s\"\\nmodel = \"gpt-6.2-sol\"\\n' '{}' > '{}'\n\
                   printf '{{\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                   ;;\n\
               esac\n\
             done\n",
            config_path.display(),
            truncated_marker.display(),
            release_marker.display(),
            expected_url,
            config_path.display(),
        );

        let client = client_with_shell_script(home.clone(), &script).await;
        let write_client = client.clone();
        let write_task = tokio::spawn(async move {
            write_client
                .request(
                    "config/batchWrite",
                    json!({"edits": [], "reloadUserConfig": true}),
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            while !truncated_marker.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake app-server should truncate config.toml during batchWrite");
        assert_eq!(
            fs::metadata(&config_path)
                .expect("truncated metadata")
                .len(),
            0,
            "fixture must observe the in-flight 0-byte truncation window"
        );

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_codex_config_file_gate(&reader_home)
                .await
                .expect("acquire config read gate");
            native_provider::official_codex_base_url(&reader_home)
        });

        tokio::task::yield_now().await;
        assert!(
            !read_task.is_finished(),
            "endpoint configuration read must wait while config/batchWrite holds the gate"
        );

        fs::write(&release_marker, "ok").expect("release batchWrite");
        write_task
            .await
            .expect("join write task")
            .expect("batchWrite succeeds");
        let resolved_official_url = read_task
            .await
            .expect("join read task")
            .expect("read config succeeds");
        assert_eq!(
            resolved_official_url.as_deref(),
            Some(expected_url),
            "local mock openai_base_url must not fall back to official ChatGPT endpoint"
        );
        client.restart().await;
    }

    #[tokio::test]
    async fn config_mutating_rpc_waiting_on_gate_honors_timeout_and_cleans_pending_state() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;

        let _read_guard = read_codex_config_file_gate(&home)
            .await
            .expect("acquire config read gate");
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("config write blocked on gate must respect RPC timeout");
        assert!(
            error.contains("timed out"),
            "expected RPC timeout error, got: {error}"
        );
        assert_eq!(
            client.restart_if_idle().await,
            Ok(()),
            "timed-out config write must not leak pending requests or block idle restart"
        );
    }

    #[tokio::test]
    async fn cancelled_config_mutating_requests_waiting_on_gate_do_not_block_idle_restart() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;
        let _read_guard = read_codex_config_file_gate(&home)
            .await
            .expect("acquire config read gate");

        let pending_request = Box::pin(client.request(
            "config/batchWrite",
            json!({"edits": [], "reloadUserConfig": true}),
        ));
        let pending_existing = Box::pin(client.request_existing(
            "config/batchWrite",
            json!({"edits": [], "reloadUserConfig": true}),
        ));

        let mut req_fut = pending_request;
        let mut existing_fut = pending_existing;
        tokio::select! {
            result = &mut req_fut => panic!("blocked request completed: {result:?}"),
            result = &mut existing_fut => panic!("blocked request_existing completed: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        assert_eq!(
            client.restart_if_idle().await,
            Err((0, 2)),
            "both in-flight requests should be tracked while still active"
        );

        drop(req_fut);
        drop(existing_fut);
        assert_eq!(
            client.restart_if_idle().await,
            Ok(()),
            "cancelling config-mutating requests waiting on gate must clear pending entries"
        );
    }

    #[tokio::test]
    async fn config_mutating_rpc_waiting_on_gate_aborts_immediately_on_shutdown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;
        let _read_guard = read_codex_config_file_gate(&home)
            .await
            .expect("acquire config read gate");

        let request_client = client.clone();
        let request_task = tokio::spawn(async move {
            request_client
                .request(
                    "config/batchWrite",
                    json!({"edits": [], "reloadUserConfig": true}),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        client.state.request_shutdown();
        client
            .state
            .lock()
            .await
            .thread_activity_changed
            .notify_waiters();

        let error = tokio::time::timeout(Duration::from_secs(2), request_task)
            .await
            .expect("shutdown should wake config gate wait promptly")
            .expect("join request task")
            .expect_err("shutdown must fail blocked config write");
        assert_eq!(error, CODEX_APP_SERVER_EXECUTOR_SHUTDOWN);
        assert_eq!(client.restart_if_idle().await, Ok(()));
    }

    #[tokio::test]
    async fn config_mutating_rpc_timeout_keeps_gate_until_server_finishes_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let expected_url = "http://127.0.0.1:43124/backend-api/codex";
        fs::write(
            &config_path,
            format!("openai_base_url = \"{expected_url}\"\nmodel = \"gpt-6.2-sol\"\n"),
        )
        .expect("seed config.toml");

        let truncated_marker = dir.path().join("truncated-timeout");
        let release_marker = dir.path().join("release-timeout");
        let script = format!(
            "while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"config/batchWrite\"'*)\n\
                   id=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   : > '{}'\n\
                   : > '{}'\n\
                   while [ ! -f '{}' ]; do sleep 0.01; done\n\
                   printf 'openai_base_url = \"%s\"\\nmodel = \"gpt-6.2-sol\"\\n' '{}' > '{}'\n\
                   printf '{{\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                   ;;\n\
               esac\n\
             done\n",
            config_path.display(),
            truncated_marker.display(),
            release_marker.display(),
            expected_url,
            config_path.display(),
        );

        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_task = tokio::spawn(CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        ));

        tokio::time::timeout(Duration::from_secs(5), async {
            while !truncated_marker.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake app-server should truncate config.toml");

        let rpc_error = rpc_task
            .await
            .expect("join timed-out rpc task")
            .expect_err("RPC must time out while server holds config.toml truncated");
        assert!(
            rpc_error.contains("timed out"),
            "expected RPC timeout, got: {rpc_error}"
        );

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_codex_config_file_gate(&reader_home)
                .await
                .expect("acquire config read gate");
            native_provider::official_codex_base_url(&reader_home)
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !read_task.is_finished(),
            "config gate must remain held after RPC timeout while server is still rewriting config.toml"
        );

        fs::write(&release_marker, "ok").expect("release slow server write");
        let resolved_url = tokio::time::timeout(Duration::from_secs(5), read_task)
            .await
            .expect("reader should unblock once server completes write")
            .expect("join reader")
            .expect("read restored config");
        assert_eq!(resolved_url.as_deref(), Some(expected_url));
        client.restart().await;
    }

    #[tokio::test]
    async fn config_mutating_rpc_releases_gate_when_timed_out_server_is_restarted() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-hang");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            read_codex_config_file_gate(&reader_home)
                .await
                .expect("acquire config read gate")
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !read_task.is_finished(),
            "gate must remain held while hung server is still alive"
        );

        client.restart().await;
        tokio::time::timeout(Duration::from_secs(5), read_task)
            .await
            .expect("terminating hung server must release held config gate")
            .expect("join reader");
    }

    #[tokio::test]
    async fn read_config_gate_honors_timeout_and_cancellation_when_write_lock_is_held() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let gate = codex_config_file_gate(&home);
        let _write_guard = gate.lock().write_owned().await;
        let shutdown = AtomicBool::new(false);

        let timeout_error = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_millis(80),
            Duration::from_millis(80),
            &shutdown,
            None,
            None,
        )
        .await
        .err()
        .expect("read gate must fail with timeout instead of blocking forever");
        assert!(
            timeout_error.contains("timed out"),
            "expected timeout error, got: {timeout_error}"
        );

        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let cancel_home = home.clone();
        let read_task = tokio::spawn(async move {
            let shutdown = AtomicBool::new(false);
            read_codex_config_file_gate_with_options(
                &cancel_home,
                Duration::from_secs(30),
                Duration::from_secs(5),
                &shutdown,
                None,
                Some(&mut cancel_rx),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = cancel_tx.send(());
        let cancel_error = tokio::time::timeout(Duration::from_secs(2), read_task)
            .await
            .expect("cancellation must unblock config read gate promptly")
            .expect("join cancelled reader")
            .err()
            .expect("cancelled reader must return error");
        assert_eq!(cancel_error, CODEX_APP_SERVER_TURN_CANCELLED);
    }

    #[tokio::test]
    async fn read_config_gate_recovers_hung_server_holding_timed_out_config_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-hung-recover");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let shutdown = client.state.shutdown_flag();
        let _read_guard = tokio::time::timeout(
            Duration::from_secs(5),
            read_codex_config_file_gate_with_options(
                &home,
                Duration::from_secs(5),
                Duration::from_millis(120),
                &shutdown,
                None,
                None,
            ),
        )
        .await
        .expect("reader must recover hung server after stalled write grace")
        .expect("reader must acquire config read gate after stalled server termination");

        assert!(
            client.state.lock().await.process.is_none(),
            "recovery must terminate the hung app-server process before releasing the gate"
        );
        assert!(
            !codex_config_file_gate(&home).has_stalled_writes(),
            "stalled write counter must return to zero after recovery"
        );
    }

    #[tokio::test]
    async fn read_guard_keeps_gate_alive_before_app_server_starts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");

        let read_guard = read_codex_config_file_gate(&home)
            .await
            .expect("acquire initial prewarm read guard");
        let writer_gate = codex_config_file_gate(&home);
        assert!(
            writer_gate.lock().try_write_owned().is_err(),
            "held read guard must keep the outer gate alive so subsequent writers share the same lock"
        );
        drop(read_guard);
        assert!(
            writer_gate.lock().try_write_owned().is_ok(),
            "dropping read guard must release the shared write lock"
        );
    }

    #[tokio::test]
    async fn stalled_config_write_recovery_defers_while_other_task_is_active() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-busy-hang");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        client.mark_thread_active("active-thread-1").await;

        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let shutdown = client.state.shutdown_flag();
        let busy_error = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_millis(250),
            Duration::from_millis(80),
            &shutdown,
            None,
            None,
        )
        .await
        .err()
        .expect("busy process must not be stopped while another task is active");
        assert!(busy_error.contains("timed out"));
        assert!(
            client.state.lock().await.process.is_some(),
            "recovery must defer stopping the shared process while an active thread is running"
        );

        let _ = client.mark_thread_idle("active-thread-1", false).await;
        let _turn_prep = client.state.lock().await.preparing_turns.begin();
        let _read_guard = tokio::time::timeout(
            Duration::from_secs(5),
            read_codex_config_file_gate_with_options(
                &home,
                Duration::from_secs(5),
                Duration::from_millis(80),
                &shutdown,
                Some(&client.state),
                None,
            ),
        )
        .await
        .expect("once active task finishes, new preparing turn must recover the idle hung server")
        .expect("reader must acquire config gate after idle recovery");
        assert!(client.state.lock().await.process.is_none());
    }

    #[tokio::test]
    async fn stalled_config_write_recovery_completes_within_budget_when_exit_notification_blocks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-blocked-notify");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        // Fill a runtime subscriber's bounded channel without draining so an unbounded
        // `notify_shared_process_closed` would block indefinitely.
        let _stalled_rx = {
            let state = client.state.lock().await;
            let notifications = state
                .process
                .as_ref()
                .expect("process")
                .notifications
                .clone();
            let rx = notifications.subscribe_runtime();
            let sender = notifications
                .runtime
                .lock()
                .expect("runtime subscribers")
                .last()
                .expect("subscribed sender")
                .clone();
            while sender
                .try_send(CodexNotification::from(json!({"method": "noop"})))
                .is_ok()
            {}
            rx
        };

        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let shutdown = client.state.shutdown_flag();
        let _read_guard = tokio::time::timeout(
            Duration::from_secs(3),
            read_codex_config_file_gate_with_options(
                &home,
                Duration::from_secs(3),
                Duration::from_millis(80),
                &shutdown,
                None,
                None,
            ),
        )
        .await
        .expect("blocked runtime notification subscriber must not stall config gate recovery")
        .expect("reader must acquire config gate after bounded stop");
        assert!(client.state.lock().await.process.is_none());
    }

    #[tokio::test]
    async fn stalled_config_write_recovery_restores_truncated_valid_toml_and_retries_failed_restore(
    ) {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let original_config = concat!(
            "model = \"gpt-5\"\n\n",
            "[model_providers.custom]\n",
            "base_url = \"http://127.0.0.1:43125/backend-api/codex\"\n",
        );
        fs::write(&config_path, original_config).expect("seed config.toml");

        // Case 1: Hung child truncates `config.toml` to a syntactically valid subset
        // missing `[model_providers.custom]` / `base_url`. Recovery must atomically restore
        // the complete pre-write version before releasing the gate.
        let truncated_marker = dir.path().join("truncated-valid-toml");
        let script = format!(
            "while IFS= read -r line; do\n\
               printf 'model = \"gpt-5\"\\n' > '{}'\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            config_path.display(),
            truncated_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let shutdown = client.state.shutdown_flag();
        let read_guard = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_secs(3),
            Duration::from_millis(80),
            &shutdown,
            None,
            None,
        )
        .await
        .expect("recovery must restore full pre-write config.toml and grant read lock");
        assert_eq!(
            fs::read_to_string(&config_path).expect("read restored config.toml"),
            original_config,
            "truncated-but-valid TOML must be atomically restored to the full pre-write version"
        );
        drop(read_guard);
        assert!(client.state.lock().await.process.is_none());

        // Case 2: If atomic restore fails (simulated deterministically via EISDIR even under root),
        // pending recovery must persist across gate recreation, fail closed for readers, and
        // automatically restore the complete snapshot once the obstruction clears.
        let blocked_script = format!(
            "while IFS= read -r line; do\n\
               rm -f '{0}' && mkdir -p '{0}'\n\
               sleep 60\n\
             done\n",
            config_path.display(),
        );
        let client = client_with_shell_script(home.clone(), &blocked_script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare blocked-restore config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        client.restart().await;
        drop(client);

        let shutdown = Arc::new(AtomicBool::new(false));
        let restore_error = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_secs(2),
            Duration::from_millis(80),
            &shutdown,
            None,
            None,
        )
        .await
        .err()
        .expect("failed atomic restore must persist and fail closed for subsequent readers");
        assert!(
            restore_error.contains("Failed to restore Codex config.toml"),
            "unexpected restore failure message: {restore_error}"
        );

        fs::remove_dir(&config_path).expect("remove obstructing directory");
        let _read_guard = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_secs(2),
            Duration::from_millis(80),
            &shutdown,
            None,
            None,
        )
        .await
        .expect("reader must retry pending atomic restore and succeed once writable");
        assert_eq!(
            fs::read_to_string(&config_path).expect("read retried config.toml"),
            original_config
        );
    }

    #[tokio::test]
    async fn stop_timeout_retains_config_write_lock_until_child_exits_and_reports_false() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let original_config = "openai_base_url = \"http://127.0.0.1:43125/backend-api/codex\"\n";
        fs::write(&config_path, original_config).expect("seed config.toml");
        let received_marker = dir.path().join("received-zero-stop-timeout");
        let script = format!(
            "while IFS= read -r line; do\n\
               printf 'model = \"partial\"\\n' > '{}'\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            config_path.display(),
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        // A zero recovery budget must never report `Ok(true)` recovery or release the write lock.
        let timed_out_ids = {
            let state = client.state.lock().await;
            state
                .process
                .as_ref()
                .expect("process")
                .notifications
                .timed_out_config_write_ids()
        };
        assert!(!timed_out_ids.is_empty());
        {
            let mut state = client.state.lock().await;
            let zero_budget_result = restart_state_if_idle(
                &mut state,
                Some(&timed_out_ids),
                0,
                Some("forced zero-budget stop"),
                Some(Duration::ZERO),
            )
            .await;
            assert!(
                !matches!(zero_budget_result, Ok(true)),
                "zero-budget idle restart must not report recovery succeeded: {zero_budget_result:?}"
            );
            assert!(
                state.process.is_some(),
                "zero-budget idle restart must keep the unstopped process tracked"
            );
        }

        // Stopping with a zero stop budget signals the child and hands retained write guards to
        // `CodexAppServerChild`'s reaper until the OS confirms exit and restores `config.toml`.
        let mut state = client.state.lock().await;
        let terminated = stop_codex_app_server_process_with_timeout(
            &mut state,
            Some("forced zero-budget stop"),
            Some(Duration::ZERO),
        )
        .await;
        drop(state);

        let gate = codex_config_file_gate(&home);
        if terminated {
            assert!(
                gate.lock().try_read_owned().is_ok(),
                "confirmed exit must release retained config write lock"
            );
        }
        let _guard = tokio::time::timeout(Duration::from_secs(5), gate.lock().read_owned())
            .await
            .expect("child reaper must release retained config write lock once child exits");
        assert_eq!(
            fs::read_to_string(&config_path).expect("read restored config.toml after reaper"),
            original_config,
            "child reaper must atomically restore pre-write config.toml before releasing write lock"
        );
    }

    #[tokio::test]
    async fn abnormal_json_parse_disconnect_retains_write_lock_until_child_exits_and_restores_config(
    ) {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let original_config = concat!(
            "model = \"gpt-5\"\n\n",
            "[model_providers.custom]\n",
            "base_url = \"http://127.0.0.1:43125/backend-api/codex\"\n",
        );
        fs::write(&config_path, original_config).expect("seed config.toml");

        let script = format!(
            "while IFS= read -r line; do\n\
               printf 'model = \"gpt-5\"\\n' > '{}'\n\
               printf 'not-valid-json\\n'\n\
               sleep 60\n\
             done\n",
            config_path.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");

        // Hold `client.state` so background closed-process recovery cannot stop the child yet,
        // proving `read_persistent_codex_app_server_stdout` keeps the write lock held on parse error.
        let held_state = client.state.lock().await;
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            5,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("invalid JSON line must fail the RPC");
        assert!(
            rpc_error.contains("failed to parse codex JSON-RPC message"),
            "unexpected parse error: {rpc_error}"
        );

        let gate = codex_config_file_gate(&home);
        assert!(
            gate.lock().try_read_owned().is_err(),
            "abnormal JSON parse disconnect must NOT release config write lock before child exit"
        );

        // Releasing `client.state` lets closed-process recovery stop the child, confirm exit,
        // restore `config.toml`, and release the write lock.
        drop(held_state);
        let _read_guard =
            tokio::time::timeout(Duration::from_secs(5), read_codex_config_file_gate(&home))
                .await
                .expect("closed-process recovery must finish promptly once state lock is free")
                .expect("reader must acquire config gate after child exit and config restore");
        assert_eq!(
            fs::read_to_string(&config_path).expect("read restored config.toml"),
            original_config,
            "complete pre-write config.toml must be restored after abnormal disconnect"
        );
    }

    #[tokio::test]
    async fn read_config_gate_for_client_respects_shared_startup_deadline() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client =
            CodexAppServerClient::isolated_for_test("config-gate-deadline-test", home.clone());
        let gate = codex_config_file_gate(&home);
        let _held_write = gate.lock().write_owned().await;

        let started = Instant::now();
        let budget = Duration::from_millis(200);
        let deadline = tokio::time::Instant::now() + budget;
        let error = read_codex_config_file_gate_for_client(
            &home,
            &client,
            false,
            Some((deadline, budget)),
            None,
        )
        .await
        .err()
        .expect("client reader must time out at the shared startup deadline");
        assert!(error.contains("timed out"));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "client reader must not open a separate 300s budget, elapsed={:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn read_config_gate_honors_cancellation_and_overall_deadline_during_recovery() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-cancel-during-recovery");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        // Hold `client.state` lock so recovery blocks waiting for it, then verify:
        // (1) cancellation unblocks immediately during recovery, and
        // (2) overall deadline is never extended by an extra recovery budget.
        let held_state = client.state.lock().await;
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        let cancel_home = home.clone();
        let cancel_shutdown = client.state.shutdown_flag();
        let cancel_task = tokio::spawn(async move {
            read_codex_config_file_gate_with_options(
                &cancel_home,
                Duration::from_secs(5),
                Duration::from_millis(40),
                &cancel_shutdown,
                None,
                Some(&mut cancel_rx),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = cancel_tx.send(());
        let cancel_error = tokio::time::timeout(Duration::from_millis(500), cancel_task)
            .await
            .expect("cancellation must unblock promptly while recovery is waiting")
            .expect("join cancelled reader")
            .err()
            .expect("cancelled reader must return error");
        assert_eq!(cancel_error, CODEX_APP_SERVER_TURN_CANCELLED);

        let started = Instant::now();
        let shutdown = client.state.shutdown_flag();
        let deadline_error = read_codex_config_file_gate_with_options(
            &home,
            Duration::from_millis(160),
            Duration::from_millis(40),
            &shutdown,
            None,
            None,
        )
        .await
        .err()
        .expect("overall deadline must bound recovery without opening an extra 5s budget");
        assert!(deadline_error.contains("timed out"));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "recovery must stay within overall_deadline, elapsed={:?}",
            started.elapsed()
        );

        drop(held_state);
        client.restart().await;
    }
}

//! Durable recovery of a native fork whose task link is not yet acknowledged.
use super::super::archives::{
    ArchivedDeleteRollback, ARCHIVED_FORK_CLEANUP_CONFLICT, ARCHIVED_FORK_DELETION_UNCERTAIN,
};
use super::*;
use crate::agents::CodexForkDispatch;
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io;

#[derive(Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum ForkReceiptState {
    Creating {
        // Older receipts did not carry a confirmation token.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recovery_token: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    Child {
        thread_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_thread_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    Committed {
        thread_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_thread_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    CleanupFinished {
        thread_id: String,
    },
    Deleted {
        thread_id: String,
    },
    Abandoned,
}

#[derive(Deserialize, Serialize)]
struct KeyedForkReceipt {
    intent: String,
    receipt: ForkReceiptState,
}

// A fork whose result was acknowledged no longer has an operation receipt.
#[derive(Deserialize, Serialize)]
struct ArchivedForkCleanup {
    thread_id: String,
    parent: Value,
}

#[derive(Deserialize, Serialize)]
pub(in crate::runtime_work::handler) struct ArchivedForkDeletion {
    task_id: String,
    thread_id: String,
    parent: Value,
    revision: Option<String>,
    finished: bool,
    #[serde(default)]
    cancelled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation: Option<uuid::Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rollback_errors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleanup_scope: Option<ArchivedForkCleanupScope>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct ArchivedForkCleanupScope {
    runtime: String,
    codex_home: Option<PathBuf>,
    worktrees: Vec<String>,
}

impl ArchivedForkCleanupScope {
    fn from_link(link: &RuntimeTaskLink) -> Self {
        let mut worktrees = link.associated_worktree_paths();
        worktrees.sort_unstable();
        Self {
            runtime: link.runtime.to_ascii_lowercase(),
            codex_home: RuntimeWorkRpcHandler::codex_task_home(link),
            worktrees,
        }
    }

    fn matches(&self, link: &RuntimeTaskLink) -> bool {
        self == &Self::from_link(link)
    }
}

impl ArchivedForkDeletion {
    fn from_link(link: &RuntimeTaskLink, child_id: &str) -> Self {
        Self {
            task_id: link.local_task_id.clone(),
            thread_id: child_id.to_owned(),
            parent: link.parent.clone().expect("fork backlink has a parent"),
            revision: link.snapshot_revision.clone(),
            finished: false,
            cancelled: false,
            generation: None,
            rollback_errors: Vec::new(),
            cleanup_scope: None,
        }
    }

    pub(in crate::runtime_work::handler) fn generation(&self) -> Option<uuid::Uuid> {
        self.generation
    }

    pub(in crate::runtime_work::handler) fn matches_cleanup_scope(
        &self,
        link: &RuntimeTaskLink,
    ) -> bool {
        // An unchanged archived snapshot already passed the admission check.
        (link.local_task_id == self.task_id
            && self.revision.is_some()
            && link.snapshot_revision == self.revision)
            || self
                .cleanup_scope
                .as_ref()
                .is_none_or(|scope| scope.matches(link))
    }

    pub(in crate::runtime_work::handler) fn matches_codex_home(&self, home: Option<&Path>) -> bool {
        self.cleanup_scope
            .as_ref()
            .is_none_or(|scope| scope.codex_home.as_deref() == home)
    }
}

pub(in crate::runtime_work::handler) enum ArchivedForkCleanupState {
    Unrecorded,
    Pending(ArchivedForkDeletion),
    Finished(Option<uuid::Uuid>),
    Cancelled(ArchivedDeleteRollback),
}

pub(super) struct ForkReceipt {
    key: String,
    path: PathBuf,
    intent: Option<String>,
    recovery_token: String,
    dispatched: AtomicBool,
    dispatch_write_failed: AtomicBool,
}

impl ForkReceipt {
    pub(super) fn new(
        store: &RuntimeWorkStore,
        source: &RuntimeTaskLink,
        thread_id: &str,
        turn_id: &str,
        payload: &Value,
    ) -> Self {
        let mut identity = fork_payload_identity(payload);
        identity["runtime"] = json!(source.runtime.to_ascii_lowercase());
        identity["threadId"] = json!(thread_id);
        identity["turnId"] = json!(turn_id);
        let key = intent_fingerprint(&identity);
        Self::with_key(store, key, None)
    }

    pub(super) fn keyed(
        store: &RuntimeWorkStore,
        payload: &Value,
    ) -> Result<Option<Self>, AppIpcError> {
        let Some(operation_id) = payload.get("forkOperationId") else {
            return Ok(None);
        };
        let key = operation_id
            .as_str()
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid fork operation ID"))?
            .to_string();
        // Bind the receipt to the submitted intent so acknowledgement needs
        // neither the native provider nor a still-active source task.
        let mut identity = fork_payload_identity(payload);
        let source = &payload["source"];
        let target = &payload["target"];
        identity["sourceDeviceId"] =
            json!(string_field(source, "deviceId").or_else(|| string_field(source, "device_id")));
        identity["sourceId"] = json!(runtime_session_id_from_payload(payload)
            .or_else(|| runtime_session_id_from_payload(source))
            .or_else(|| runtime_task_id(payload)));
        identity["turnId"] =
            json!(string_field(payload, "lastTurnId")
                .or_else(|| string_field(payload, "last_turn_id")));
        identity["targetDeviceId"] =
            json!(string_field(target, "deviceId").or_else(|| string_field(target, "device_id")));
        identity["targetWorkspacePath"] = json!(workspace_path(target));
        Ok(Some(Self::with_key(
            store,
            key,
            Some(intent_fingerprint(&identity)),
        )))
    }

    fn with_key(store: &RuntimeWorkStore, key: String, intent: Option<String>) -> Self {
        let path = store
            .index_path()
            .with_file_name(format!("fork-pending-{key}.json"));
        Self {
            key,
            path,
            intent,
            recovery_token: uuid::Uuid::new_v4().to_string(),
            dispatched: AtomicBool::new(false),
            dispatch_write_failed: AtomicBool::new(false),
        }
    }

    pub(super) fn operation_id(&self) -> Option<&str> {
        self.intent.as_ref().map(|_| self.key.as_str())
    }

    pub(super) fn gate_key(&self) -> String {
        format!("fork-intent:{}", self.key)
    }

    pub(super) fn recovery_token(&self) -> &str {
        &self.recovery_token
    }

    pub(super) fn dispatched(&self) -> bool {
        self.dispatched.load(Ordering::Acquire)
    }

    pub(super) fn dispatch_write_failed(&self) -> bool {
        self.dispatch_write_failed.load(Ordering::Acquire)
    }

    pub(super) async fn read(&self) -> Result<Option<ForkReceiptState>, AppIpcError> {
        let path = self.path.clone();
        let intent = self.intent.clone();
        tokio::task::spawn_blocking(move || match fs::read(&path) {
            Ok(bytes) => {
                if let Some(intent) = intent {
                    let receipt: KeyedForkReceipt = serde_json::from_slice(&bytes)
                        .map_err(|error| storage_error("read fork receipt", error))?;
                    if receipt.intent != intent {
                        return Err(AppIpcError::new(
                            "bad_request",
                            "Fork operation ID belongs to a different request",
                        ));
                    }
                    Ok(Some(receipt.receipt))
                } else {
                    serde_json::from_slice(&bytes)
                        .map(Some)
                        .map_err(|error| storage_error("read fork receipt", error))
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(storage_error("read fork receipt", error)),
        })
        .await
        .map_err(|error| storage_error("read fork receipt", error))?
    }

    pub(super) async fn write(&self, state: &ForkReceiptState) -> Result<(), AppIpcError> {
        let bytes = match &self.intent {
            Some(intent) => serde_json::to_vec(&json!({
                "intent": intent,
                "receipt": state,
            })),
            None => serde_json::to_vec(state),
        }
        .map_err(|error| storage_error("encode fork receipt", error))?;
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            crate::runtime_work::store::atomic_write_fork_receipt(&path, &bytes)
                .map_err(|error| storage_error("persist fork receipt", error))
        })
        .await
        .map_err(|error| storage_error("persist fork receipt", error))?
    }

    pub(super) async fn acknowledge(
        &self,
        store: RuntimeWorkStore,
        child_id: &str,
    ) -> Result<(), AppIpcError> {
        self.acknowledge_with(store, child_id, |path| fs::remove_file(path))
            .await
    }

    pub(super) async fn acknowledge_abandoned(&self) -> Result<(), AppIpcError> {
        match self.read().await? {
            None => Ok(()),
            Some(ForkReceiptState::Abandoned) => self.retire().await,
            _ => Err(AppIpcError::new(
                "bad_request",
                "Fork acknowledgement does not match a closed attempt",
            )),
        }
    }

    async fn acknowledge_with(
        &self,
        store: RuntimeWorkStore,
        child_id: &str,
        remove: impl FnOnce(&Path) -> io::Result<()> + Send + 'static,
    ) -> Result<(), AppIpcError> {
        match self.read().await? {
            None => Ok(()),
            Some(
                ForkReceiptState::Committed { thread_id, .. }
                | ForkReceiptState::Deleted { thread_id },
            ) if thread_id == child_id => self.retire_with(remove).await,
            Some(ForkReceiptState::CleanupFinished { thread_id }) if thread_id == child_id => {
                let absent = tokio::task::spawn_blocking(move || {
                    store.confirm_fork_child_absent(&thread_id)
                })
                .await
                .map_err(|error| storage_error("verify fork acknowledgement", error))?
                .map_err(|error| storage_error("verify fork acknowledgement", error))?;
                if !absent {
                    return Err(AppIpcError::new(
                        "fork_recovery_required",
                        "The fork is still being removed from the runtime task index",
                    ));
                }
                self.retire_with(remove).await
            }
            Some(ForkReceiptState::Child {
                thread_id,
                source_thread_id,
                turn_id,
            }) if thread_id == child_id => {
                // The task link can commit before the receipt advances to
                // Committed. Verify the association through durable storage.
                let terminal = tokio::task::spawn_blocking(move || {
                    if store.is_deleted_archived_task_id(&thread_id) {
                        store.confirm_deleted_fork_child(&thread_id)
                    } else if let (Some(source_thread_id), Some(turn_id)) =
                        (source_thread_id, turn_id)
                    {
                        store.confirm_durable_fork_child(&thread_id, &source_thread_id, &turn_id)
                    } else {
                        // A historical Child receipt lacks the parent proof.
                        // Replay it to recover the association before acknowledging.
                        Ok(false)
                    }
                })
                .await
                .map_err(|error| storage_error("verify fork acknowledgement", error))?
                .map_err(|error| storage_error("verify fork acknowledgement", error))?;
                if !terminal {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "Fork acknowledgement does not match a committed child",
                    ));
                }
                self.retire_with(remove).await
            }
            _ => Err(AppIpcError::new(
                "bad_request",
                "Fork acknowledgement does not match a committed child",
            )),
        }
    }

    pub(super) async fn retire(&self) -> Result<(), AppIpcError> {
        self.retire_with(|path| fs::remove_file(path)).await
    }

    async fn retire_with(
        &self,
        remove: impl FnOnce(&Path) -> io::Result<()> + Send + 'static,
    ) -> Result<(), AppIpcError> {
        let path = self.path.clone();
        let key = self.key.clone();
        tokio::task::spawn_blocking(move || match remove(&path) {
            Ok(()) => {
                if let Err(error) = crate::runtime_work::store::sync_parent_directory(
                    path.parent().expect("fork receipt has a parent"),
                ) {
                    // The operation is terminal and the receipt is absent in
                    // the live filesystem. Returning an error now could make
                    // the caller repeat an already committed fork. If a power
                    // failure restores the receipt, a retry can recover its child.
                    log_executor_event(
                        "fork receipt retirement sync failed",
                        &[("operation", key), ("error", error.to_string())],
                    );
                }
                Ok(())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(storage_error("retire fork receipt", error)),
        })
        .await
        .map_err(|error| storage_error("retire fork receipt", error))?
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn archived_fork_backlink(
        link: &RuntimeTaskLink,
    ) -> Option<(uuid::Uuid, &str)> {
        let operation_id = link.parent.as_ref()?["forkOperationId"].as_str()?;
        uuid::Uuid::parse_str(operation_id)
            .ok()
            .zip(link.thread_id.as_deref())
    }

    pub(in crate::runtime_work::handler) async fn record_archived_fork_deletion(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let Some((operation_id, child_id)) = Self::archived_fork_backlink(link) else {
            return self
                .mark_archived_link_deleted(link)
                .map_err(|error| storage_error("mark archived task deleted", error));
        };
        let store = self.store.clone();
        let mut deletion = ArchivedForkDeletion::from_link(link, child_id);
        deletion.generation = Some(uuid::Uuid::new_v4());
        let original = link.clone();
        let result = tokio::task::spawn_blocking(move || {
            record_pending_archived_fork_deletion(&store, operation_id, &original, deletion)
        })
        .await
        .map_err(|error| storage_error("record archived fork deletion", error))?;
        if result.is_ok()
            || result
                .as_ref()
                .is_err_and(|error| error.code == ARCHIVED_FORK_DELETION_UNCERTAIN)
        {
            self.discard_provider_sessions(link);
        }
        result
    }

    pub(in crate::runtime_work::handler) async fn rollback_archived_deletion(
        &self,
        link: &RuntimeTaskLink,
        rollback: &ArchivedDeleteRollback,
    ) -> Result<(), AppIpcError> {
        let guard = self.task_send_gate(&link.local_task_id).lock_owned().await;
        let store = self.store.clone();
        let link = link.clone();
        let rollback = rollback.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            if let Some((operation, child)) = Self::archived_fork_backlink(&link) {
                return rollback_archived_fork_deletion(&store, operation, &link, child, &rollback);
            }
            store
                .unmark_deleted_archived_link(&link)
                .map_err(|error| storage_error("restore archived task", error))
        })
        .await
        .map_err(|error| storage_error("restore archived task", error))?
    }

    pub(in crate::runtime_work::handler) async fn archived_fork_cleanup_state(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<ArchivedForkCleanupState, AppIpcError> {
        let Some((operation_id, child_id)) = Self::archived_fork_backlink(link) else {
            return Ok(ArchivedForkCleanupState::Unrecorded);
        };
        let receipt_guard = self
            .task_send_gate_for_canonical_id(&format!("fork-intent:{operation_id}"))
            .lock_owned()
            .await;
        let child_guard = self.task_send_gate(child_id).lock_owned().await;
        let path = archived_fork_receipt_path(&self.store, &operation_id.to_string());
        let cleanup_path = archived_fork_cleanup_path(&self.store, operation_id);
        let deletion_path = archived_fork_deletion_path(&self.store, operation_id);
        let identity = ArchivedForkDeletion::from_link(link, child_id);
        tokio::task::spawn_blocking(move || {
            let _guards = (receipt_guard, child_guard);
            let child_id = identity.thread_id.as_str();
            let parent = &identity.parent;
            let deletion = read_matching_archived_fork_deletion(&deletion_path, &identity)?;
            let generation = deletion.as_ref().and_then(|entry| entry.generation);
            if let Some(entry) = deletion.as_ref().filter(|entry| entry.cancelled) {
                return Ok(ArchivedForkCleanupState::Cancelled(
                    ArchivedDeleteRollback {
                        generation: entry.generation,
                        errors: entry.rollback_errors.clone(),
                    },
                ));
            }
            if deletion.as_ref().is_some_and(|entry| entry.finished)
                || archived_fork_cleanup_matches(&cleanup_path, child_id, parent)?
            {
                return Ok(ArchivedForkCleanupState::Finished(generation));
            }
            let remaining = if let Some(entry) = deletion {
                // A visible entry after an uncertain replacement cannot
                // authorize native deletion until directory sync succeeds.
                sync_archived_fork_directory(&deletion_path)?;
                ArchivedForkCleanupState::Pending(entry)
            } else {
                ArchivedForkCleanupState::Unrecorded
            };
            match read_archived_fork_receipt::<KeyedForkReceipt>(&path)?.map(|keyed| keyed.receipt)
            {
                Some(
                    ForkReceiptState::CleanupFinished { thread_id }
                    | ForkReceiptState::Deleted { thread_id },
                ) if thread_id == child_id => Ok(ArchivedForkCleanupState::Finished(generation)),
                Some(
                    ForkReceiptState::Child {
                        thread_id,
                        source_thread_id,
                        turn_id,
                    }
                    | ForkReceiptState::Committed {
                        thread_id,
                        source_thread_id,
                        turn_id,
                    },
                ) if thread_id == child_id
                    && archived_fork_receipt_matches_parent(
                        parent,
                        source_thread_id.as_deref(),
                        turn_id.as_deref(),
                    ) =>
                {
                    Ok(remaining)
                }
                None => Ok(remaining),
                _ => Err(AppIpcError::new(
                    ARCHIVED_FORK_CLEANUP_CONFLICT,
                    "Fork receipt does not match the archived child",
                )),
            }
        })
        .await
        .map_err(|error| storage_error("resume archived fork cleanup", error))?
    }

    pub(in crate::runtime_work::handler) async fn prepare_archived_fork_local_cleanup(
        &self,
        link: &RuntimeTaskLink,
        generation: Option<uuid::Uuid>,
    ) -> Result<Option<(String, Vec<String>)>, AppIpcError> {
        let Some((operation, child)) = Self::archived_fork_backlink(link) else {
            return Ok(None);
        };
        let mut deletion = ArchivedForkDeletion::from_link(link, child);
        deletion.finished = true;
        deletion.generation = generation;
        let link = link.clone();
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let guard = lock_archived_fork_journal(&archived_fork_deletion_directory(&store))?;
            let path = archived_fork_deletion_path(&store, operation);
            // Snapshot revisions can advance while Codex deletes the thread.
            // Record the native result for this generation before checking the live row.
            let mut existing = read_archived_fork_deletion_for_child(&path, &deletion)?;
            if existing.is_none() && generation.is_some() {
                // A retired generation cannot be recreated by a queued retry.
                return Ok(None);
            }
            if let Some(saved) = &existing {
                require_archived_fork_deletion_generation(saved, generation)?;
            }
            if existing.is_none() {
                deletion.cleanup_scope = Some(ArchivedForkCleanupScope::from_link(&link));
            }
            persist_or_sync_archived_fork_deletion(
                &path,
                &deletion,
                existing.as_mut(),
                sync_archived_fork_directory,
            )?;
            drop(guard);
            let saved = existing.as_ref().unwrap_or(&deletion);
            let scope_matches = |current: &RuntimeTaskLink| saved.matches_cleanup_scope(current);
            store
                .unshared_archived_fork_worktree_paths(
                    &link,
                    &saved.task_id,
                    saved
                        .cleanup_scope
                        .as_ref()
                        .map(|scope| (scope.worktrees.as_slice(), &scope_matches as _)),
                )
                .map(|paths| paths.map(|paths| (saved.task_id.clone(), paths)))
                .map_err(archived_finish_error)
        })
        .await
        .map_err(|error| storage_error("record native archived fork deletion", error))?
    }

    pub(in crate::runtime_work::handler) async fn finish_archived_deletion(
        &self,
        link: &RuntimeTaskLink,
        generation: Option<uuid::Uuid>,
    ) -> Result<(), AppIpcError> {
        let link = RuntimeTaskLink {
            local_task_id: link.local_task_id.clone(),
            thread_id: link.thread_id.clone(),
            status: link.status.clone(),
            snapshot_revision: link.snapshot_revision.clone(),
            parent: link.parent.clone(),
            ..Default::default()
        };
        let Some((operation_id, thread_id)) = Self::archived_fork_backlink(&link) else {
            let store = self.store.clone();
            return tokio::task::spawn_blocking(move || {
                store
                    .finish_archived_task_deletion(&link)
                    .map_err(archived_finish_error)
            })
            .await
            .map_err(|error| storage_error("finish archived cleanup", error))?;
        };
        // Match replay's lock order. Ack takes the operation gate alone.
        let _receipt_guard = self
            .task_send_gate_for_canonical_id(&format!("fork-intent:{operation_id}"))
            .lock_owned()
            .await;
        let _child_guard = self.task_send_gate(thread_id).lock_owned().await;
        let deletion = ArchivedForkDeletion::from_link(&link, thread_id);
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let _guards = (_receipt_guard, _child_guard);
            // Preserve native success even if acquiring the index writer
            // fails. Only native completion or a matching saved proof reaches here.
            let _journal_guard =
                lock_archived_fork_journal(&archived_fork_deletion_directory(&store))?;
            let deletion_path = archived_fork_deletion_path(&store, operation_id);
            let Some(saved) = read_matching_archived_fork_deletion(&deletion_path, &deletion)?
            else {
                return store
                    .verify_archived_fork_task_absent(&link)
                    .map_err(archived_finish_error);
            };
            require_archived_fork_deletion_generation(&saved, generation)?;
            if !saved.finished || saved.cancelled {
                return Err(AppIpcError::new(
                    ARCHIVED_FORK_CLEANUP_CONFLICT,
                    "Archived fork native deletion is not complete",
                ));
            }
            let cleanup = record_archived_fork_cleanup(&store, operation_id, &deletion)?;
            let scope_matches = |current: &RuntimeTaskLink| saved.matches_cleanup_scope(current);
            store
                .finish_archived_fork_task_deletion(
                    &link,
                    saved.cleanup_scope.as_ref().map(|_| &scope_matches as _),
                )
                .map_err(archived_finish_error)?;
            if let Some(path) = cleanup {
                retire_archived_fork_file(&path)?;
            }
            retire_archived_fork_file(&deletion_path)?;
            Ok(())
        })
        .await
        .map_err(|error| storage_error("finish archived fork cleanup", error))?
    }

    pub(in crate::runtime_work::handler) fn may_have_archived_fork_receipt(
        store: &RuntimeWorkStore,
        operation_id: uuid::Uuid,
    ) -> bool {
        // A failed check can hide an existing proof. Recheck just this fork
        // in the worker instead of losing it or retrying the entire set.
        let may_exist = |path| {
            !fs::symlink_metadata(path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        };
        may_exist(archived_fork_cleanup_path(store, operation_id))
            || may_exist(archived_fork_receipt_path(store, &operation_id.to_string()))
    }

    pub(in crate::runtime_work::handler) fn may_have_archived_fork_deletion(
        store: &RuntimeWorkStore,
        operation: uuid::Uuid,
    ) -> bool {
        !fs::symlink_metadata(archived_fork_deletion_path(store, operation))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
    }

    pub(in crate::runtime_work::handler) fn archived_fork_deletion_inventory(
        store: &RuntimeWorkStore,
    ) -> io::Result<HashSet<uuid::Uuid>> {
        archived_fork_deletions(&archived_fork_deletion_directory(store))
    }

    pub(in crate::runtime_work::handler) async fn retire_orphaned_archived_fork_deletions(
        self,
        inventory: Option<HashSet<uuid::Uuid>>,
    ) {
        let mut operations: Vec<_> = match inventory {
            Some(inventory) => inventory,
            None => self.retry_archived_fork_deletion_inventory().await,
        }
        .into_iter()
        .collect();
        while !operations.is_empty() {
            let mut failed = Vec::new();
            for operation in operations {
                if let Err(error) = self.retire_orphaned_archived_fork_deletion(operation).await {
                    log_executor_event(
                        "runtime archived fork deletion journal retirement failed",
                        &[
                            ("operation", operation.to_string()),
                            ("error", error.message),
                        ],
                    );
                    if error.code != ARCHIVED_FORK_CLEANUP_CONFLICT {
                        failed.push(operation);
                    }
                }
            }
            if !failed.is_empty() {
                sleep(super::super::archives::ARCHIVED_LOCAL_CLEANUP_RECHECK_INTERVAL).await;
            }
            operations = failed;
        }
    }

    async fn retry_archived_fork_deletion_inventory(&self) -> HashSet<uuid::Uuid> {
        loop {
            sleep(super::super::archives::ARCHIVED_LOCAL_CLEANUP_RECHECK_INTERVAL).await;
            let directory = archived_fork_deletion_directory(&self.store);
            match tokio::task::spawn_blocking(move || archived_fork_deletions(&directory)).await {
                Ok(Ok(operations)) => return operations,
                result => {
                    log_executor_event(
                        "runtime archived fork deletion inventory failed",
                        &[("error", format!("{result:?}"))],
                    );
                }
            }
        }
    }

    async fn retire_orphaned_archived_fork_deletion(
        &self,
        operation: uuid::Uuid,
    ) -> Result<(), AppIpcError> {
        let operation_guard = self
            .task_send_gate_for_canonical_id(&format!("fork-intent:{operation}"))
            .lock_owned()
            .await;
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = operation_guard;
            retire_orphaned_archived_fork_record(&store, operation)
        })
        .await
        .map_err(|error| storage_error("verify orphaned archived fork deletion", error))?
    }

    pub(in crate::runtime_work::handler) fn archived_fork_receipt_inventory(
        store: &RuntimeWorkStore,
        candidate_count: usize,
    ) -> io::Result<Option<HashSet<uuid::Uuid>>> {
        if candidate_count < 2 {
            return Ok(None);
        }
        let root = store.index_path().parent().unwrap_or(Path::new("."));
        let mut entries = fs::read_dir(root)?;
        let mut operations = HashSet::new();
        // Bound directory work by known candidates. Fall back to exact
        // lookups when the inventory is incomplete.
        for _ in 0..candidate_count {
            let Some(entry) = entries.next() else {
                return Ok(Some(operations));
            };
            let name = entry?.file_name();
            let operation = name
                .to_str()
                .and_then(|name| {
                    name.strip_prefix("fork-pending-")
                        .or_else(|| name.strip_prefix("fork-cleanup-"))
                })
                .and_then(|name| name.strip_suffix(".json"))
                .and_then(|id| uuid::Uuid::parse_str(id).ok());
            operations.extend(operation);
        }
        match entries.next().transpose()? {
            None => Ok(Some(operations)),
            Some(_) => Ok(None),
        }
    }
}

fn archived_finish_error(error: io::Error) -> AppIpcError {
    if RuntimeWorkStore::is_fork_identity_conflict(&error) {
        AppIpcError::new(ARCHIVED_FORK_CLEANUP_CONFLICT, error.to_string())
    } else {
        storage_error("finish archived cleanup", error)
    }
}

fn retire_orphaned_archived_fork_record(
    store: &RuntimeWorkStore,
    operation: uuid::Uuid,
) -> Result<(), AppIpcError> {
    let _journal_guard = lock_archived_fork_journal(&archived_fork_deletion_directory(store))?;
    let path = archived_fork_deletion_path(store, operation);
    let Some(entry) = read_archived_fork_receipt::<ArchivedForkDeletion>(&path)? else {
        return Ok(());
    };
    if (entry.finished || entry.cancelled)
        && entry.parent["forkOperationId"]
            .as_str()
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            == Some(operation)
        && store
            .archived_fork_identity_absent(&entry.task_id, &entry.thread_id)
            .map_err(archived_finish_error)?
    {
        if entry.finished {
            let cleanup = archived_fork_cleanup_path(store, operation);
            if archived_fork_cleanup_matches(&cleanup, &entry.thread_id, &entry.parent)? {
                retire_archived_fork_file(&cleanup)?;
            }
        }
        retire_archived_fork_file(&path)?;
    }
    Ok(())
}

fn archived_fork_deletion_directory(store: &RuntimeWorkStore) -> PathBuf {
    let path = store.index_path();
    let mut name = path
        .file_name()
        .expect("runtime index has a file name")
        .to_owned();
    name.push(".fork-deletions");
    path.with_file_name(name)
}

fn archived_fork_deletion_path(store: &RuntimeWorkStore, operation: uuid::Uuid) -> PathBuf {
    archived_fork_deletion_directory(store).join(format!("{operation}.json"))
}

fn lock_archived_fork_journal(directory: &Path) -> Result<fs::File, AppIpcError> {
    // Journal transitions take this sibling lock before consulting or updating
    // the index. A failed index writer must not prevent saving native success.
    RuntimeWorkStore::lock_fork_deletion_journal(directory)
        .map_err(|error| storage_error("lock archived fork deletion journal", error))
}

fn record_pending_archived_fork_deletion(
    store: &RuntimeWorkStore,
    operation: uuid::Uuid,
    link: &RuntimeTaskLink,
    mut deletion: ArchivedForkDeletion,
) -> Result<(), AppIpcError> {
    let _journal_guard = lock_archived_fork_journal(&archived_fork_deletion_directory(store))?;
    if !store
        .archived_fork_deletion_target_matches(
            &deletion.task_id,
            &deletion.thread_id,
            &deletion.parent,
            deletion.revision.as_deref(),
        )
        .map_err(archived_finish_error)?
    {
        return Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Archived fork changed before recording deletion",
        ));
    }
    let path = archived_fork_deletion_path(store, operation);
    let mut existing = read_matching_archived_fork_deletion(&path, &deletion)?;
    if existing.as_ref().is_some_and(|entry| entry.cancelled) {
        return Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Archived fork deletion is being rolled back",
        ));
    }
    if let Some(entry) = &existing {
        if !entry.matches_cleanup_scope(link) {
            return Err(AppIpcError::new(
                ARCHIVED_FORK_CLEANUP_CONFLICT,
                "Fork deletion journal does not match the archived cleanup scope",
            ));
        }
    } else {
        deletion.cleanup_scope = Some(ArchivedForkCleanupScope::from_link(link));
    }
    // Serialize publishing the marker with rollback across store instances.
    store
        .mark_deleted_archived_link(link)
        .map_err(|error| storage_error("mark archived fork deleted", error))?;
    if let Err(error) = persist_or_sync_archived_fork_deletion(
        &path,
        &deletion,
        existing.as_mut(),
        sync_archived_fork_directory,
    ) {
        if error.code != ARCHIVED_FORK_DELETION_UNCERTAIN {
            if let Err(rollback) = store.unmark_deleted_archived_link(link) {
                return Err(AppIpcError::new(
                    ARCHIVED_FORK_DELETION_UNCERTAIN,
                    format!(
                        "{}; could not restore archived fork: {rollback}",
                        error.message
                    ),
                ));
            }
        }
        return Err(error);
    }
    Ok(())
}

fn rollback_archived_fork_deletion(
    store: &RuntimeWorkStore,
    operation: uuid::Uuid,
    link: &RuntimeTaskLink,
    child: &str,
    rollback: &ArchivedDeleteRollback,
) -> Result<(), AppIpcError> {
    let _journal_guard = lock_archived_fork_journal(&archived_fork_deletion_directory(store))?;
    let path = archived_fork_deletion_path(store, operation);
    let identity = ArchivedForkDeletion::from_link(link, child);
    if let Some(mut saved) = read_matching_archived_fork_deletion(&path, &identity)? {
        if saved.generation != rollback.generation || saved.finished {
            return Err(AppIpcError::new(
                ARCHIVED_FORK_CLEANUP_CONFLICT,
                "Archived fork deletion changed before rollback",
            ));
        }
        // Preserve the native refusal across a crash even if removing the
        // tombstone fails. Startup may only resume the local rollback.
        if saved.cancelled {
            sync_archived_fork_directory(&path)?;
        } else {
            saved.cancelled = true;
            saved.rollback_errors = rollback.errors.clone();
            persist_archived_fork_deletion(&path, &saved)?;
        }
    } else if rollback.generation.is_some() {
        // This generation was already unmarked before its journal was removed.
        // A newer admission holds the same lock while publishing its marker.
        return sync_archived_fork_directory(&path);
    }
    store
        .unmark_deleted_archived_link(link)
        .map_err(|error| storage_error("restore archived task", error))?;
    // The index replacement may already be visible after a previous sync
    // failure. Confirm the tombstone removal before dropping its cancellation.
    sync_archived_fork_directory(store.index_path())?;
    retire_archived_fork_file(&path)
}

fn archived_fork_deletions(directory: &Path) -> io::Result<HashSet<uuid::Uuid>> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(error) => return Err(error),
    };
    let mut operations = HashSet::new();
    for entry in entries {
        let name = entry?.file_name();
        operations.extend(
            name.to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .and_then(|id| uuid::Uuid::parse_str(id).ok()),
        );
    }
    Ok(operations)
}

fn read_matching_archived_fork_deletion(
    path: &Path,
    identity: &ArchivedForkDeletion,
) -> Result<Option<ArchivedForkDeletion>, AppIpcError> {
    let entry = read_archived_fork_deletion_for_child(path, identity)?;
    // Completed cleanup can validate a newer snapshot against its saved scope.
    // Pending, cancelled, and older records still need the admitted revision.
    if entry.as_ref().is_some_and(|entry| {
        entry.task_id == identity.task_id
            && entry.revision != identity.revision
            && !(entry.finished && !entry.cancelled && entry.cleanup_scope.is_some())
    }) {
        return Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Fork deletion journal does not match the archived child",
        ));
    }
    Ok(entry)
}

fn read_archived_fork_deletion_for_child(
    path: &Path,
    identity: &ArchivedForkDeletion,
) -> Result<Option<ArchivedForkDeletion>, AppIpcError> {
    let entry = read_archived_fork_receipt::<ArchivedForkDeletion>(path)?;
    if entry.as_ref().is_some_and(|entry| {
        entry.thread_id != identity.thread_id || entry.parent != identity.parent
    }) {
        return Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Fork deletion journal does not match the archived child",
        ));
    }
    Ok(entry)
}

fn require_archived_fork_deletion_generation(
    entry: &ArchivedForkDeletion,
    generation: Option<uuid::Uuid>,
) -> Result<(), AppIpcError> {
    if entry.generation != generation {
        return Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Archived fork deletion changed before finalization",
        ));
    }
    Ok(())
}

#[cfg(test)]
fn write_archived_fork_deletion(
    path: &Path,
    deletion: &ArchivedForkDeletion,
) -> Result<(), AppIpcError> {
    write_archived_fork_deletion_with(path, deletion, sync_archived_fork_directory)
}

#[cfg(test)]
fn write_archived_fork_deletion_with(
    path: &Path,
    deletion: &ArchivedForkDeletion,
    sync_existing: impl FnOnce(&Path) -> Result<(), AppIpcError>,
) -> Result<(), AppIpcError> {
    let mut existing = read_matching_archived_fork_deletion(path, deletion)?;
    persist_or_sync_archived_fork_deletion(path, deletion, existing.as_mut(), sync_existing)
}

fn persist_or_sync_archived_fork_deletion(
    path: &Path,
    deletion: &ArchivedForkDeletion,
    existing: Option<&mut ArchivedForkDeletion>,
    sync_existing: impl FnOnce(&Path) -> Result<(), AppIpcError>,
) -> Result<(), AppIpcError> {
    if let Some(entry) = existing {
        if entry.cancelled {
            return Err(AppIpcError::new(
                ARCHIVED_FORK_CLEANUP_CONFLICT,
                "Archived fork deletion is being rolled back",
            ));
        }
        if !deletion.finished || entry.finished {
            return sync_existing(path).map_err(|error| {
                AppIpcError::new(ARCHIVED_FORK_DELETION_UNCERTAIN, error.message)
            });
        }
        entry.finished = true;
        return persist_archived_fork_deletion(path, entry);
    }
    let directory = path.parent().expect("fork deletion path has a parent");
    fs::create_dir_all(directory)
        .and_then(|()| {
            crate::runtime_work::store::sync_parent_directory(
                directory
                    .parent()
                    .expect("fork deletion directory has a parent"),
            )
        })
        .map_err(|error| storage_error("create fork deletion journal", error))?;
    persist_archived_fork_deletion(path, deletion)
}

fn persist_archived_fork_deletion(
    path: &Path,
    entry: &ArchivedForkDeletion,
) -> Result<(), AppIpcError> {
    let bytes =
        serde_json::to_vec(entry).map_err(|error| storage_error("encode fork deletion", error))?;
    crate::runtime_work::store::atomic_write_fork_receipt(path, &bytes).map_err(|error| {
        if crate::runtime_work::store::index_commit_is_uncertain(&error) {
            AppIpcError::new(
                ARCHIVED_FORK_DELETION_UNCERTAIN,
                format!("Could not confirm archived fork deletion durability: {error}"),
            )
        } else {
            storage_error("persist fork deletion", error)
        }
    })
}

fn sync_archived_fork_directory(path: &Path) -> Result<(), AppIpcError> {
    crate::runtime_work::store::sync_parent_directory(
        path.parent().expect("fork deletion record has a parent"),
    )
    .map_err(|error| storage_error("sync archived fork deletion directory", error))
}

fn retire_archived_fork_file(path: &Path) -> Result<(), AppIpcError> {
    match fs::remove_file(path) {
        Ok(()) => crate::runtime_work::store::sync_parent_directory(
            path.parent().expect("fork deletion record has a parent"),
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
    .map_err(|error| storage_error("retire archived fork cleanup", error))
}

fn record_archived_fork_cleanup(
    store: &RuntimeWorkStore,
    operation_id: uuid::Uuid,
    deletion: &ArchivedForkDeletion,
) -> Result<Option<PathBuf>, AppIpcError> {
    let path = archived_fork_receipt_path(store, &operation_id.to_string());
    let parent = &deletion.parent;
    let child_id = deletion.thread_id.as_str();
    let cleanup_path = archived_fork_cleanup_path(store, operation_id);
    if archived_fork_cleanup_matches(&cleanup_path, child_id, parent)? {
        return Ok(Some(cleanup_path));
    }
    let Some(mut keyed) = read_archived_fork_receipt::<KeyedForkReceipt>(&path)? else {
        return Ok(None);
    };
    match &keyed.receipt {
        ForkReceiptState::Child {
            thread_id,
            source_thread_id,
            turn_id,
        }
        | ForkReceiptState::Committed {
            thread_id,
            source_thread_id,
            turn_id,
        } if thread_id == child_id
            && archived_fork_receipt_matches_parent(
                parent,
                source_thread_id.as_deref(),
                turn_id.as_deref(),
            ) => {}
        ForkReceiptState::CleanupFinished { thread_id }
        | ForkReceiptState::Deleted { thread_id }
            if thread_id == child_id =>
        {
            return Ok(None);
        }
        _ => {
            return Err(AppIpcError::new(
                ARCHIVED_FORK_CLEANUP_CONFLICT,
                "Fork receipt does not match the archived child",
            ));
        }
    }
    keyed.receipt = ForkReceiptState::CleanupFinished {
        thread_id: child_id.to_owned(),
    };
    persist_archived_fork_receipt(&path, &keyed)?;
    Ok(None)
}

fn persist_archived_fork_receipt(path: &Path, receipt: &impl Serialize) -> Result<(), AppIpcError> {
    let bytes =
        serde_json::to_vec(receipt).map_err(|error| storage_error("encode fork receipt", error))?;
    crate::runtime_work::store::atomic_write_fork_receipt(path, &bytes)
        .map_err(|error| storage_error("persist fork receipt", error))
}

fn archived_fork_cleanup_matches(
    path: &Path,
    child_id: &str,
    parent: &Value,
) -> Result<bool, AppIpcError> {
    match read_archived_fork_receipt::<ArchivedForkCleanup>(path)? {
        Some(cleanup) if cleanup.thread_id == child_id && cleanup.parent == *parent => Ok(true),
        None => Ok(false),
        Some(_) => Err(AppIpcError::new(
            ARCHIVED_FORK_CLEANUP_CONFLICT,
            "Fork cleanup record does not match the archived child",
        )),
    }
}

fn archived_fork_receipt_matches_parent(
    parent: &Value,
    source_thread_id: Option<&str>,
    turn_id: Option<&str>,
) -> bool {
    source_thread_id.is_some_and(|id| parent["threadId"] == id)
        && turn_id.is_some_and(|id| parent["lastTurnId"] == id)
}

fn archived_fork_receipt_path(store: &RuntimeWorkStore, operation_id: &str) -> PathBuf {
    store
        .index_path()
        .with_file_name(format!("fork-pending-{operation_id}.json"))
}

fn archived_fork_cleanup_path(store: &RuntimeWorkStore, operation_id: uuid::Uuid) -> PathBuf {
    store
        .index_path()
        .with_file_name(format!("fork-cleanup-{operation_id}.json"))
}

fn read_archived_fork_receipt<T: serde::de::DeserializeOwned>(
    path: &Path,
) -> Result<Option<T>, AppIpcError> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| storage_error("read fork receipt", error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(storage_error("read fork receipt", error)),
    }
}

fn fork_payload_identity(payload: &Value) -> Value {
    // Refreshed model credentials do not change the operation identity. The
    // durable receipt stores only the resulting hash and native child ID.
    let model = payload
        .get("modelConfig")
        .or_else(|| payload.get("model_config"));
    let mut selection = payload_model_selection(payload);
    if let Some(selection) = selection.as_mut() {
        redact_execution_profile_secrets(selection);
    }
    let model = if selection.is_none() { model } else { None };
    json!({
        "title": string_field(payload, "title"),
        "modelSelection": selection,
        "modelId": model.and_then(|value| value.get("model_id")),
        "modelProvider": model.and_then(|value| value.get("model_provider")),
        "model": model.and_then(|value| value.get("model")),
        "reasoningEffort": model.and_then(|value| value.get("reasoning_effort")),
    })
}

fn intent_fingerprint(identity: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(wegent_protocol::connection_events::canonical_json(identity))
    )
}

pub(super) struct ForkDispatchReceipt<'a> {
    pub(super) receipt: &'a ForkReceipt,
    pub(super) turn_id: &'a str,
}

impl CodexForkDispatch for ForkDispatchReceipt<'_> {
    fn before_dispatch(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let receipt = self.receipt;
            if receipt.dispatched() {
                return Ok(());
            }
            if let Err(error) = receipt
                .write(&ForkReceiptState::Creating {
                    recovery_token: Some(receipt.recovery_token.clone()),
                    turn_id: Some(self.turn_id.to_owned()),
                })
                .await
            {
                receipt.dispatch_write_failed.store(true, Ordering::Release);
                return Err(error.message);
            }
            receipt.dispatched.store(true, Ordering::Release);
            Ok(())
        })
    }
}

fn storage_error(action: &str, error: impl std::fmt::Display) -> AppIpcError {
    AppIpcError::new("storage_error", format!("Failed to {action}: {error}"))
}

pub(super) fn fork_thread_not_found(error: &str, thread_id: &str) -> bool {
    // Only the provider's exact missing-thread response proves absence.
    // A missing rollout can still have a native index entry.
    error == format!("thread not found: {thread_id}")
}

#[cfg(test)]
#[path = "fork_recovery_tests.rs"]
mod tests;

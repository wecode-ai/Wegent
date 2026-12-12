//! Durable recovery of a native fork whose task link is not yet acknowledged.
use super::super::archives::ARCHIVED_FORK_CLEANUP_CONFLICT;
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

    pub(in crate::runtime_work::handler) async fn archived_fork_cleanup_recorded(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<bool, AppIpcError> {
        let Some((operation_id, child_id)) = Self::archived_fork_backlink(link) else {
            return Ok(false);
        };
        let receipt_guard = self
            .task_send_gate_for_canonical_id(&format!("fork-intent:{operation_id}"))
            .lock_owned()
            .await;
        let child_guard = self.task_send_gate(child_id).lock_owned().await;
        let path = archived_fork_receipt_path(&self.store, &operation_id.to_string());
        let cleanup_path = archived_fork_cleanup_path(&self.store, operation_id);
        let child_id = child_id.to_owned();
        let parent = link.parent.clone().expect("fork backlink has a parent");
        tokio::task::spawn_blocking(move || {
            let _guards = (receipt_guard, child_guard);
            if archived_fork_cleanup_matches(&cleanup_path, &child_id, &parent)? {
                return Ok(true);
            }
            match read_archived_fork_receipt::<KeyedForkReceipt>(&path)?.map(|keyed| keyed.receipt)
            {
                Some(
                    ForkReceiptState::CleanupFinished { thread_id }
                    | ForkReceiptState::Deleted { thread_id },
                ) if thread_id == child_id => Ok(true),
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
                        &parent,
                        source_thread_id.as_deref(),
                        turn_id.as_deref(),
                    ) =>
                {
                    Ok(false)
                }
                None => Ok(false),
                _ => Err(AppIpcError::new(
                    ARCHIVED_FORK_CLEANUP_CONFLICT,
                    "Fork receipt does not match the archived child",
                )),
            }
        })
        .await
        .map_err(|error| storage_error("resume archived fork cleanup", error))?
    }

    pub(in crate::runtime_work::handler) async fn finish_archived_fork_deletion(
        &self,
        link: &RuntimeTaskLink,
    ) -> Result<(), AppIpcError> {
        let Some((operation_id, thread_id)) = Self::archived_fork_backlink(link) else {
            self.store.finish_archived_task_deletion(link);
            return Ok(());
        };
        // Match replay's lock order. Ack takes the operation gate alone.
        let _receipt_guard = self
            .task_send_gate_for_canonical_id(&format!("fork-intent:{operation_id}"))
            .lock_owned()
            .await;
        let _child_guard = self.task_send_gate(thread_id).lock_owned().await;
        let store = self.store.clone();
        let link = link.clone();
        tokio::task::spawn_blocking(move || {
            let _guards = (_receipt_guard, _child_guard);
            // Preserve native success even if acquiring the index writer
            // fails. Only native completion or a matching saved proof reaches here.
            let cleanup = record_archived_fork_cleanup(&store, operation_id, &link)?;
            store
                .finish_archived_fork_task_deletion(&link)
                .map_err(|error| {
                    if RuntimeWorkStore::is_fork_identity_conflict(&error) {
                        AppIpcError::new(ARCHIVED_FORK_CLEANUP_CONFLICT, error.to_string())
                    } else {
                        storage_error("finish archived fork cleanup", error)
                    }
                })?;
            if let Some(path) = cleanup {
                match fs::remove_file(path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(storage_error("retire archived fork cleanup", error)),
                }
            }
            Ok(())
        })
        .await
        .map_err(|error| storage_error("finish archived fork cleanup", error))?
    }

    pub(in crate::runtime_work::handler) fn may_have_archived_fork_cleanup(
        store: &RuntimeWorkStore,
        link: &RuntimeTaskLink,
    ) -> bool {
        let Some((operation_id, _)) = Self::archived_fork_backlink(link) else {
            return false;
        };
        // A failed check can hide an existing proof. Recheck just this fork
        // in the worker instead of losing it or retrying the entire set.
        let may_exist = |path| {
            !fs::symlink_metadata(path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        };
        may_exist(archived_fork_cleanup_path(store, operation_id))
            || may_exist(archived_fork_receipt_path(store, &operation_id.to_string()))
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

fn record_archived_fork_cleanup(
    store: &RuntimeWorkStore,
    operation_id: uuid::Uuid,
    link: &RuntimeTaskLink,
) -> Result<Option<PathBuf>, AppIpcError> {
    let path = archived_fork_receipt_path(store, &operation_id.to_string());
    let parent = link.parent.as_ref().expect("fork backlink has a parent");
    let child_id = link
        .thread_id
        .as_deref()
        .expect("fork backlink has a child");
    let cleanup_path = archived_fork_cleanup_path(store, operation_id);
    if archived_fork_cleanup_matches(&cleanup_path, child_id, parent)? {
        return Ok(Some(cleanup_path));
    }
    let Some(mut keyed) = read_archived_fork_receipt::<KeyedForkReceipt>(&path)? else {
        persist_archived_fork_receipt(
            &cleanup_path,
            &ArchivedForkCleanup {
                thread_id: child_id.to_owned(),
                parent: parent.clone(),
            },
        )?;
        return Ok(Some(cleanup_path));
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
            return Ok(None)
        }
        _ => {
            return Err(AppIpcError::new(
                ARCHIVED_FORK_CLEANUP_CONFLICT,
                "Fork receipt does not match the archived child",
            ))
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
mod tests {
    use super::*;

    #[test]
    fn archived_fork_inventory_uses_only_complete_results() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        let pending = uuid::Uuid::new_v4();
        let cleanup = uuid::Uuid::new_v4();
        fs::write(archived_fork_receipt_path(&store, &pending.to_string()), []).unwrap();
        fs::write(archived_fork_cleanup_path(&store, cleanup), []).unwrap();
        fs::write(root.path().join("unrelated"), []).unwrap();

        assert_eq!(
            RuntimeWorkRpcHandler::archived_fork_receipt_inventory(&store, 2).unwrap(),
            None,
            "a partial scan cannot exclude known archived forks"
        );
        assert_eq!(
            RuntimeWorkRpcHandler::archived_fork_receipt_inventory(&store, 8).unwrap(),
            Some(HashSet::from([pending, cleanup]))
        );
    }

    #[tokio::test]
    async fn fork_acknowledgement_retries_failed_retirement() {
        let root = tempfile::tempdir().unwrap();
        let store = RuntimeWorkStore::new(root.path().join("index.json"));
        let receipt = ForkReceipt::keyed(
            &store,
            &json!({"forkOperationId": "550e8400-e29b-41d4-a716-446655440000"}),
        )
        .unwrap()
        .unwrap();
        receipt
            .write(&ForkReceiptState::Committed {
                thread_id: "child".into(),
                source_thread_id: None,
                turn_id: None,
            })
            .await
            .unwrap();

        let error = receipt
            .acknowledge_with(store.clone(), "child", |path| {
                // The receipt must remain readable until unlink. Simulate a
                // removal failure independently of permissions on the CI user.
                let contents: Value = serde_json::from_slice(&fs::read(path)?).unwrap();
                assert_eq!(contents["receipt"]["thread_id"], "child");
                Err(io::ErrorKind::PermissionDenied.into())
            })
            .await
            .unwrap_err();
        assert_eq!(error.code, "storage_error");
        assert!(error.message.contains("retire fork receipt"));
        assert!(receipt.path.is_file());
        receipt.acknowledge(store.clone(), "child").await.unwrap();
        assert!(!receipt.path.exists());
        receipt.acknowledge(store, "child").await.unwrap();
    }
}

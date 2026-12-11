//! Durable recovery of a native fork whose task link is not yet acknowledged.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum ForkReceiptState {
    Creating,
    Child { thread_id: String },
}

pub(super) struct ForkReceipt {
    key: String,
    path: PathBuf,
}

impl ForkReceipt {
    pub(super) fn new(
        store: &RuntimeWorkStore,
        source: &RuntimeTaskLink,
        thread_id: &str,
        turn_id: &str,
        payload: &Value,
    ) -> Self {
        // Materialized model credentials and refreshed auth tokens are not
        // operation identity. The receipt contains only the hash and native ID.
        let model = payload
            .get("modelConfig")
            .or_else(|| payload.get("model_config"));
        let mut selection = payload_model_selection(payload);
        if let Some(selection) = selection.as_mut() {
            redact_execution_profile_secrets(selection);
        }
        let model = if selection.is_none() { model } else { None };
        let identity = json!({
            "runtime": source.runtime.to_ascii_lowercase(),
            "threadId": thread_id,
            "turnId": turn_id,
            "title": string_field(payload, "title"),
            "modelSelection": selection,
            "modelId": model.and_then(|value| value.get("model_id")),
            "modelProvider": model.and_then(|value| value.get("model_provider")),
            "model": model.and_then(|value| value.get("model")),
            "reasoningEffort": model.and_then(|value| value.get("reasoning_effort")),
        });
        let key = format!(
            "{:x}",
            Sha256::digest(wegent_protocol::connection_events::canonical_json(
                &identity
            ))
        );
        let path = store
            .index_path()
            .with_file_name(format!("fork-pending-{key}.json"));
        Self { key, path }
    }

    pub(super) fn gate_key(&self) -> String {
        format!("fork-intent:{}", self.key)
    }

    pub(super) async fn read(&self) -> Result<Option<ForkReceiptState>, AppIpcError> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|error| storage_error("read fork receipt", error)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(storage_error("read fork receipt", error)),
        })
        .await
        .map_err(|error| storage_error("read fork receipt", error))?
    }

    pub(super) async fn write(&self, state: &ForkReceiptState) -> Result<(), AppIpcError> {
        let bytes = serde_json::to_vec(state)
            .map_err(|error| storage_error("encode fork receipt", error))?;
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            crate::runtime_work::store::atomic_write_file(&path, &bytes)
                .map_err(|error| storage_error("persist fork receipt", error))
        })
        .await
        .map_err(|error| storage_error("persist fork receipt", error))?
    }

    pub(super) fn retire(&self) -> Result<(), AppIpcError> {
        match fs::remove_file(&self.path) {
            Ok(()) => {
                if let Err(error) = crate::runtime_work::store::sync_parent_directory(
                    self.path.parent().expect("fork receipt has a parent"),
                ) {
                    // The operation is terminal and the receipt is absent in
                    // the live filesystem. Returning an error now could make
                    // the caller repeat an already committed fork. If a power
                    // failure restores the receipt, a retry can recover its child.
                    log_executor_event(
                        "fork receipt retirement sync failed",
                        &[
                            ("operation", self.key.clone()),
                            ("error", error.to_string()),
                        ],
                    );
                }
                Ok(())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(storage_error("retire fork receipt", error)),
        }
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

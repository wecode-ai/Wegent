// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{
    conversation_sessions::{
        acknowledge_retired_session, history_link, retire_closed_session, SEGMENT_NATIVE_HOME,
    },
    store::segment_retention::RetentionCandidate,
};

const HISTORY_RETENTION: Duration = Duration::from_secs(90 * 24 * 60 * 60);
const DEVICE_HISTORY_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const DELETE_BATCH: usize = 8;

fn assistant_history_budget() -> u64 {
    env::var("WEWORK_E2E_ASSISTANT_HISTORY_BYTES")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEVICE_HISTORY_BYTES)
}

pub(super) fn assistant_history_capacity_error() -> AppIpcError {
    AppIpcError::new(
        "assistant_history_storage_full",
        "Assistant history on this device is over its storage limit. Finish pending work or remove old conversations to free space.",
    )
}

impl RuntimeWorkRpcHandler {
    pub(super) fn assistant_history_over_capacity(&self) -> bool {
        self.store.segment_retention_candidates(None, 0).0 > assistant_history_budget()
    }

    pub(super) async fn maintain_conversation_segments(
        &self,
        cursor: &mut Option<RetentionCandidate>,
    ) {
        let retention = super::stand_in::scheduler_interval(
            "WEWORK_E2E_ASSISTANT_SEGMENT_RETENTION_MS",
            HISTORY_RETENTION,
        );
        let budget = assistant_history_budget();
        let cutoff = now_ms().saturating_sub(retention.as_millis() as i64);
        for _ in 0..DELETE_BATCH {
            let (bytes, mut candidates) =
                self.store.segment_retention_candidates(cursor.as_ref(), 1);
            let Some(candidate) = candidates.pop() else {
                *cursor = None;
                break;
            };
            if !candidate.retired && candidate.closed_at > cutoff && bytes <= budget {
                *cursor = Some(candidate);
                break;
            }
            match self.delete_conversation_segment(&candidate).await {
                // A successful deletion can make an even older segment eligible.
                Ok(()) => *cursor = None,
                Err(error) => {
                    log_executor_event(
                        "assistant conversation history cleanup deferred",
                        &[
                            ("task_id", candidate.task_id.clone()),
                            ("thread_id", candidate.thread_id.clone()),
                            ("error", error),
                        ],
                    );
                    *cursor = Some(candidate);
                }
            }
        }
    }

    pub(super) async fn delete_conversation_segment(
        &self,
        candidate: &RetentionCandidate,
    ) -> Result<(), String> {
        let store = self.store.clone();
        let candidate_for_update = candidate.clone();
        let link = tokio::task::spawn_blocking(move || {
            let candidate = candidate_for_update;
            let mut retired = false;
            let link = store.try_update_task(&candidate.task_id, |link| {
                retired = retire_closed_session(
                    link,
                    &candidate.thread_id,
                    candidate.closed_at,
                    now_ms(),
                );
            })?;
            Ok::<_, std::io::Error>(link.filter(|_| retired))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        let Some(link) = link else {
            return Ok(());
        };
        if !candidate.retired {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &candidate.task_id);
        }
        let historical = history_link(&link, &candidate.thread_id);
        let client = self.conversation_history_client(&historical)?;
        let params = json!({"threadId": candidate.thread_id});
        if let Err(error) = client.request("thread/delete", params).await {
            if historical.runtime_handle[SEGMENT_NATIVE_HOME].is_null()
                || !super::archives::codex_thread_is_already_deleted(&error, &candidate.thread_id)
            {
                return Err(error);
            }
        }
        let store = self.store.clone();
        let candidate = candidate.clone();
        tokio::task::spawn_blocking(move || {
            store.try_update_task(&candidate.task_id, |link| {
                acknowledge_retired_session(link, &candidate.thread_id);
            })
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        Ok(())
    }
}

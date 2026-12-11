// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::{
    conversation_sessions::{
        acknowledge_retired_session, first_closed_session, is_identity_conversation,
        retire_closed_session, ConversationSession,
    },
    store::segment_retention::{ClosedHistoryChange, RetentionCandidate},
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
                *cursor = None;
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
        let target = candidate.clone();
        let handler = self.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            let Some(segment) = store
                .read_retention_head(&target.task_id, |link| target.head(link))
                .map_err(|error| error.to_string())?
                .flatten()
            else {
                return Ok(None);
            };
            let Some(home) = segment.native_home else {
                return Err("The original Codex Home has not been established".to_owned());
            };
            let client = handler.conversation_history_client_at(Path::new(&home))?;
            let retired = segment.retired_at.is_some();
            if !retired {
                let mut did_retire = false;
                let updated = store
                    .try_update_task_segments(
                        &target.task_id,
                        ClosedHistoryChange::Retire,
                        |link| {
                            target.head(link).is_some_and(|current| {
                                current.retired_at.is_none()
                                    && current.native_home.as_deref() == Some(home.as_str())
                            })
                        },
                        |link| {
                            did_retire = retire_closed_session(
                                link,
                                &target.thread_id,
                                target.closed_at,
                                now_ms(),
                            );
                        },
                    )
                    .map_err(|error| error.to_string())?;
                if updated.is_none() {
                    let pending = store
                        .read_retention_head(&target.task_id, |link| {
                            target.head(link).is_some_and(|current| {
                                current.retired_at.is_some()
                                    && current.native_home.as_deref() == Some(home.as_str())
                            })
                        })
                        .map_err(|error| error.to_string())?
                        .unwrap_or(false);
                    return Ok(pending.then_some((client, false)));
                }
                if !did_retire {
                    return Err("Failed to retire the conversation segment".to_owned());
                }
            }
            Ok(Some((client, !retired)))
        })
        .await
        .map_err(|error| error.to_string())??;
        let Some((client, newly_retired)) = prepared else {
            return Ok(());
        };
        if newly_retired {
            emit_runtime_work_changed(&self.event_tx, &self.device_id, &candidate.task_id);
        }
        let params = json!({"threadId": candidate.thread_id});
        if let Err(error) = client.request("thread/delete", params).await {
            if !super::archives::codex_thread_is_already_deleted(&error, &candidate.thread_id) {
                return Err(error);
            }
        }
        let store = self.store.clone();
        let candidate = candidate.clone();
        tokio::task::spawn_blocking(move || {
            store.try_update_task_segments(
                &candidate.task_id,
                ClosedHistoryChange::Acknowledge,
                |link| {
                    candidate
                        .head(link)
                        .is_some_and(|segment| segment.retired_at.is_some())
                },
                |link| acknowledge_retired_session(link, &candidate.thread_id),
            )
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        Ok(())
    }
}

impl RetentionCandidate {
    fn head(&self, link: &RuntimeTaskLink) -> Option<ConversationSession> {
        if !is_identity_conversation(link)
            || link.thread_id.as_deref() == Some(self.thread_id.as_str())
        {
            return None;
        }
        let segment = first_closed_session(link)?;
        (segment.thread_id == self.thread_id && segment.closed_at == self.closed_at)
            .then_some(segment)
    }
}

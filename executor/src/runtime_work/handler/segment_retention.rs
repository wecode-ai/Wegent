// SPDX-License-Identifier: Apache-2.0

use super::archives::ArchivedDeleteKey;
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
            match self.delete_conversation_segment(&candidate, None).await {
                // A successful deletion can make an even older segment eligible.
                Ok(true) => *cursor = None,
                Ok(false) => *cursor = Some(candidate),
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
        mut archive: Option<&mut RuntimeTaskLink>,
    ) -> Result<bool, String> {
        let store = self.store.clone();
        let target = candidate.clone();
        let handler = self.clone();
        let expected = archive.as_deref().map(RuntimeTaskLink::archived_delete_key);
        let prepared = tokio::task::spawn_blocking(move || {
            let Some(segment) = store
                .read_retention_head(&target.task_id, |link| target.head(link, expected.as_ref()))
                .map_err(|error| error.to_string())?
                .flatten()
            else {
                return Ok(None);
            };
            let Some(home) = segment.native_home else {
                return Err("The original Codex Home has not been established".to_owned());
            };
            let client = handler.conversation_history_client_at(Path::new(&home))?;
            if segment.retired_at.is_none() {
                let mut did_retire = false;
                let updated = store
                    .try_update_task_segments(
                        &target.task_id,
                        ClosedHistoryChange::Retire,
                        |link| {
                            target.head(link, expected.as_ref()).is_some_and(|current| {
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
                let Some(updated) = updated else {
                    if expected.is_some() {
                        return Ok(None);
                    }
                    let pending = store
                        .read_retention_head(&target.task_id, |link| {
                            target.head(link, None).is_some_and(|current| {
                                current.retired_at.is_some()
                                    && current.native_home.as_deref() == Some(home.as_str())
                            })
                        })
                        .map_err(|error| error.to_string())?
                        .unwrap_or(false);
                    return Ok(pending.then_some((client, None)));
                };
                if !did_retire {
                    return Err("Failed to retire the conversation segment".to_owned());
                }
                return Ok(Some((client, Some(updated.snapshot_revision))));
            }
            Ok(Some((client, None)))
        })
        .await
        .map_err(|error| error.to_string())??;
        let Some((client, retired_revision)) = prepared else {
            return if archive.is_some() {
                Err("Archived conversation changed during cleanup".to_owned())
            } else {
                Ok(false)
            };
        };
        // Carry only revisions committed by this deletion, including when the
        // native request fails or waits for a fork. Never adopt a peer's write.
        if let Some(revision) = retired_revision {
            if let Some(link) = archive.as_deref_mut() {
                link.snapshot_revision = revision;
            }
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
        let expected = archive.as_deref().map(RuntimeTaskLink::archived_delete_key);
        let acknowledged = tokio::task::spawn_blocking(move || {
            store
                .try_update_task_segments(
                    &candidate.task_id,
                    ClosedHistoryChange::Acknowledge,
                    |link| {
                        candidate
                            .head(link, expected.as_ref())
                            .is_some_and(|segment| segment.retired_at.is_some())
                    },
                    |link| acknowledge_retired_session(link, &candidate.thread_id),
                )
                .map(|updated| updated.map(|task| task.snapshot_revision))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        if let Some(link) = archive {
            link.snapshot_revision = acknowledged
                .ok_or_else(|| "Archived conversation changed during cleanup".to_owned())?;
            return Ok(true);
        }
        Ok(acknowledged.is_some())
    }
}

impl RetentionCandidate {
    fn head(
        &self,
        link: &RuntimeTaskLink,
        archive: Option<&ArchivedDeleteKey>,
    ) -> Option<ConversationSession> {
        // Pending archives own their segment writes until completion or rollback.
        if !archive.map_or(link.pending_archive_deletion_at.is_none(), |key| {
            key.matches(link)
        }) {
            return None;
        }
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

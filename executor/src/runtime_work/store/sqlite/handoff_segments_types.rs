// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HandoffExecutionState {
    PendingLaunch,
    Running,
    RecoveryRequired,
    Completed,
    Failed,
}

impl HandoffExecutionState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::PendingLaunch => "pending_launch",
            Self::Running => "running",
            Self::RecoveryRequired => "recovery_required",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    pub(crate) fn parse(raw: &str) -> io::Result<Self> {
        match raw {
            "pending_launch" => Ok(Self::PendingLaunch),
            "running" => Ok(Self::Running),
            "recovery_required" => Ok(Self::RecoveryRequired),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Unknown handoff execution state: {other}"),
            )),
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct SettledHandoff {
    pub(crate) changed: bool,
    pub(crate) cleared_thread_id: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct RecoveredHandoffBatch {
    pub(crate) cleared_threads: Vec<(String, String)>,
    pub(crate) errors: Vec<(String, io::Error)>,
}

/// Lease checks do not need the serialized handoff policy or transcript.
#[derive(Debug)]
pub(crate) struct UnfinishedHandoff {
    pub(crate) task_id: String,
    pub(crate) segment_id: String,
    pub(crate) segment_seq: i64,
    pub(crate) launch_token: Option<String>,
    pub(crate) execution_state: String,
}

impl UnfinishedHandoff {
    pub(crate) fn foreign_owner(&self, boot: &str) -> io::Result<Option<&str>> {
        self.launch_token
            .as_deref()
            .and_then(|token| token.split_once(':'))
            .map(|(owner, _)| owner)
            .ok_or_else(|| io::Error::other("Missing handoff owner"))
            .map(|owner| (owner != boot).then_some(owner))
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffSegmentRecord {
    #[serde(skip)]
    pub(super) private_launch: Option<Value>,
    pub(crate) task_id: String,
    pub(crate) segment_seq: i64,
    pub(crate) segment_id: String,
    pub(crate) runtime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) provider_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) provider_revision: Option<String>,
    pub(crate) model_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) native_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) baseline_commit_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) start_ordinal: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) end_ordinal: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_client_message_id: Option<String>,
    #[serde(skip_serializing)]
    pub(crate) request_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) first_turn_id: Option<String>,
    #[serde(skip_serializing)]
    pub(crate) launch_token: Option<String>,
    pub(crate) execution_state: HandoffExecutionState,
    pub(crate) handoff_reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) handoff_meta: Option<Value>,
    pub(crate) started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ended_at: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct HandoffInitialSegmentSeed {
    pub(crate) segment_id: String,
    pub(crate) runtime: String,
    pub(crate) provider_instance_id: Option<String>,
    pub(crate) provider_revision: Option<String>,
    pub(crate) model_label: String,
    pub(crate) native_session_id: Option<String>,
    pub(crate) baseline_commit_oid: Option<String>,
    pub(crate) start_ordinal: Option<i64>,
    pub(crate) end_ordinal: Option<i64>,
    pub(crate) started_at: i64,
}

/// Surgical patch of ONLY handoff-owned fields on `runtime_work_tasks.metadata`
/// and in-memory `RuntimeTaskLink`, so concurrent supervisor/title/archive updates
/// are never clobbered by a stale snapshot overwrite.
#[derive(Clone, Debug)]
pub(crate) struct HandoffTaskMetadataPatch {
    pub(crate) source_revision: Option<String>,
    pub(crate) retain_goal_turns: bool,
    pub(crate) runtime: String,
    pub(crate) provider_instance_id: Option<String>,
    pub(crate) provider_revision: Option<String>,
    pub(crate) model_selection: Option<Value>,
    pub(crate) permission_profile: Option<Value>,
    pub(crate) claude_executable: Option<String>,
    pub(crate) claude_mode: Option<String>,
    pub(crate) execution_request: Value,
}

/// Removes per-session / per-thread cached handle fields on segment transitions so a
/// subsequent Codex hop never inherits a prior segment's rollout path, turn ID, or
/// completed-transcript snapshot (mirroring `conversation_sessions.rs`).
pub(crate) fn clear_session_scoped_handle_keys(
    handle: &mut serde_json::Map<String, Value>,
) -> Vec<Value> {
    [
        "threadPath",
        crate::runtime_work::conversation_sessions::ROLLOUT_OBSERVATION,
        crate::runtime_work::conversation_sessions::SEGMENT_NATIVE_HOME,
        "lastTurnId",
        "lastRequestTurnId",
        "managerContinuation",
        "supersededTranscriptTurnIds",
        crate::runtime_work::native_transcript::SUPERSEDED_TRANSCRIPT_RESTORES,
        "overloadRecoveryTurnIds",
        "completedTranscriptMessages",
        "completedTranscriptThreadId",
        "completedTranscriptBackgroundTerminalCount",
        "transcriptSnapshotMessages",
        "transcriptSnapshotThreadId",
        "transcriptSnapshotPagination",
    ]
    .into_iter()
    .filter_map(|key| handle.remove(key))
    .collect()
}

impl HandoffTaskMetadataPatch {
    pub(crate) fn canonical_permission(text: &str) -> Option<&'static str> {
        use crate::agents::{
            CODEX_DANGER_FULL_ACCESS_PERMISSION_PROFILE as FULL,
            CODEX_READ_ONLY_PERMISSION_PROFILE as READ,
            CODEX_WORKSPACE_PERMISSION_PROFILE as WORKSPACE,
        };
        match text.trim() {
            "read-only" | READ => Some(READ),
            "workspace-write" | WORKSPACE => Some(WORKSPACE),
            "full-access" | FULL => Some(FULL),
            _ => None,
        }
    }

    pub(crate) fn valid_claude_mode(mode: &str) -> bool {
        matches!(
            mode,
            "default" | "plan" | "acceptEdits" | "auto" | "bypassPermissions"
        )
    }

    pub(crate) fn apply_to_handle(&self, runtime_handle: &mut Value) -> Vec<Value> {
        let mut retired = Vec::new();
        if !runtime_handle.is_object() {
            *runtime_handle = serde_json::json!({});
        }
        if let Some(handle) = runtime_handle.as_object_mut() {
            handle.insert("runtime".to_owned(), Value::String(self.runtime.clone()));
            if !self.execution_request.is_null() {
                handle.remove("execution_request");
                handle.insert(
                    "executionRequest".to_owned(),
                    self.execution_request.clone(),
                );
            }
            retired = clear_session_scoped_handle_keys(handle);
            // Restart can still need the original subtask receipt for an active
            // Goal if its asynchronous native command binding was interrupted.
            if !self.retain_goal_turns {
                retired.extend(handle.remove("turnIdsBySubtask"));
                retired.extend(handle.remove("turn_ids_by_subtask"));
            }
            retired.extend(handle.remove("messages"));
            retired.extend(handle.remove("executorSession"));
            handle.remove("providerInstanceId");
            handle.remove("providerRevision");
            handle.remove("modelSelection");
            handle.remove("model_selection");
            handle.remove("runtimePermissionProfile");
            handle.remove("claudePermissionMode");
            handle.remove("runtimeExecutablePath");
            if let Some(ref path) = self.claude_executable {
                handle.insert(
                    "runtimeExecutablePath".to_owned(),
                    Value::String(path.clone()),
                );
            }
            if let Some(ref mode) = self.claude_mode {
                handle.insert(
                    "claudePermissionMode".to_owned(),
                    Value::String(mode.clone()),
                );
            }
            if let Some(ref inst) = self.provider_instance_id {
                handle.insert("providerInstanceId".to_owned(), Value::String(inst.clone()));
            }
            if let Some(ref rev) = self.provider_revision {
                handle.insert("providerRevision".to_owned(), Value::String(rev.clone()));
            }
            if let Some(ref sel) = self.model_selection {
                handle.insert("modelSelection".to_owned(), sel.clone());
            }
            if let Some(ref perm) = self.permission_profile {
                handle.insert("runtimePermissionProfile".to_owned(), perm.clone());
            }
        }
        retired
    }
}

#[derive(Clone, Debug)]
pub(crate) struct HandoffCommitRequest {
    pub(crate) task_id: String,
    pub(crate) expected_segment_id: Option<String>,
    pub(crate) initial_segment: HandoffInitialSegmentSeed,
    pub(crate) freeze_outgoing_session_id: Option<String>,
    pub(crate) freeze_outgoing_end_ordinal: Option<i64>,
    pub(crate) new_segment_id: String,
    pub(crate) new_runtime: String,
    pub(crate) new_provider_instance_id: Option<String>,
    pub(crate) new_provider_revision: Option<String>,
    pub(crate) new_model_label: String,
    pub(crate) baseline_commit_oid: Option<String>,
    pub(crate) new_start_ordinal: Option<i64>,
    pub(crate) source_client_message_id: Option<String>,
    pub(crate) request_fingerprint: String,
    pub(crate) first_turn_id: String,
    pub(crate) launch_token: String,
    pub(crate) handoff_reason: String,
    pub(crate) handoff_meta: Option<Value>,
    /// Optional Codex messages to materialize into `runtime_work_messages` atomically
    /// inside the Phase 2 transaction ONLY after CAS validation succeeds.
    #[cfg(test)]
    pub(crate) materialize_messages: Vec<Value>,
    /// Local only. Never serialized into segment metadata or events.
    pub(crate) retry_input: Vec<u8>,
    /// Optional surgical handoff-only patch persisted into `runtime_work_tasks.metadata`
    /// inside the same Phase 2 SQLite IMMEDIATE transaction.
    pub(crate) task_metadata_patch: Option<HandoffTaskMetadataPatch>,
    pub(crate) now_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum HandoffCommitOutcome {
    Committed {
        segment: HandoffSegmentRecord,
        handoff_count: u64,
    },
    Replayed(HandoffSegmentRecord),
    IdempotencyConflict,
    SegmentConflict {
        actual_segment_id: Option<String>,
    },
    TaskRestricted(String),
    PendingInteraction,
}

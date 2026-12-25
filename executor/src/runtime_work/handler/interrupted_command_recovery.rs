// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Startup recovery of interrupted native Codex commands.
use super::*;
use crate::runtime_work::conversation_sessions::PENDING_ISSUE_START;

pub(in crate::runtime_work::handler) const INTERRUPTED_TURN: &str = "wegent_interrupted_turn";
pub(in crate::runtime_work::handler) const CONTINUATION_BINDING: &str =
    "interruptedContinuationBinding";

fn supports_native_recovery(turn: &SpawnTurnRequest) -> bool {
    is_codex_runtime(&turn.runtime)
        && turn.platform_command.is_none()
        && !turn.request.ephemeral
        && !turn.request.extra.contains_key(quota_recovery::MARKER)
}

/// Give ordinary native turns the same durable ownership as RPC commands.
/// The identity is internal and never substitutes for a caller's replay key.
pub(in crate::runtime_work::handler) fn bind_recovery_command(turn: &mut SpawnTurnRequest) {
    if !supports_native_recovery(turn)
        || turn.request.extra.contains_key("runtime_command_id")
        || !turn
            .request
            .extra
            .get("user_id")
            .and_then(Value::as_i64)
            .is_some_and(|id| id >= 0)
    {
        return;
    }
    let request = &mut turn.request;
    let id = uuid::Uuid::new_v4().to_string();
    request.extra.insert("runtime_command_id".into(), json!(id));
    request
        .extra
        .insert("runtime_command_input".into(), json!({"recoveryId":id}));
}

/// Resume owned native work ahead of follow-up messages in the same session.
pub(in crate::runtime_work::handler) fn restore_interrupted_turns(
    store: &RuntimeWorkStore,
    state: &mut turns::RuntimeTurnQueueState,
    device: &str,
) -> submitted_model::LegacyOwnerReplayIndex {
    if state.commands.is_empty() {
        return submitted_model::LegacyOwnerReplayIndex::new();
    }
    // Recovery and replay evidence must read the same loaded task projections.
    store.refresh_index_from_disk_if_changed();
    let mut legacy_replays = submitted_model::RestoredLegacyOwnerReplays::default();
    state.commands.retain(|_, command| {
        let task = &command.turn.local_task_id;
        let recoverable = command.state == CommandState::RecoveryRequired
            && !command.is_owner_abandoned()
            && supports_native_recovery(&command.turn)
            && !state.active_goal_turns.contains_key(task);
        if recoverable {
            let task = task.clone();
            if let Some(turn) = store
                .read_loaded_task(&task, |link| recover_turn(link, command))
                .flatten()
            {
                command.state = CommandState::Queued;
                state.queued_turns.push_front(turn);
            }
        }
        // The restored queue owns the continuation until dispatch. Internal
        // requests have no external receipt to retain or reconcile on demand.
        if is_recovery_only(&command.turn) {
            return false;
        }
        // Recovery may have supplied the native binding required by the projection.
        legacy_replays.record(store, command, device);
        true
    });
    legacy_replays.into_index()
}

fn recover_turn(link: &RuntimeTaskLink, command: &mut RuntimeCommand) -> Option<SpawnTurnRequest> {
    // A pending binding is durable evidence that the first input was never submitted.
    if command.native.is_none()
        && link.thread_id.is_none()
        && link.runtime_handle[PENDING_ISSUE_START] == command.id
        && link.runtime_handle["executionRequest"]["runtime_command_id"] == command.id
        && link.interaction_status.is_none()
        && !matches!(link.status.as_str(), "archived" | "cancelled" | "failed")
    {
        return Some(command.turn.clone());
    }

    let (thread, native_turn) = interrupted_native_binding(link, command)?;
    let mut turn = command.turn.clone();
    turn.prepare_native_continuation(thread.clone());
    turn.request.project_workspace_path =
        (!link.workspace_path.is_empty()).then(|| link.workspace_path.clone());
    turn.request.runtime_workspace_roots = link.runtime_workspace_roots.clone();
    for field in ["creation_branch", project_preparation::DEFERRED_ENVIRONMENT] {
        turn.request.extra.remove(field);
    }
    for field in super::multi_worktree::DEFERRED_WORKTREE_EXTRA_KEYS {
        turn.request.extra.remove(*field);
    }
    turn.request
        .extra
        .insert(INTERRUPTED_TURN.into(), json!(native_turn));
    command.native = Some((0, thread, native_turn));
    Some(turn)
}

pub(super) fn interrupted_native_binding(
    link: &RuntimeTaskLink,
    command: &RuntimeCommand,
) -> Option<(String, String)> {
    // The command receipt owns recovery even if a past preflight marked the task failed.
    if matches!(link.status.as_str(), "archived" | "cancelled")
        || link.interaction_status.is_some()
        || link.goal_status.as_deref() == Some("active")
        || link.runtime_handle["executionRequest"]["runtime_command_id"] != command.id
    {
        return None;
    }
    let thread = link.thread_id.as_ref()?;
    let continuation = &link.runtime_handle["executionRequest"][CONTINUATION_BINDING];
    let native_turn = continuation["turnId"]
        .as_str()
        .filter(|_| continuation["threadId"] == *thread)
        .or_else(|| {
            command.native.as_ref().and_then(|(_, bound_thread, turn)| {
                (bound_thread == thread).then_some(turn.as_str())
            })
        })
        .or_else(|| {
            link.runtime_handle["turnIdsBySubtask"][&command.turn.request.subtask_id].as_str()
        })?;
    Some((thread.clone(), native_turn.to_owned()))
}

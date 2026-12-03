// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Startup recovery of interrupted native Codex commands.
use super::*;

pub(in crate::runtime_work::handler) const INTERRUPTED_TURN: &str = "wegent_interrupted_turn";
pub(in crate::runtime_work::handler) const CONTINUATION_BINDING: &str =
    "interruptedContinuationBinding";

/// Resume owned native work ahead of follow-up messages in the same session.
pub(in crate::runtime_work::handler) fn restore_interrupted_turns(
    store: &RuntimeWorkStore,
    state: &mut turns::RuntimeTurnQueueState,
) {
    for command in state.commands.values_mut() {
        let task = &command.turn.local_task_id;
        if command.state != CommandState::RecoveryRequired
            || command.is_owner_abandoned()
            || !is_codex_runtime(&command.turn.runtime)
            || command.turn.platform_command.is_some()
            || command.turn.request.ephemeral
            || command
                .turn
                .request
                .extra
                .contains_key(quota_recovery::MARKER)
            || state.active_goal_turns.contains_key(task)
        {
            continue;
        }
        let Some((thread, native_turn, workspace, roots)) = store
            .read_task(task, |link| {
                let (thread, turn) = interrupted_native_binding(link, command)?;
                Some((
                    thread,
                    turn,
                    link.workspace_path.clone(),
                    link.runtime_workspace_roots.clone(),
                ))
            })
            .flatten()
        else {
            continue;
        };
        let mut turn = command.turn.clone();
        turn.prepare_native_continuation(thread.clone());
        turn.request.project_workspace_path = (!workspace.is_empty()).then_some(workspace);
        turn.request.runtime_workspace_roots = roots;
        for field in [
            "creation_branch",
            "deferred_worktree_source_path",
            project_preparation::DEFERRED_ENVIRONMENT,
        ] {
            turn.request.extra.remove(field);
        }
        turn.request
            .extra
            .insert(INTERRUPTED_TURN.into(), json!(native_turn));
        command.native = Some((0, thread, native_turn));
        command.state = CommandState::Queued;
        state.queued_turns.push_front(turn);
    }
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

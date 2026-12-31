// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{events::next_runtime_event_sequence, response::RuntimeTaskLink, util::now_ms};
use serde_json::json;
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NativeExecutionPhase {
    Queued,
    Starting,
    Running,
    Continuing,
    Recovering,
    Stopping,
    Idle,
}

/// Native thread notifications own execution state, independently of RPC lifetimes.
/// The version is a decimal string because the event sequence exceeds JS integer precision.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeExecutionState {
    pub revision: String,
    pub epoch: String,
    pub updated_at: i64,
    pub native_sequence: u64,
    #[serde(skip)]
    pub process_generation: Option<u64>,
    pub phase: NativeExecutionPhase,
    pub turn_id: Option<String>,
    pub latest_turn_id: Option<String>,
    pub outcome: Option<String>,
    pub execution_outcome: Option<String>,
    pub request_turn_id: Option<String>,
    pub continuation: bool,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub error: Option<String>,
}

impl NativeExecutionState {
    pub(crate) fn awaits_admission(&self) -> bool {
        self.phase == NativeExecutionPhase::Queued
            || (self.phase == NativeExecutionPhase::Recovering && self.process_generation.is_none())
    }
}

pub(crate) fn native_execution_state(link: &RuntimeTaskLink) -> Option<NativeExecutionState> {
    let state = link.execution_state.clone()?;
    (state.epoch == native_execution_epoch()).then_some(state)
}

pub(crate) fn native_execution_epoch() -> &'static str {
    static EPOCH: OnceLock<String> = OnceLock::new();
    EPOCH.get_or_init(|| next_runtime_event_sequence().to_string())
}

pub(crate) fn settle_native_execution(link: &mut RuntimeTaskLink, outcome: &str) {
    settle_native_execution_at(link, outcome, now_ms());
}

pub(crate) fn settle_native_execution_at(
    link: &mut RuntimeTaskLink,
    outcome: &str,
    completed_at: i64,
) {
    let Some(mut state) = native_execution_state(link) else {
        return;
    };
    state.revision = next_runtime_event_sequence().to_string();
    state.phase = NativeExecutionPhase::Idle;
    if state.turn_id.is_some() {
        state.outcome = Some(outcome.into());
    }
    state.turn_id = None;
    state.execution_outcome = Some(outcome.into());
    state.updated_at = completed_at;
    state.completed_at = Some(state.updated_at);
    if outcome == "cancelled" && link.interaction_status.as_deref() == Some("waitingForUserInput") {
        link.interaction_status = None;
    }
    project_native_execution(link, &state);
}

pub(crate) fn begin_native_request(link: &mut RuntimeTaskLink) {
    if link.runtime != "codex" {
        return;
    }
    let previous = native_execution_state(link);
    if previous
        .as_ref()
        .is_some_and(|state| state.phase != NativeExecutionPhase::Idle && !state.awaits_admission())
    {
        return;
    }
    let state = NativeExecutionState {
        revision: next_runtime_event_sequence().to_string(),
        epoch: native_execution_epoch().into(),
        updated_at: now_ms(),
        native_sequence: previous.as_ref().map_or(0, |state| state.native_sequence),
        process_generation: None,
        phase: NativeExecutionPhase::Starting,
        turn_id: None,
        latest_turn_id: previous.and_then(|state| state.latest_turn_id),
        outcome: None,
        execution_outcome: None,
        request_turn_id: None,
        continuation: false,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        error: None,
    };
    project_native_execution(link, &state);
}

pub(crate) fn queue_native_execution(
    link: &mut RuntimeTaskLink,
    position: usize,
    recovering: bool,
) {
    let phase = if recovering {
        NativeExecutionPhase::Recovering
    } else {
        NativeExecutionPhase::Queued
    };
    if native_execution_state(link)
        .is_some_and(|state| state.phase != NativeExecutionPhase::Idle && !state.awaits_admission())
    {
        return;
    }
    if link
        .execution_state
        .as_ref()
        .is_some_and(|state| state.phase == phase)
        && link.runtime_handle["queuePosition"].as_u64() == Some(position as u64 + 1)
    {
        return;
    }
    if native_execution_state(link).is_none() {
        begin_native_request(link);
    }
    let Some(mut state) = native_execution_state(link) else {
        return;
    };
    state.revision = next_runtime_event_sequence().to_string();
    state.phase = phase;
    state.process_generation = None;
    state.execution_outcome = None;
    state.request_turn_id = None;
    state.continuation = false;
    state.updated_at = now_ms();
    link.runtime_handle["queuePosition"] = json!(position + 1);
    project_native_execution(link, &state);
}

pub(crate) fn project_native_execution(link: &mut RuntimeTaskLink, state: &NativeExecutionState) {
    if link.status == "archived" {
        return;
    }
    link.execution_state = Some(state.clone());
    if let Some(turn_id) = &state.latest_turn_id {
        link.runtime_handle["lastTurnId"] = json!(turn_id);
        if let Some(outcome) = state.outcome.as_deref() {
            super::store::issue_publications::settle_turn(
                link,
                turn_id,
                outcome,
                state.native_sequence,
            );
        }
    }
    let queued = state.awaits_admission();
    if !queued {
        if let Some(handle) = link.runtime_handle.as_object_mut() {
            handle.remove("queuePosition");
            if state.phase != NativeExecutionPhase::Idle {
                handle.remove("quotaWait");
            }
        }
    }
    link.running = state.phase != NativeExecutionPhase::Idle && !queued;
    link.status = if queued {
        "queued"
    } else if link.running {
        "running"
    } else {
        match state
            .execution_outcome
            .as_deref()
            .or(state.outcome.as_deref())
        {
            Some("failed") => "failed",
            Some("cancelled") => "cancelled",
            _ => "done",
        }
    }
    .to_owned();
    link.thread_status = if link.running { "active" } else { "idle" }.into();
    link.turn_status = Some(
        if state.turn_id.is_some() {
            "inProgress"
        } else {
            match state.outcome.as_deref() {
                Some("failed") => "failed",
                Some("cancelled") => "interrupted",
                _ => "completed",
            }
        }
        .into(),
    );
    link.updated_at = link.updated_at.max(state.updated_at);
    link.completed_at = (state.phase == NativeExecutionPhase::Idle).then_some(state.updated_at);
    if link.runtime_handle["origin"]["dispatchRole"] == "manager" {
        record_manager_continuation(link, state);
    }
    let pipeline = &link.runtime_handle["personalPipeline"];
    if link.status == "done"
        && pipeline["stage"].as_u64().is_some_and(|stage| {
            pipeline["members"].get(stage as usize + 1).is_some()
                || pipeline["count"]
                    .as_u64()
                    .is_some_and(|count| stage + 1 < count)
        })
        && matches!(
            pipeline["phase"].as_str(),
            Some("active" | "dispatching" | "ready" | "confirmation")
        )
    {
        link.status = "running".into();
        link.completed_at = None;
    }
}

// The opening turn and the last turn can differ for a single goal request.
// Keep only this binding alongside the existing terminal task snapshot.
fn record_manager_continuation(link: &mut RuntimeTaskLink, state: &NativeExecutionState) {
    let handle = &mut link.runtime_handle;
    if let Some(fields) = handle.as_object_mut() {
        fields.remove("managerContinuation");
    }
    let (Some(request), Some(opening), Some(latest), Some(completed)) = (
        handle["lastRequestTurnId"].as_str(),
        state.request_turn_id.as_deref(),
        state.latest_turn_id.as_deref(),
        link.completed_at,
    ) else {
        return;
    };
    if opening != latest
        && state.turn_id.is_none()
        && matches!(
            state.execution_outcome.as_deref(),
            Some("succeeded" | "completed" | "failed" | "cancelled")
        )
        && handle["turnIdsBySubtask"][request] == opening
    {
        let receipt = json!({"request":request,"opening":opening,"latest":latest,"completedAt":completed,"status":link.status});
        handle["managerContinuation"] = receipt;
    }
}

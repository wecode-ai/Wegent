// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Incremental filesystem observer projecting Antigravity subagents and Swarm workers
//! into Wework's standard `type: "subagent"` response blocks.

#[path = "subagent_observer/core.rs"]
mod core;
#[path = "subagent_observer/parsing.rs"]
mod parsing;

#[cfg(test)]
#[path = "subagent_observer/tests.rs"]
mod tests;
#[cfg(test)]
#[path = "subagent_observer/tests_regressions.rs"]
mod tests_regressions;

use std::{
    collections::BTreeSet,
    path::PathBuf,
    time::{Duration, Instant},
};

use serde_json::Value;
use tokio::{
    sync::{mpsc, oneshot, Notify},
    task::JoinHandle,
};
use wegent_acp_harness::Launch;

use crate::{
    emitter::ResponsesEventBuilder,
    runner::{EventSink, ExecutionOutcome},
};

use super::super::claude_turns::ShellRuntimeEventSink;
use core::ObserverCore;
use parsing::{is_safe_id, truncate_utf8, MAX_CHILD_TEXT_BYTES};

const POLL_INTERVAL: Duration = Duration::from_millis(300);
const MIN_NUDGE_INTERVAL: Duration = Duration::from_millis(75);
const COMMAND_CHANNEL_CAPACITY: usize = 256;
const FINISH_TIMEOUT_COMPLETED: Duration = Duration::from_secs(2);
const FINISH_TIMEOUT_CANCELLED: Duration = Duration::from_secs(1);
const EMIT_YIELD_BATCH: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::runtime_work::handler) enum TerminalOutcome {
    Completed,
    Cancelled,
    Failed,
}

impl TerminalOutcome {
    pub(in crate::runtime_work::handler) fn from_execution(outcome: &ExecutionOutcome) -> Self {
        match outcome {
            ExecutionOutcome::Completed { .. } => Self::Completed,
            ExecutionOutcome::Cancelled { .. } => Self::Cancelled,
            _ => Self::Failed,
        }
    }
}

pub(super) enum CoordinationHint {
    Subagent {
        role: Option<String>,
        prompt: String,
    },
    SwarmAdd {
        name: String,
        brief: Option<String>,
        tasks: Vec<Option<String>>,
        count: u64,
    },
    SendMessage {
        recipient: String,
    },
}

/// Resolve `<gemini_dir>/<app_data_dir>/brain` from an Antigravity `Launch`.
pub(in crate::runtime_work::handler) fn brain_root_from_launch(launch: &Launch) -> Option<PathBuf> {
    if !launch.is_antigravity() {
        return None;
    }
    let gemini_dir = flag_value(&launch.args, "--gemini-dir")
        .or_else(|| launch.env.get("GEMINI_HOME").map(String::as_str))?;
    if gemini_dir.trim().is_empty() {
        return None;
    }
    let app_data_dir = flag_value(&launch.args, "--app-data-dir").unwrap_or("antigravity-acp");
    Some(PathBuf::from(gemini_dir).join(app_data_dir).join("brain"))
}

fn flag_value<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == flag {
            return iter.next().map(String::as_str);
        }
        if let Some(rest) = arg.strip_prefix(flag).and_then(|s| s.strip_prefix('=')) {
            return Some(rest);
        }
    }
    None
}

/// Identify Antigravity subagent / swarm coordination tools that should activate
/// the observer and stay hidden from the main timeline tool list.
pub(in crate::runtime_work::handler) fn coordination_tool_name(
    update: &Value,
) -> Option<&'static str> {
    let candidates = [
        update.get("name").and_then(Value::as_str),
        update.pointer("/_meta/toolName").and_then(Value::as_str),
        update.pointer("/_meta/tool_name").and_then(Value::as_str),
        update.get("title").and_then(Value::as_str),
    ];
    for raw in candidates.into_iter().flatten() {
        if let Some(matched) = match_coordination_name(raw) {
            return Some(matched);
        }
    }
    let input = update.get("rawInput").and_then(Value::as_object)?;
    if input.contains_key("TypeName") && input.contains_key("Role") && input.contains_key("Prompt")
    {
        return Some("invoke_subagent");
    }
    None
}

fn match_coordination_name(raw: &str) -> Option<&'static str> {
    let prefix = raw
        .trim()
        .split([':', '(', '\n'])
        .next()
        .unwrap_or_default()
        .trim();
    if !prefix.is_ascii() {
        return None;
    }
    let trimmed = if prefix.len() > 4 && prefix.as_bytes()[..4].eq_ignore_ascii_case(b"run ") {
        prefix[4..].trim_start()
    } else if prefix.len() > 8 && prefix.as_bytes()[..8].eq_ignore_ascii_case(b"running ") {
        prefix[8..].trim_start()
    } else {
        prefix
    };
    if trimmed.is_empty() || trimmed.len() > 16 {
        return None;
    }
    let mut buf = [0u8; 16];
    for (dst, &byte) in buf.iter_mut().zip(trimmed.as_bytes()) {
        *dst = match byte {
            b'-' | b' ' => b'_',
            other => other.to_ascii_lowercase(),
        };
    }
    match &buf[..trimmed.len()] {
        b"invoke_subagent" => Some("invoke_subagent"),
        b"swarm" => Some("swarm"),
        b"swarm_wait" => Some("swarm_wait"),
        b"read_board" => Some("read_board"),
        b"post_message" => Some("post_message"),
        b"manage_subagents" => Some("manage_subagents"),
        b"send_message" => Some("send_message"),
        _ => None,
    }
}

pub(super) fn extract_coordination_hint(
    tool_name: &str,
    raw_input: &Value,
) -> Option<CoordinationHint> {
    match tool_name {
        "invoke_subagent" => {
            let prompt = raw_input
                .get("Prompt")
                .or_else(|| raw_input.get("prompt"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf8(value, MAX_CHILD_TEXT_BYTES))?;
            let role = raw_input
                .get("Role")
                .or_else(|| raw_input.get("role"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf8(value, 256));
            Some(CoordinationHint::Subagent { role, prompt })
        }
        "swarm" => {
            if raw_input.get("action").and_then(Value::as_str) != Some("add") {
                return None;
            }
            let name = raw_input
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf8(value, 128))?;
            let brief = raw_input
                .get("brief")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf8(value, MAX_CHILD_TEXT_BYTES));
            let tasks = raw_input
                .get("tasks")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .take(64)
                        .map(|item| {
                            item.as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(|s| truncate_utf8(s, MAX_CHILD_TEXT_BYTES))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let count = raw_input.get("n").and_then(Value::as_u64).unwrap_or(1);
            Some(CoordinationHint::SwarmAdd {
                name,
                brief,
                tasks,
                count,
            })
        }
        "send_message" => raw_input
            .get("Recipient")
            .or_else(|| raw_input.get("recipient"))
            .and_then(Value::as_str)
            .filter(|id| is_safe_id(id))
            .map(|recipient| CoordinationHint::SendMessage {
                recipient: recipient.to_owned(),
            }),
        _ => None,
    }
}

struct ActiveObserver {
    hints: mpsc::Sender<CoordinationHint>,
    shutdown: Option<oneshot::Sender<TerminalOutcome>>,
    nudge: std::sync::Arc<Notify>,
    task: JoinHandle<()>,
}

/// On-demand Antigravity subagent and Swarm observer attached to one ACP turn.
///
/// Spawns no background task, clones no `ExecutionRequest`, and touches no
/// filesystem paths until the turn observes a subagent or Swarm coordination tool.
pub(in crate::runtime_work::handler) struct SubagentObserver {
    target: Option<(PathBuf, String)>,
    suppressed_tool_calls: BTreeSet<String>,
    recorded_hint_calls: BTreeSet<String>,
    active: Option<ActiveObserver>,
    last_event_was_chunk: bool,
}

impl SubagentObserver {
    pub(in crate::runtime_work::handler) fn new(
        brain_root: Option<PathBuf>,
        session_id: &str,
    ) -> Self {
        let target = brain_root
            .filter(|_| is_safe_id(session_id))
            .map(|brain_root| (brain_root, session_id.to_owned()));
        Self {
            target,
            suppressed_tool_calls: BTreeSet::new(),
            recorded_hint_calls: BTreeSet::new(),
            active: None,
            last_event_was_chunk: false,
        }
    }

    /// Inspect an ACP `session/update` payload. Returns `true` when the update
    /// belongs to a suppressed coordination tool call and should be hidden from
    /// the main timeline.
    pub(in crate::runtime_work::handler) fn handle_acp_update(
        &mut self,
        update: &Value,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) -> bool {
        if self.target.is_none() && self.active.is_none() {
            return false;
        }
        match update["sessionUpdate"].as_str() {
            Some("tool_call" | "tool_call_update") => {
                self.last_event_was_chunk = false;
                self.handle_tool_update(update, builder, sink)
            }
            Some("agent_message_chunk" | "agent_thought_chunk") => {
                // Nudge once on the transition back to model output (e.g. right
                // after a background subagent wakes up the parent session).
                if !self.last_event_was_chunk {
                    self.last_event_was_chunk = true;
                    self.nudge();
                }
                false
            }
            _ => {
                self.last_event_was_chunk = false;
                false
            }
        }
    }

    fn handle_tool_update(
        &mut self,
        update: &Value,
        builder: &ResponsesEventBuilder,
        sink: &ShellRuntimeEventSink,
    ) -> bool {
        let Some(call_id) = update["toolCallId"].as_str() else {
            return false;
        };
        let detected = coordination_tool_name(update);
        let suppressed = if detected.is_some() {
            self.suppressed_tool_calls.insert(call_id.to_owned());
            true
        } else {
            self.suppressed_tool_calls.contains(call_id)
        };
        if !suppressed {
            self.nudge();
            return false;
        }
        self.activate(builder, sink);
        let mut sent_hint = false;
        if let Some(tool_name) = detected {
            if !self.recorded_hint_calls.contains(call_id) {
                if let Some(raw_input) = update.get("rawInput").filter(|v| !v.is_null()) {
                    if let Some(hint) = extract_coordination_hint(tool_name, raw_input) {
                        if let Some(active) = &self.active {
                            if active.hints.try_send(hint).is_ok() {
                                self.recorded_hint_calls.insert(call_id.to_owned());
                                sent_hint = true;
                            }
                        }
                    }
                }
            }
        }
        if !sent_hint {
            self.nudge();
        }
        true
    }

    fn activate(&mut self, builder: &ResponsesEventBuilder, sink: &ShellRuntimeEventSink) {
        if self.active.is_some() {
            return;
        }
        let Some((brain_root, session_id)) = self.target.take() else {
            return;
        };
        let (hints, hints_rx) = mpsc::channel(COMMAND_CHANNEL_CAPACITY);
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let nudge = std::sync::Arc::new(Notify::new());
        let task = tokio::spawn(run_observer_loop(
            brain_root,
            session_id,
            builder.clone(),
            sink.clone(),
            hints_rx,
            shutdown_rx,
            nudge.clone(),
        ));
        self.active = Some(ActiveObserver {
            hints,
            shutdown: Some(shutdown_tx),
            nudge,
            task,
        });
    }

    fn nudge(&self) {
        if let Some(active) = &self.active {
            active.nudge.notify_one();
        }
    }

    /// Perform one final flush (unless cancelled), settle remaining streaming
    /// subagent blocks, and stop the background observer task within a bounded timeout.
    pub(in crate::runtime_work::handler) async fn finish(
        mut self,
        outcome: &ExecutionOutcome,
        sink: &ShellRuntimeEventSink,
    ) {
        let Some(mut active) = self.active.take() else {
            return;
        };
        let terminal = TerminalOutcome::from_execution(outcome);
        let timeout = if terminal == TerminalOutcome::Cancelled {
            FINISH_TIMEOUT_CANCELLED
        } else {
            FINISH_TIMEOUT_COMPLETED
        };
        if let Some(shutdown) = active.shutdown.take() {
            let _ = shutdown.send(terminal);
        }
        active.nudge.notify_one();
        if tokio::time::timeout(timeout, &mut active.task)
            .await
            .is_err()
        {
            active.task.abort();
            let _ = tokio::time::timeout(Duration::from_millis(250), &mut active.task).await;
        }
        // Converge any blocks whose normal updates were dropped by `stop_requested`
        // or whose background observer timed out before completing settlement.
        sink.settle_unsettled_subagent_blocks(outcome);
    }
}

impl Drop for SubagentObserver {
    fn drop(&mut self) {
        if let Some(active) = self.active.take() {
            active.task.abort();
        }
    }
}

async fn emit_events_yielded(
    events: Vec<crate::emitter::EventEnvelope>,
    sink: &ShellRuntimeEventSink,
    terminal: bool,
) {
    for (index, event) in events.into_iter().enumerate() {
        if terminal {
            sink.send_terminal_block_event(event);
        } else {
            let _ = sink.send(event).await;
        }
        if index % EMIT_YIELD_BATCH == EMIT_YIELD_BATCH - 1 {
            tokio::task::yield_now().await;
        }
    }
}

async fn finish_observer_core(
    mut core: ObserverCore,
    terminal: TerminalOutcome,
    sink: &ShellRuntimeEventSink,
) {
    let (flushed, settled) = tokio::task::spawn_blocking(move || {
        let flushed = if terminal == TerminalOutcome::Cancelled {
            Vec::new()
        } else {
            core.poll(true)
        };
        let settled = core.settle(terminal);
        (flushed, settled)
    })
    .await
    .unwrap_or_default();
    emit_events_yielded(flushed, sink, false).await;
    emit_events_yielded(settled, sink, true).await;
}

fn drain_hints(hints: &mut mpsc::Receiver<CoordinationHint>, core: &mut Option<ObserverCore>) {
    while let Ok(hint) = hints.try_recv() {
        if let Some(core) = core.as_mut() {
            core.record_hint(hint);
        }
    }
}

async fn run_observer_loop(
    brain_root: PathBuf,
    session_id: String,
    builder: ResponsesEventBuilder,
    sink: ShellRuntimeEventSink,
    mut hints: mpsc::Receiver<CoordinationHint>,
    mut shutdown: oneshot::Receiver<TerminalOutcome>,
    nudge: std::sync::Arc<Notify>,
) {
    let mut core = Some(ObserverCore::new(brain_root, session_id, builder));
    let mut tick = tokio::time::interval(POLL_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // Consume the immediate first tick so activation performs a single initial poll.
    tick.tick().await;
    let mut last_poll = Instant::now() - MIN_NUDGE_INTERVAL;

    loop {
        drain_hints(&mut hints, &mut core);
        match shutdown.try_recv() {
            Ok(terminal) => {
                if let Some(owned) = core.take() {
                    finish_observer_core(owned, terminal, &sink).await;
                }
                return;
            }
            Err(oneshot::error::TryRecvError::Closed) => return,
            Err(oneshot::error::TryRecvError::Empty) => {}
        }
        if let Some(mut owned) = core.take() {
            last_poll = Instant::now();
            let result = tokio::task::spawn_blocking(move || {
                let events = owned.poll(false);
                (owned, events)
            })
            .await;
            match result {
                Ok((returned, events)) => {
                    core = Some(returned);
                    emit_events_yielded(events, &sink, false).await;
                }
                Err(_) => return,
            }
        }
        tokio::select! {
            biased;
            result = &mut shutdown => {
                if let Ok(terminal) = result {
                    drain_hints(&mut hints, &mut core);
                    if let Some(owned) = core.take() {
                        finish_observer_core(owned, terminal, &sink).await;
                    }
                }
                return;
            }
            hint = hints.recv() => {
                match hint {
                    Some(hint) => {
                        if let Some(core) = core.as_mut() {
                            core.record_hint(hint);
                        }
                    }
                    None => return,
                }
            }
            _ = tick.tick() => {}
            _ = nudge.notified() => {
                if let Some(remaining) = MIN_NUDGE_INTERVAL.checked_sub(last_poll.elapsed()) {
                    tokio::select! {
                        biased;
                        result = &mut shutdown => {
                            if let Ok(terminal) = result {
                                drain_hints(&mut hints, &mut core);
                                if let Some(owned) = core.take() {
                                    finish_observer_core(owned, terminal, &sink).await;
                                }
                            }
                            return;
                        }
                        hint = hints.recv() => {
                            match hint {
                                Some(hint) => {
                                    if let Some(core) = core.as_mut() {
                                        core.record_hint(hint);
                                    }
                                }
                                None => return,
                            }
                        }
                        _ = tokio::time::sleep(remaining) => {}
                    }
                }
            }
        }
    }
}

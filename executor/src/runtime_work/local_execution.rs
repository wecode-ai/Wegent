// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::response::RuntimeTaskLink;
use serde::{Deserialize, Serialize};

/// Local transcripts and their outcomes are durable facts, unlike process liveness.
#[derive(Clone, Deserialize, Serialize)]
pub(super) struct PersistedLocalExecution {
    status: String,
    turn_status: Option<String>,
    completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
}

impl PersistedLocalExecution {
    pub(super) fn from_runtime(task: &RuntimeTaskLink) -> Option<Self> {
        Self::from_runtime_with_latest_message(
            task,
            task.runtime_handle["messages"]
                .as_array()
                .and_then(|messages| messages.last()),
        )
    }

    pub(super) fn from_runtime_with_latest_message(
        task: &RuntimeTaskLink,
        latest_message: Option<&serde_json::Value>,
    ) -> Option<Self> {
        if task.runtime == "codex" {
            // Persist a completed turn's fact, never native process liveness.
            if task.running
                || !matches!(task.status.as_str(), "done" | "failed" | "cancelled")
                || task.completed_at.is_none()
            {
                return None;
            }
            return Some(Self {
                status: task.status.clone(),
                turn_status: task.turn_status.clone(),
                completed_at: task.completed_at,
                turn_id: match task.runtime_handle["lastTurnId"].as_str() {
                    Some(id) => Some(id.to_owned()),
                    None if cancelled_manager(task, &task.status, task.completed_at) => None,
                    None if task.status == "failed" && is_failed_start(task, task.completed_at) => {
                        None
                    }
                    None => return None,
                },
            });
        }
        if !matches!(task.runtime.as_str(), "claude_code" | "acp") {
            return None;
        }
        let manager = task.runtime_handle["origin"]["dispatchRole"] == "manager";
        let turn = task.runtime_handle["lastTurnId"]
            .as_str()
            .filter(|id| !id.is_empty());
        // Completion and its message must survive even if the process exits before
        // the separate in-memory execution control has been released.
        // An ACP preparation failure has no new assistant message. The last
        // message still belongs to the preceding, successfully completed turn.
        let failed_before_launch = task.runtime == "acp"
            && task.status == "failed"
            && !task.running
            && task.completed_at.is_some()
            && task.runtime_handle["startupFailure"]["failedAt"].as_i64() == task.completed_at;
        if !failed_before_launch {
            if let Some(receipt) = latest_message.and_then(|message| {
                Self::terminal_message(
                    message,
                    if manager { Some(turn?) } else { None },
                    task.completed_at,
                )
            }) {
                return Some(receipt);
            }
        }
        let running = manager && task.running;
        Some(Self {
            status: if running {
                "running".into()
            } else {
                task.status.clone()
            },
            turn_status: task.turn_status.clone(),
            completed_at: if running { None } else { task.completed_at },
            turn_id: if manager {
                turn.map(str::to_owned)
            } else {
                None
            },
        })
    }

    fn terminal_message(
        message: &serde_json::Value,
        turn: Option<&str>,
        completed_at: Option<i64>,
    ) -> Option<Self> {
        let status = message["status"].as_str()?;
        let timestamp = message["completedAt"].as_i64();
        if message["role"] != "assistant"
            || !matches!(status, "done" | "failed" | "cancelled")
            || turn.is_some_and(|id| message["turnId"] != id || timestamp.is_none())
        {
            return None;
        }
        Some(Self {
            status: status.into(),
            turn_status: Some(
                if status == "done" {
                    "completed"
                } else {
                    status
                }
                .into(),
            ),
            completed_at: timestamp.or(completed_at),
            turn_id: turn.map(str::to_owned),
        })
    }

    pub(super) fn restore(mut self, task: &mut RuntimeTaskLink) {
        if task.status == "archived" {
            return;
        }
        if task.runtime == "codex" {
            if !matches!(self.status.as_str(), "done" | "failed" | "cancelled")
                || self.completed_at.is_none()
                || task.running
                || task.execution_state.is_some()
                || self.turn_id.as_deref() != task.runtime_handle["lastTurnId"].as_str()
                || (self.turn_id.is_none()
                    && !cancelled_manager(task, &self.status, self.completed_at)
                    && (self.status != "failed" || !is_failed_start(task, self.completed_at)))
            {
                return;
            }
            task.status = self.status;
            task.turn_status = self.turn_status;
            task.completed_at = self.completed_at;
            task.thread_status =
                if task.status == "failed" && self.turn_id.is_none() && task.thread_id.is_none() {
                    "failed"
                } else {
                    "idle"
                }
                .into();
            return;
        }
        if !matches!(task.runtime.as_str(), "claude_code" | "acp") {
            return;
        }
        if task.runtime_handle["origin"]["dispatchRole"] == "manager" {
            if task.running {
                return;
            }
            let turn = task.runtime_handle["lastTurnId"]
                .as_str()
                .filter(|id| !id.is_empty());
            // Older snapshots need independent evidence from the committed reply.
            if self.turn_id.is_none() {
                if let Some(receipt) = turn.and_then(|id| {
                    Self::terminal_message(
                        task.runtime_handle["messages"].as_array()?.last()?,
                        Some(id),
                        None,
                    )
                }) {
                    self = receipt;
                }
            }
            // A dispatch can be stopped before its first provider turn is admitted.
            let stopped_before_turn =
                turn.is_none() && cancelled_manager(task, &self.status, self.completed_at);
            if (turn.is_none() && !stopped_before_turn) || self.turn_id.as_deref() != turn {
                task.status = "interrupted".into();
                task.turn_status = None;
                task.completed_at = None;
                return;
            }
        }
        // A saved process state is never evidence that a process survived restart.
        let interrupted = matches!(self.status.as_str(), "running" | "starting");
        task.status = if interrupted {
            "interrupted".to_owned()
        } else {
            self.status
        };
        task.turn_status = if interrupted {
            Some("interrupted".to_owned())
        } else {
            self.turn_status
        };
        task.completed_at = self.completed_at;
    }
}

fn cancelled_manager(task: &RuntimeTaskLink, status: &str, completed_at: Option<i64>) -> bool {
    status == "cancelled"
        && completed_at.is_some()
        && task.runtime_handle["origin"]["dispatchRole"] == "manager"
        && task.runtime_handle["collaborationDispatchStopped"]
            .as_str()
            .is_some_and(|dispatch| {
                !dispatch.is_empty() && task.runtime_handle["origin"]["dispatchId"] == dispatch
            })
}

fn is_failed_start(task: &RuntimeTaskLink, completed_at: Option<i64>) -> bool {
    task.runtime_handle["lastTurnId"].is_null()
        && task.runtime_handle["startupFailure"]["failedAt"].as_i64() == completed_at
        && completed_at.is_some()
}

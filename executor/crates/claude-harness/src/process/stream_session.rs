// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::task::AbortHandle;

use crate::{
    agent_session,
    protocol::{AgentKind, ExecutionRequest},
};

/// Preserve the task/Bot binding before cancellation can discard process output.
#[derive(Clone)]
pub(super) struct SessionRecorder {
    target: Arc<Mutex<Option<SessionTarget>>>,
}

#[derive(Clone)]
enum SessionTarget {
    Ordinary(Box<ExecutionRequest>),
    Protected(Arc<Mutex<Option<String>>>),
}

impl SessionRecorder {
    pub(super) fn new(request: &ExecutionRequest) -> Self {
        let request =
            (request.resolved_agent_kind() == AgentKind::ClaudeCode).then(|| ExecutionRequest {
                task_id: request.task_id.clone(),
                bot: request.bot.clone(),
                ..ExecutionRequest::default()
            });
        Self {
            target: Arc::new(Mutex::new(
                request.map(Box::new).map(SessionTarget::Ordinary),
            )),
        }
    }

    pub(super) fn protected(observed: Arc<Mutex<Option<String>>>) -> Self {
        Self {
            target: Arc::new(Mutex::new(Some(SessionTarget::Protected(observed)))),
        }
    }

    /// Retries have independent reader lifetimes within the same execution.
    pub(super) fn for_reader(&self) -> Self {
        Self {
            target: Arc::new(Mutex::new(self.target.lock().unwrap().clone())),
        }
    }

    pub(super) fn observe(&self, value: &Value) {
        if value["type"] != "system"
            || value["subtype"] != "init"
            || !value["parent_tool_use_id"].is_null()
        {
            return;
        }
        let Some(id) = value["session_id"].as_str().filter(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        }) else {
            return;
        };
        // Cancellation takes this same lock before releasing the parent task.
        // An old reader can never finish a write after its parent has stopped.
        match self.target.lock().unwrap().as_ref() {
            Some(SessionTarget::Ordinary(request)) => agent_session::save_session_id(request, id),
            Some(SessionTarget::Protected(observed))
                if super::protected_claude::valid_session(id) =>
            {
                observed
                    .lock()
                    .unwrap()
                    .get_or_insert_with(|| id.to_owned());
            }
            _ => {}
        }
    }

    fn stop(&self) {
        let _ = self.target.lock().unwrap().take();
    }
}

pub(super) struct ReaderGuard {
    reader: AbortHandle,
    session: SessionRecorder,
}

impl ReaderGuard {
    pub(super) fn new(reader: AbortHandle, session: SessionRecorder) -> Self {
        Self { reader, session }
    }
}

impl Drop for ReaderGuard {
    fn drop(&mut self) {
        self.session.stop();
        self.reader.abort();
    }
}

#[cfg(test)]
#[path = "stream_session_tests.rs"]
mod tests;

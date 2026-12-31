// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::plugin_account_auth::broker::chat::{self, ShellKey};

/// Native work can outlive the local request that originally admitted it.
#[derive(Default)]
pub(super) struct CodexNativeActivity {
    loaded_threads: HashSet<String>,
    chat_shells: HashMap<String, ChatShell>,
    turns: HashMap<String, HashSet<String>>,
    settled_turns: HashMap<String, HashSet<String>>,
    goals: HashMap<String, GoalActivity>,
    models: HashMap<String, (Option<String>, Option<String>)>,
}

// Observe native events before fan-out. A Goal can run even before the
// resume response arrives. Exposure is sticky until this thread unloads.
enum ChatShell {
    Waiting(Arc<ShellKey>),
    Running(Arc<ShellKey>, String),
    Unused(Arc<ShellKey>),
    Exposed,
}

impl ChatShell {
    fn observe(&mut self, method: &str, params: &Value) {
        match (&*self, method) {
            (Self::Waiting(key), "turn/started") => {
                if let Some(id) = turn_start_response_id(params) {
                    *self = Self::Running(key.clone(), id);
                    return;
                }
            }
            // MCP servers use their own process environment, not the native
            // shell policy. Unknown tools may fork a child, even without a
            // broker request, so only accept known non-shell items.
            (Self::Running(_, id), "item/started" | "item/completed")
                if params["turnId"].as_str() == Some(id)
                    && matches!(
                        params["item"]["type"].as_str(),
                        Some("userMessage" | "agentMessage" | "reasoning" | "plan" | "mcpToolCall")
                    ) =>
            {
                return
            }
            (Self::Running(key, id), "turn/completed")
                if params["turn"]["id"].as_str() == Some(id)
                    && params["turn"]["status"] == "completed" =>
            {
                *self = Self::Unused(key.clone());
                return;
            }
            _ => {}
        }
        *self = Self::Exposed;
    }
}

impl CodexAppServerClient {
    pub(super) async fn bind_chat_shell(
        &self,
        request: &ExecutionRequest,
        config: &mut Map<String, Value>,
        resume_id: Option<&str>,
    ) -> Option<Arc<ShellKey>> {
        const RUNTIME: &str = "shell_environment_policy.set.WEGENT_TURN_BROKER_TOKEN";
        const BUSINESS: &str = "shell_environment_policy.set.WEGENT_PLUGIN_AUTH_BROKER_TOKEN";
        let runtime = config
            .get(RUNTIME)
            .and_then(Value::as_str)
            .map(String::from);
        let mut empty = String::new();
        let bearer = match config.get_mut(BUSINESS) {
            Some(Value::String(value)) => value,
            _ if runtime.is_some() => &mut empty,
            _ => return None,
        };
        let unused = if let Some(id) = resume_id {
            let state = self.state.lock().await;
            let process = state.process.as_ref()?;
            let mut activity = process
                .notifications
                .native_activity
                .lock()
                .expect("native activity");
            activity.take_unused_shell(id)
        } else {
            None
        };
        let key = chat::bind_thread(
            crate::agents::task_identity::effective_local_task_id(request),
            bearer,
            runtime.as_deref(),
            unused,
        )?;
        if runtime.is_some() {
            config.insert(RUNTIME.into(), Value::String(key.runtime_key.clone()));
        }
        Some(key)
    }
}

pub(super) fn model_identity(response: &Value) -> (Option<String>, Option<String>) {
    let field = |object: &Value, name: &str| {
        object
            .get(name)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    (
        field(response, "model").or_else(|| field(&response["thread"], "model")),
        field(response, "modelProvider").or_else(|| field(&response["thread"], "modelProvider")),
    )
}

impl CodexLaunchConfig {
    pub(super) fn resolve_turn_model(
        &mut self,
        process: Option<&CodexAppServerProcess>,
        thread_id: &str,
        response_model: Option<(Option<String>, Option<String>)>,
    ) -> (Option<String>, Option<String>) {
        let identity = match (response_model, process) {
            (Some(model), _) => model,
            (None, Some(process)) => process
                .notifications
                .native_activity
                .lock()
                .expect("native model registry lock")
                .model_identity(thread_id),
            (None, None) => (None, None),
        };
        let model = reporting_model_identity(
            identity,
            self.thread_model.take(),
            self.inference_model_provider.as_deref(),
        );
        self.thread_model = model.0.clone();
        self.plugins.model_supports_hosted_tools = process
            .zip(model.0.as_deref())
            .is_some_and(|(process, model)| process.child.supports_hosted_tools(model));
        model
    }
}

pub(super) fn reporting_model_identity(
    mut identity: (Option<String>, Option<String>),
    turn_model: Option<String>,
    inference_provider: Option<&str>,
) -> (Option<String>, Option<String>) {
    // turn/start overrides the loaded thread's model, including on direct reuse.
    if let Some(model) = turn_model {
        identity.0 = Some(model);
    }
    if identity
        .1
        .as_deref()
        .is_some_and(is_internal_codex_provider)
    {
        identity.1 = inference_provider.map(str::to_owned);
    }
    identity
}

struct GoalResponse {
    request_id: u64,
    active: bool,
}

#[derive(Default)]
struct GoalActivity {
    // Native updates invalidate responses registered against an earlier observation.
    observation: u64,
    response: Option<GoalResponse>,
    // Persisted Goal configuration alone does not establish execution in this process.
    active: bool,
    // Successful turns retain continuation eligibility until a Goal or turn terminal ends it.
    native_work: bool,
}

impl GoalActivity {
    fn is_busy(&self) -> bool {
        self.active && self.native_work
    }

    fn observe_native(&mut self, active: bool, loaded: bool) -> bool {
        let was_busy = self.is_busy();
        self.observation += 1;
        self.response = None;
        self.active = active;
        self.native_work = active && loaded;
        was_busy != self.is_busy()
    }

    fn observe_response(
        &mut self,
        response: GoalResponse,
        observation: u64,
        starts_work: bool,
        turn_running: bool,
    ) -> bool {
        if self.observation != observation {
            return false;
        }
        let active = response.active;
        if let Some(last) = &self.response {
            if response.request_id < last.request_id {
                // A newer active read can confirm a pending set without starting work itself.
                if !(starts_work && response.active && last.active) {
                    return false;
                }
            } else {
                self.response = Some(response);
            }
        } else {
            self.response = Some(response);
        }
        let was_busy = self.is_busy();
        self.active = active;
        self.native_work = active && (self.native_work || starts_work || turn_running);
        was_busy != self.is_busy()
    }
}

impl CodexNativeActivity {
    fn chat_shell_idle(&self, thread_id: &str) -> bool {
        !self.has_active_turn(thread_id) && !self.goals.get(thread_id).is_some_and(|g| g.active)
    }

    fn take_unused_shell(&mut self, thread_id: &str) -> Option<Arc<ShellKey>> {
        if !self.chat_shell_idle(thread_id) {
            return None;
        }
        let ChatShell::Unused(key) = self.chat_shells.get(thread_id)? else {
            return None;
        };
        let key = key.clone();
        self.chat_shells.remove(thread_id);
        Some(key)
    }

    pub(super) fn watch_chat_shell(&mut self, thread_id: &str, key: Arc<ShellKey>) {
        if self.chat_shell_idle(thread_id) {
            self.chat_shells
                .entry(thread_id.to_owned())
                .or_insert(ChatShell::Waiting(key));
        }
    }

    pub(super) fn thread_diagnostics(&self, thread_id: &str) -> Value {
        json!({
            "loaded": self.loaded_threads.contains(thread_id),
            "activeTurns": self.turns.get(thread_id).map_or(0, HashSet::len),
            "settledTurns": self.settled_turns.get(thread_id).map_or(0, HashSet::len),
            "goalBusy": self.goals.get(thread_id).is_some_and(GoalActivity::is_busy),
        })
    }

    fn remember_model(&mut self, thread_id: &str, response: &Value, overwrite_known: bool) {
        let (model, provider) = model_identity(response);
        let identity = self.models.entry(thread_id.to_owned()).or_default();
        if model.is_some() && (overwrite_known || identity.0.is_none()) {
            identity.0 = model;
        }
        if provider.is_some() && (overwrite_known || identity.1.is_none()) {
            identity.1 = provider;
        }
    }

    pub(super) fn model_identity(&self, thread_id: &str) -> (Option<String>, Option<String>) {
        self.models.get(thread_id).cloned().unwrap_or_default()
    }
    pub(super) fn observe(&mut self, message: &Value) -> bool {
        let method = message["method"].as_str().unwrap_or_default();
        if method == "codex/app-server/exited" {
            let changed = !self.turns.is_empty() || self.goals.values().any(GoalActivity::is_busy);
            self.turns.clear();
            self.settled_turns.clear();
            self.goals.clear();
            self.loaded_threads.clear();
            self.chat_shells.clear();
            self.models.clear();
            return changed;
        }
        let params = message_params(message);
        let Some(thread_id) = stream_thread_id(params) else {
            return false;
        };
        if matches!(
            method,
            "turn/started"
                | "turn/completed"
                | "item/started"
                | "item/completed"
                | "hook/started"
                | "hook/completed"
        ) || method.starts_with("item/commandExecution/")
        {
            if let Some(shell) = self.chat_shells.get_mut(&thread_id) {
                shell.observe(method, params);
            } else {
                // Autonomous work may finish before we can attach the user turn.
                self.chat_shells
                    .insert(thread_id.clone(), ChatShell::Exposed);
            }
        }
        match method {
            "thread/started" => {
                self.remember_model(&thread_id, params, true);
                self.loaded_threads.insert(thread_id);
                false
            }
            "thread/status/changed" => {
                match params.pointer("/status/type").and_then(Value::as_str) {
                    Some("notLoaded") => {
                        self.chat_shells.remove(&thread_id);
                        self.models.remove(&thread_id);
                        self.loaded_threads.remove(&thread_id);
                        return self.observe_goal(&thread_id, false);
                    }
                    Some("idle" | "active" | "systemError") => {
                        self.loaded_threads.insert(thread_id);
                    }
                    _ => {}
                }
                false
            }
            "turn/started" => turn_start_response_id(params)
                .is_some_and(|turn_id| self.start_turn(thread_id, turn_id)),
            "turn/completed" => self.complete_turn(&thread_id, params),
            "thread/goal/updated" => match params.pointer("/goal/status").and_then(Value::as_str) {
                Some(status) => {
                    self.observe_goal(&thread_id, status.eq_ignore_ascii_case("active"))
                }
                None => false,
            },
            "thread/goal/cleared" => self.observe_goal(&thread_id, false),
            "thread/archived" => {
                self.chat_shells.remove(&thread_id);
                false
            }
            "thread/closed" => {
                self.chat_shells.remove(&thread_id);
                self.models.remove(&thread_id);
                self.loaded_threads.remove(&thread_id);
                let turns = self.turns.remove(&thread_id).is_some();
                self.settled_turns.remove(&thread_id);
                self.observe_goal(&thread_id, false) || turns
            }
            _ => false,
        }
    }

    fn complete_turn(&mut self, thread_id: &str, params: &Value) -> bool {
        let Some(turn_id) = turn_start_response_id(params) else {
            return false;
        };
        let first_terminal = self
            .settled_turns
            .entry(thread_id.to_owned())
            .or_default()
            .insert(turn_id.clone());
        let changed = self
            .turns
            .get_mut(thread_id)
            .is_some_and(|turns| turns.remove(&turn_id));
        let no_live_turns = self.turns.get(thread_id).is_none_or(HashSet::is_empty);
        let mut goal_changed = false;
        if no_live_turns {
            self.turns.remove(thread_id);
            if first_terminal
                && matches!(
                    params.get("turn").unwrap_or(params)["status"].as_str(),
                    Some("failed" | "interrupted" | "cancelled")
                )
            {
                goal_changed = self.observe_goal(thread_id, false);
            }
        }
        changed || goal_changed
    }

    fn start_turn(&mut self, thread_id: String, turn_id: String) -> bool {
        if turn_id.trim().is_empty()
            || self
                .settled_turns
                .get(&thread_id)
                .is_some_and(|turns| turns.contains(&turn_id))
        {
            return false;
        }
        let started = self
            .turns
            .entry(thread_id.clone())
            .or_default()
            .insert(turn_id);
        if started {
            self.loaded_threads.insert(thread_id.clone());
            self.goals.entry(thread_id).or_default().native_work = true;
        }
        started
    }

    pub(super) fn observe_response(
        &mut self,
        request: &CodexNativeRequest,
        response: &Value,
    ) -> bool {
        match request {
            CodexNativeRequest::LoadThread | CodexNativeRequest::ReadThread => {
                if let Some(thread_id) = stream_thread_id(response) {
                    self.remember_model(
                        &thread_id,
                        response,
                        matches!(request, CodexNativeRequest::LoadThread),
                    );
                    if matches!(request, CodexNativeRequest::LoadThread) {
                        self.loaded_threads.insert(thread_id);
                    }
                }
                false
            }
            CodexNativeRequest::Unsubscribe(thread_id) => {
                // An already unloaded thread emits no further close event.
                if response["status"] == "notLoaded" {
                    self.chat_shells.remove(thread_id);
                }
                false
            }
            CodexNativeRequest::Turn { thread_id, model } => {
                let Some(turn_id) = turn_start_response_id(response) else {
                    return false;
                };
                // The accepted override applies even when turn/started arrived
                // first and the activity set already contains this turn.
                if let Some(model) = model {
                    self.models.entry(thread_id.clone()).or_default().0 = Some(model.clone());
                }
                self.start_turn(thread_id.clone(), turn_id)
            }
            CodexNativeRequest::Goal {
                thread_id,
                observation,
                request_id,
                starts_work,
            } => {
                let status = response.pointer("/goal/status").and_then(Value::as_str);
                let active = status.is_some_and(|status| status.eq_ignore_ascii_case("active"));
                if status.is_none() && !response.get("goal").is_some_and(Value::is_null) {
                    return false;
                }
                self.observe_goal_response(
                    thread_id,
                    GoalResponse {
                        request_id: *request_id,
                        active,
                    },
                    *observation,
                    *starts_work,
                )
            }
            CodexNativeRequest::ClearGoal {
                thread_id,
                observation,
                request_id,
            } => self.observe_goal_response(
                thread_id,
                GoalResponse {
                    request_id: *request_id,
                    active: false,
                },
                *observation,
                false,
            ),
        }
    }

    fn observe_goal_response(
        &mut self,
        thread_id: &str,
        response: GoalResponse,
        observation: u64,
        starts_work: bool,
    ) -> bool {
        let turn_running = self.has_active_turn(thread_id);
        if response.active {
            self.invalidate_chat_shell(thread_id);
        }
        self.goals
            .entry(thread_id.to_owned())
            .or_default()
            .observe_response(response, observation, starts_work, turn_running)
    }

    fn invalidate_chat_shell(&mut self, thread_id: &str) {
        if let Some(shell) = self.chat_shells.get_mut(thread_id) {
            *shell = ChatShell::Exposed;
        }
    }

    fn observe_goal(&mut self, thread_id: &str, active: bool) -> bool {
        if active {
            self.invalidate_chat_shell(thread_id);
        }
        let loaded = self.loaded_threads.contains(thread_id);
        self.goals
            .entry(thread_id.to_owned())
            .or_default()
            .observe_native(active, loaded)
    }

    fn goal_observation(&self, thread_id: &str) -> u64 {
        self.goals
            .get(thread_id)
            .map(|goal| goal.observation)
            .unwrap_or_default()
    }

    pub(super) fn request_context(
        &self,
        request_id: u64,
        method: &str,
        params: &Value,
    ) -> Option<CodexNativeRequest> {
        if matches!(method, "thread/start" | "thread/resume" | "thread/fork") {
            return Some(CodexNativeRequest::LoadThread);
        }
        if method == "thread/read" {
            return Some(CodexNativeRequest::ReadThread);
        }
        let thread_id = stream_thread_id(params)?;
        let observation = self.goal_observation(&thread_id);
        match method {
            "thread/unsubscribe" => Some(CodexNativeRequest::Unsubscribe(thread_id)),
            "turn/start" => Some(CodexNativeRequest::Turn {
                model: params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|model| !model.is_empty())
                    .map(str::to_owned),
                thread_id,
            }),
            "thread/goal/set" | "thread/goal/get" => Some(CodexNativeRequest::Goal {
                observation,
                request_id,
                // A cold Goal mutation persists metadata without loading the session.
                starts_work: method == "thread/goal/set"
                    && self.loaded_threads.contains(&thread_id),
                thread_id,
            }),
            "thread/goal/clear" => Some(CodexNativeRequest::ClearGoal {
                thread_id,
                observation,
                request_id,
            }),
            _ => None,
        }
    }

    pub(super) fn active_threads(&self) -> HashMap<String, usize> {
        let mut active: HashMap<_, _> = self
            .turns
            .iter()
            .map(|(thread_id, turns)| (thread_id.clone(), turns.len()))
            .collect();
        for (thread_id, goal) in &self.goals {
            if goal.is_busy() {
                active.entry(thread_id.clone()).or_insert(1);
            }
        }
        active
    }

    fn has_active_turn(&self, thread_id: &str) -> bool {
        self.turns
            .get(thread_id)
            .is_some_and(|turns| !turns.is_empty())
    }
}

pub(super) enum CodexNativeRequest {
    LoadThread,
    ReadThread,
    Unsubscribe(String),
    Turn {
        thread_id: String,
        model: Option<String>,
    },
    Goal {
        thread_id: String,
        observation: u64,
        request_id: u64,
        starts_work: bool,
    },
    ClearGoal {
        thread_id: String,
        observation: u64,
        request_id: u64,
    },
}

impl CodexAppServerSharedState {
    pub(super) fn renew_thread_generation(&mut self, thread_id: &str) {
        let generation = self.next_thread_generation;
        self.next_thread_generation += 1;
        self.thread_generations
            .insert(thread_id.to_owned(), generation);
        self.idle_thread_generations.remove(thread_id);
    }

    pub(super) fn thread_has_active_turn(&self, thread_id: &str) -> bool {
        self.active_threads.get(thread_id).copied().unwrap_or(0) > 0
            || self.thread_has_native_turn(thread_id)
    }

    pub(super) fn thread_has_native_turn(&self, thread_id: &str) -> bool {
        self.process.as_ref().is_some_and(|process| {
            process
                .notifications
                .native_activity
                .lock()
                .expect("Codex native activity registry should not be poisoned")
                .has_active_turn(thread_id)
        })
    }

    pub(super) fn thread_has_busy_native_work(&self, thread_id: &str) -> bool {
        self.process.as_ref().is_some_and(|process| {
            let activity = process
                .notifications
                .native_activity
                .lock()
                .expect("Codex native activity registry should not be poisoned");
            activity.has_active_turn(thread_id)
                || activity
                    .goals
                    .get(thread_id)
                    .is_some_and(GoalActivity::is_busy)
        })
    }

    pub(super) fn thread_is_active(&self, thread_id: &str) -> bool {
        self.active_threads.contains_key(thread_id)
            || self.process.as_ref().is_some_and(|process| {
                let activity = process
                    .notifications
                    .native_activity
                    .lock()
                    .expect("Codex native activity registry should not be poisoned");
                activity.has_active_turn(thread_id)
                    || activity
                        .goals
                        .get(thread_id)
                        .is_some_and(GoalActivity::is_busy)
            })
    }

    pub(super) fn protected_turn_count(&self) -> usize {
        // Preparation owns the shared process before a native thread can be tracked.
        self.active_threads_snapshot().values().sum::<usize>() + self.preparing_turns.count()
    }

    pub(super) fn active_threads_snapshot(&self) -> HashMap<String, usize> {
        let mut active = self.active_threads.clone();
        if let Some(process) = &self.process {
            let native = process
                .notifications
                .native_activity
                .lock()
                .expect("Codex native activity registry should not be poisoned")
                .active_threads();
            for (thread_id, count) in native {
                let entry = active.entry(thread_id).or_default();
                *entry = (*entry).max(count);
            }
        }
        active
    }
}

#[cfg(test)]
#[path = "native_activity_tests.rs"]
mod tests;

// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, fs, path::PathBuf};

use serde_json::{json, Value};

use crate::protocol::{AgentKind, ExecutionRequest};

const CLAUDE_SESSION_MARKER: &str = ".claude_session_id";
const CODEX_THREAD_MARKER: &str = ".codex_thread_id";

pub fn load_saved_session_id(request: &ExecutionRequest) -> Option<String> {
    let task_id = task_session_identifier(&request.task_id);
    if request.new_session || task_id.is_none() {
        if request.new_session {
            delete_saved_session_files(request);
        }
        return None;
    }

    request
        .bound_claude_session_id
        .clone()
        .or_else(|| read_session_file(request))
        .or_else(|| seed_inherited_session(request))
}

pub fn save_session_id(request: &ExecutionRequest, session_id: &str) {
    if request.claude_edit.is_none()
        && request
            .bound_claude_session_id
            .as_deref()
            .is_none_or(|bound| bound == session_id)
    {
        save_runtime_session(request, CLAUDE_SESSION_MARKER, session_id);
    }
}

pub fn saved_executor_session(request: &ExecutionRequest) -> Option<Value> {
    let (agent, id_key, marker) = match request.resolved_agent_kind() {
        AgentKind::ClaudeCode => ("ClaudeCode", "sessionId", CLAUDE_SESSION_MARKER),
        AgentKind::CodeX => ("Codex", "threadId", CODEX_THREAD_MARKER),
        _ => return None,
    };
    let session_id = read_runtime_session(request, marker)?;
    Some(executor_session(request, agent, id_key, &session_id))
}

pub fn observed_claude_session(request: &ExecutionRequest, session_id: &str) -> Value {
    executor_session(request, "ClaudeCode", "sessionId", session_id)
}

fn executor_session(request: &ExecutionRequest, agent: &str, id_key: &str, id: &str) -> Value {
    let mut session = json!({ "agent": agent });
    session[id_key] = json!(id);
    if let Some(bot_id) = bot_id(&request.bot) {
        session["botId"] = json!(bot_id);
    }
    session
}

/// Resolve the session that launch will resume without creating or deleting a marker.
pub fn resumed_session_id(request: &ExecutionRequest) -> Option<String> {
    if request.new_session || task_session_identifier(&request.task_id).is_none() {
        return None;
    }
    match request.resolved_agent_kind() {
        AgentKind::ClaudeCode => request
            .bound_claude_session_id
            .clone()
            .or_else(|| read_session_file(request))
            .or_else(|| inherited_session_id(request)),
        AgentKind::CodeX => read_runtime_session(request, CODEX_THREAD_MARKER)
            .or_else(|| inherited_codex_thread_id(request)),
        _ => None,
    }
}

pub fn load_saved_codex_thread_id(request: &ExecutionRequest) -> Option<String> {
    let task_id = task_session_identifier(&request.task_id);
    if request.new_session || task_id.is_none() {
        if request.new_session {
            delete_saved_codex_thread_files(request);
        }
        return None;
    }

    read_runtime_session(request, CODEX_THREAD_MARKER)
        .or_else(|| inherited_codex_thread_id(request))
}

pub fn save_codex_thread_id(request: &ExecutionRequest, thread_id: &str) {
    save_runtime_session(request, CODEX_THREAD_MARKER, thread_id);
}

pub fn preferred_task_dir(request: &ExecutionRequest) -> Option<PathBuf> {
    let task_id = task_session_identifier(&request.task_id)?;

    workspace_roots()
        .into_iter()
        .next()
        .map(|root| root.join(task_id))
}

fn read_session_file(request: &ExecutionRequest) -> Option<String> {
    read_runtime_session(request, CLAUDE_SESSION_MARKER)
}

fn read_runtime_session(request: &ExecutionRequest, marker: &str) -> Option<String> {
    for path in readable_session_file_candidates(request, marker) {
        let Some(value) = read_trimmed_file(path) else {
            continue;
        };
        let Some(value) = safe_session_identifier(&value) else {
            continue;
        };
        return Some(value);
    }
    None
}

fn seed_inherited_session(request: &ExecutionRequest) -> Option<String> {
    let session_id = inherited_session_id(request)?;
    save_session_id(request, &session_id);
    Some(session_id)
}

/// Ordinary native bindings must match the same Bot (including chat without a Bot).
pub fn claude_session_for_bound_bot(request: &ExecutionRequest, binding: &Value) -> Option<String> {
    if binding["agent"] != "ClaudeCode" {
        return None;
    }
    let stored_bot = binding.get("botId").map(value_to_identifier);
    if stored_bot == Some(None) || bot_id(&request.bot) != stored_bot.flatten() {
        return None;
    }
    value_string(binding.get("sessionId"))
}

fn inherited_session_id(request: &ExecutionRequest) -> Option<String> {
    let current_bot_id = bot_id(&request.bot);
    request.inherited_sessions.iter().find_map(|session| {
        let agent = value_string(
            session
                .get("agent")
                .or_else(|| session.get("agentName"))
                .or_else(|| session.get("agent_name")),
        )?;
        if agent != "ClaudeCode" && agent != "Claude Code" {
            return None;
        }

        if let (Some(current_bot_id), Some(inherited_bot_id)) = (
            current_bot_id.as_deref(),
            session
                .get("botId")
                .or_else(|| session.get("bot_id"))
                .and_then(value_to_identifier),
        ) {
            if inherited_bot_id != current_bot_id {
                return None;
            }
        }

        value_string(
            session
                .get("sessionId")
                .or_else(|| session.get("session_id")),
        )
    })
}

fn inherited_codex_thread_id(request: &ExecutionRequest) -> Option<String> {
    let current_bot_id = bot_id(&request.bot);
    request.inherited_sessions.iter().find_map(|session| {
        let agent = value_string(
            session
                .get("agent")
                .or_else(|| session.get("agentName"))
                .or_else(|| session.get("agent_name")),
        )?;
        if !agent.eq_ignore_ascii_case("Codex") {
            return None;
        }

        if let (Some(current_bot_id), Some(inherited_bot_id)) = (
            current_bot_id.as_deref(),
            session
                .get("botId")
                .or_else(|| session.get("bot_id"))
                .and_then(value_to_identifier),
        ) {
            if inherited_bot_id != current_bot_id {
                return None;
            }
        }

        value_string(session.get("threadId").or_else(|| session.get("thread_id")))
    })
}

/// Delete the saved Claude session files for the current task.
///
/// Called when the remembered Claude session no longer exists in the sandbox and
/// the executor needs to fall back to a fresh session.
pub fn delete_saved_session_files(request: &ExecutionRequest) {
    for path in removable_session_file_candidates(request) {
        let _ = fs::remove_file(path);
    }
}

fn delete_saved_codex_thread_files(request: &ExecutionRequest) {
    for path in writable_session_file_candidates(request, CODEX_THREAD_MARKER) {
        let _ = fs::remove_file(path);
    }
}

fn write_session_file(path: &PathBuf, session_id: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, session_id)
}

fn save_runtime_session(request: &ExecutionRequest, marker: &str, session_id: &str) {
    let session_id = session_id.trim();
    if session_id.is_empty() || task_session_identifier(&request.task_id).is_none() {
        return;
    }

    for path in writable_session_file_candidates(request, marker) {
        if write_session_file(&path, session_id).is_ok() {
            return;
        }
    }
}

fn read_trimmed_file(path: PathBuf) -> Option<String> {
    let value = fs::read_to_string(path).ok()?;
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn readable_session_file_candidates(request: &ExecutionRequest, marker: &str) -> Vec<PathBuf> {
    writable_session_file_candidates(request, marker)
}

fn removable_session_file_candidates(request: &ExecutionRequest) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    candidates.extend(writable_session_file_candidates(
        request,
        CLAUDE_SESSION_MARKER,
    ));
    candidates.extend(legacy_workspace_session_file_candidates(
        request,
        CLAUDE_SESSION_MARKER,
    ));

    dedup_paths(candidates)
}

fn writable_session_file_candidates(request: &ExecutionRequest, marker: &str) -> Vec<PathBuf> {
    let Some(task_id) = task_session_identifier(&request.task_id) else {
        return Vec::new();
    };
    session_file_paths(executor_home_session_root().join(task_id), request, marker)
}

fn legacy_workspace_session_file_candidates(
    request: &ExecutionRequest,
    marker: &str,
) -> Vec<PathBuf> {
    let Some(task_id) = task_session_identifier(&request.task_id) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();

    for root in workspace_roots() {
        candidates.extend(session_file_paths(root.join(&task_id), request, marker));
    }

    candidates
}

fn session_file_paths(task_dir: PathBuf, request: &ExecutionRequest, marker: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(bot_id) = bot_id(&request.bot) {
        paths.push(task_dir.join(format!("{marker}_{bot_id}")));
    }
    paths.push(task_dir.join(marker));
    paths
}

fn workspace_roots() -> Vec<PathBuf> {
    // The task workspace is where the agent runs, so it owns the session
    // markers. The remaining roots keep sessions readable for layouts written
    // by the desktop app and by older executor versions.
    let mut roots = vec![crate::workspace_paths::workspace_root()];

    if let Some(root) = env_path("WEGENT_WORKSPACE_ROOT") {
        roots.push(root);
    }
    let default_workspace = PathBuf::from("/workspace");
    if docker_mode_enabled() || default_workspace.exists() {
        roots.push(default_workspace);
    }
    if let Some(root) = env_path("LOCAL_WORKSPACE_ROOT") {
        roots.push(root);
    }
    roots.push(default_local_workspace_root());

    dedup_paths(roots)
}

fn default_local_workspace_root() -> PathBuf {
    crate::workspace_paths::workspace_root()
}

fn executor_home_session_root() -> PathBuf {
    crate::config::paths::executor_home().join("sessions")
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var(key)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn docker_mode_enabled() -> bool {
    env::var("EXECUTOR_MODE")
        .ok()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("docker"))
}

fn dedup_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut deduped = Vec::new();
    for path in paths {
        if !deduped.contains(&path) {
            deduped.push(path);
        }
    }
    deduped
}

fn bot_id(bot: &Value) -> Option<String> {
    let bot = match bot {
        Value::Object(_) => bot,
        Value::Array(bots) => bots.first()?,
        _ => return None,
    };

    value_to_identifier(bot.get("id")?)
}

fn value_to_identifier(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => safe_session_identifier(value),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
    .filter(|value| !value.is_empty())
}

fn value_string(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(value) => safe_session_identifier(value),
        Value::Number(value) => Some(value.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        _ => None,
    }
    .filter(|value| !value.is_empty())
}

fn safe_session_identifier(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }
    Some(value.to_owned())
}

fn task_session_identifier(value: &str) -> Option<String> {
    let value = safe_session_identifier(value)?;
    if value.parse::<i64>().ok().is_some_and(|id| id <= 0) {
        return None;
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_inherited_thread_matches_agent_and_bot() {
        let request = ExecutionRequest {
            bot: json!([{"id": 42}]),
            inherited_sessions: vec![
                json!({
                    "agent": "Codex",
                    "botId": 41,
                    "threadId": "wrong-bot-thread"
                }),
                json!({
                    "agent": "ClaudeCode",
                    "botId": 42,
                    "sessionId": "claude-session"
                }),
                json!({
                    "agent": "Codex",
                    "botId": 42,
                    "threadId": "codex-thread"
                }),
            ],
            ..ExecutionRequest::default()
        };

        assert_eq!(
            inherited_codex_thread_id(&request).as_deref(),
            Some("codex-thread")
        );
    }

    #[test]
    fn codex_session_uses_a_distinct_thread_marker() {
        let request = ExecutionRequest {
            task_id: "15".to_owned(),
            bot: json!([{"id": 87}]),
            ..ExecutionRequest::default()
        };

        assert_eq!(
            writable_session_file_candidates(&request, CODEX_THREAD_MARKER)
                .first()
                .and_then(|path| path.file_name())
                .and_then(|name| name.to_str()),
            Some(".codex_thread_id_87")
        );
        assert_ne!(CODEX_THREAD_MARKER, CLAUDE_SESSION_MARKER);
    }

    #[test]
    fn codex_new_session_cleanup_is_scoped_to_thread_markers() {
        let request = ExecutionRequest {
            task_id: "15".to_owned(),
            bot: json!([{"id": 87}]),
            ..ExecutionRequest::default()
        };

        let candidates = writable_session_file_candidates(&request, CODEX_THREAD_MARKER);

        assert_eq!(candidates.len(), 2);
        assert!(candidates.iter().all(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(CODEX_THREAD_MARKER))
        }));
        assert!(candidates.iter().all(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_none_or(|name| !name.starts_with(CLAUDE_SESSION_MARKER))
        }));
    }
}

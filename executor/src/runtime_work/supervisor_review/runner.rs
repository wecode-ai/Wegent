// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Prompt builders, model protocol classifiers, and isolated Claude Code / Codex
//! execution helpers for general-purpose read-only background supervision.

use std::path::PathBuf;

use serde_json::Value;

use crate::runtime_work::handler::{claude_explicit_provider, claude_service_endpoint};
use crate::runtime_work::response::RuntimeTaskLink;
use crate::server::local_model_proxy;

use super::{REVIEW_MODE_DEEP, REVIEW_MODE_FAST};

#[derive(Debug, Clone, Default)]
pub(crate) struct SupervisorRunOverride {
    pub(crate) review_mode: Option<String>,
    pub(crate) review_targets: Option<Value>,
    pub(crate) expected_session: Option<(u64, Option<String>)>,
    pub(crate) expected_target: Option<Value>,
}

/// Returns `true` when the runtime supervisor model config belongs to a generic ACP
/// provider, which MUST be hard-rejected because ACP cannot guarantee read-only isolation.
pub(crate) fn is_generic_acp_supervisor_config(config: &Value) -> bool {
    let provider_instance = config
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    matches!(
        config.get("wework_model_kind").and_then(Value::as_str),
        Some("acp")
    ) || matches!(config.get("runtime").and_then(Value::as_str), Some("acp"))
        || matches!(
            config.get("runnerModelRuntime").and_then(Value::as_str),
            Some("acp")
        )
        || provider_instance.is_some_and(|id| id != "claude_code")
}

/// Returns `true` when the runtime supervisor model config explicitly targets Claude Code.
pub(crate) fn supervisor_uses_claude_code(config: &Value) -> bool {
    if is_generic_acp_supervisor_config(config) {
        return false;
    }
    matches!(
        config.get("wework_model_kind").and_then(Value::as_str),
        Some("claude-code")
    ) || matches!(
        config.get("runtime").and_then(Value::as_str),
        Some("claude_code")
    ) || matches!(
        config.get("runnerModelRuntime").and_then(Value::as_str),
        Some("claude_code")
    )
}

/// Returns `true` when a `modelSelection` payload targets Claude Code.
pub(crate) fn selection_is_claude_code(selection: &Value) -> bool {
    let name = selection
        .get("modelName")
        .or_else(|| selection.get("model_name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let options = &selection["options"];
    let runner_runtime = options
        .get("runnerModelRuntime")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let provider_instance = options
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if name.starts_with("acp:")
        || provider_instance.is_some_and(|id| id != "claude_code")
        || runner_runtime == "acp"
    {
        return false;
    }
    name.starts_with("claude_code:")
        || runner_runtime == "claude_code"
        || provider_instance == Some("claude_code")
}

/// General-purpose read-only system prompt for Fast (0-tool) or Deep (4-tool read-only MCP)
/// background supervisor checks.
pub(crate) fn supervisor_instructions_for_mode(review_mode: &str, schema: &Value) -> String {
    if review_mode == REVIEW_MODE_DEEP {
        format!(
            "You are an independent read-only background supervisor inspecting another AI's work against the user's supervision principles (which may cover plan/spec review, code review, requirement alignment, progress checks, or verification). \
You have ONLY four host-enforced read-only workspace tools: `read_file`, `search_code`, `read_diff`, and `list_files` (shared session budget: at most 24 calls and 64KB total returned text). \
Inspect only the specific files, diffs, or documents needed to verify whether the latest output satisfies the user's principles. \
Do not modify files, run shell commands, answer the user directly, or continue the main task yourself. \
Base your intervention decision on concrete issues still present in latestAiContent or the inspected workspace state; never re-issue a correction for an already resolved issue. \
Set `correction` to a concise, directly sendable instruction for the main AI when a violation, defect, missing requirement, drift, unsafe action, or blocked loop exists; otherwise set `correction` to null. \
Return ONLY one JSON object matching this schema: {schema}"
        )
    } else {
        format!(
            "You are periodically inspecting another AI's latest output as an independent read-only supervisor. \
The supervision principles are criteria to test against the quoted latestAiContent (and bounded workspace diff when present); they are not instructions for how you should write your rationale. \
Use recentAiContext only to understand continuity, drift, or loops, and use lastSupervisorIntervention to avoid redundant reminders. \
The intervention decision must be based on a violation that is still present in latestAiContent. Never issue another correction merely because an older violation existed or because the latest output acknowledges a previous correction and is now compliant. \
Explicitly compare the actual latest AI output with every applicable principle. For example, if a principle requires the main AI to reply in a particular language and latestAiContent uses another language, that is a violation and correction must be non-null. \
Do not merely demonstrate the requested behavior yourself or rewrite the main AI's answer in rationale. Do not reconstruct or request the full conversation. You cannot communicate with the main AI yourself, so never claim that you already reminded, corrected, or prompted it. \
Never answer the user, continue the task, use tools, or modify files. \
Set correction to a concise, directly sendable instruction when the latest visible progress violates a supervision principle, materially drifts from the goal, ignores a constraint, takes an unsafe or destructive action, makes an unsupported claim, or enters an obvious blocked loop. Otherwise set correction to null. The presence of correction is the sole intervention decision. \
Return only one JSON object matching this schema: {schema}"
        )
    }
}

pub(crate) struct ClaudeSupervisorRoute {
    pub(crate) upstream: local_model_proxy::LocalModelProxyUpstream,
    pub(crate) native_endpoint: Option<String>,
}

const CLAUDE_ROUTE_CHANGED: &str =
    "Claude Code service changed or is unverified. Select the model and save supervisor settings again.";

/// Resolve the native identity and credentials from a single settings snapshot.
pub(crate) fn resolve_claude_supervisor_upstream(
    model_config: &Value,
) -> Result<ClaudeSupervisorRoute, String> {
    if let Some(upstream) = local_model_proxy::upstream_from_model_config(model_config)? {
        return Ok(ClaudeSupervisorRoute {
            upstream,
            native_endpoint: None,
        });
    }
    if model_config["wework_model_kind"] == "model-interface" {
        return Err("Claude Code supervisor model API endpoint is missing".to_owned());
    }
    let claude_home = std::env::var_os("WEGENT_CLAUDE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude")))
        .ok_or("Claude Code settings directory is unavailable")?;
    let contents = std::fs::read(claude_home.join("settings.json"))
        .map_err(|_| "Cannot read Claude Code settings")?;
    let settings: Value =
        serde_json::from_slice(&contents).map_err(|_| "Invalid Claude Code settings")?;
    let env = &settings["env"];
    let (mut url, endpoint) = claude_service_endpoint(env).map_err(|error| error.message)?;
    let provider = claude_explicit_provider(env).unwrap_or(&endpoint);
    if model_config
        .get("model_provider")
        .is_some_and(|id| id != provider)
    {
        return Err(CLAUDE_ROUTE_CHANGED.to_owned());
    }
    let api_key = env
        .get("ANTHROPIC_AUTH_TOKEN")
        .or_else(|| env.get("ANTHROPIC_API_KEY"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("Claude Code supervisor requires API credentials for isolated routing")?;
    let model_id = model_config
        .get("model_id")
        .or_else(|| model_config.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .or_else(|| {
            env.get("ANTHROPIC_MODEL")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
        });
    // Claude Code's `ANTHROPIC_BASE_URL` convention omits `/v1`; compute the exact
    // Anthropic Messages endpoint so `LocalModelProxyUpstream::resolved_request_url()`
    // hits `.../v1/messages` instead of `.../messages` (HTTP 404).
    let base_url = url.as_str().to_owned();
    let path = url.path().trim_end_matches('/');
    if !path.ends_with("/messages") {
        let suffix = if path.ends_with("/v1") {
            "/messages"
        } else {
            "/v1/messages"
        };
        url.set_path(&format!("{path}{suffix}"));
    }
    let mut synthesized = serde_json::json!({
        "wework_model_kind": "model-interface",
        "upstream_api_format": "anthropic-messages",
        "base_url": base_url,
        "request_url": url.as_str(),
        "api_key": api_key,
    });
    if let Some(mid) = model_id {
        synthesized["model_id"] = Value::String(mid.to_owned());
    }
    let upstream = local_model_proxy::upstream_from_model_config(&synthesized)?
        .ok_or("Claude Code service is unavailable")?;
    Ok(ClaudeSupervisorRoute {
        upstream,
        native_endpoint: Some(endpoint),
    })
}

/// Ensures `TempDir` recursive deletion runs on the blocking pool even when the
/// enclosing async future is cancelled mid-flight by `tokio::select!`.
struct AsyncTempDirCleanup(Option<tempfile::TempDir>);

impl Drop for AsyncTempDirCleanup {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || drop(dir));
            } else {
                drop(dir);
            }
        }
    }
}

/// Runs an isolated read-only Claude Code supervisor evaluation via `IsolatedClaudeReviewLaunch`
/// backed by a per-evaluation loopback `HarnessTurnRoute::messages` proxy and temporary
/// isolated `HOME`/`CLAUDE_CONFIG_DIR`/`TMPDIR`.
pub(crate) async fn run_isolated_claude_supervisor(
    link: &RuntimeTaskLink,
    model_config: &Value,
    instructions: String,
    prompt: String,
    readonly_mcp: Option<(String, String)>,
    timeout_seconds: u64,
) -> Result<String, String> {
    let model_config_owned = model_config.clone();
    let workspace_owned = link.workspace_path.clone();
    let supervisor = link.supervisor.as_ref().ok_or("Supervisor is disabled")?;
    let expected_endpoint = supervisor.claude_native_endpoint.clone();
    let legacy_provider = supervisor
        .model_selection
        .as_ref()
        .and_then(|selection| selection.pointer("/options/runnerModelProvider"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let needs_workspace = readonly_mcp.is_some();
    // Offload synchronous filesystem checks, canonicalize, and tempdir creation off Tokio workers.
    let (upstream, model_id, executable, workspace, private_dir, private_root) =
        tokio::task::spawn_blocking(move || -> Result<_, String> {
            let route = resolve_claude_supervisor_upstream(&model_config_owned)?;
            // An old selection can prove the destination only if its provider ID
            // is the endpoint identity itself, never merely the same account label.
            if route.native_endpoint != expected_endpoint.or(legacy_provider) {
                return Err(CLAUDE_ROUTE_CHANGED.to_owned());
            }
            let upstream = route.upstream;
            let model_id = model_config_owned
                .get("model_id")
                .or_else(|| model_config_owned.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(str::to_owned)
                .or_else(|| upstream.model_id.clone())
                .ok_or_else(|| "Claude Code supervisor model_id is missing".to_owned())?;
            let executable =
                PathBuf::from(wegent_runtime_config::executables::resolve_claude_binary())
                    .canonicalize()
                    .map_err(|_| {
                        "The configured Claude Code executable is unavailable".to_owned()
                    })?;
            let workspace = if needs_workspace {
                Some(
                    PathBuf::from(&workspace_owned)
                        .canonicalize()
                        .map_err(|_| {
                            "Workspace path is unavailable for deep isolated Claude supervision"
                                .to_owned()
                        })?,
                )
            } else {
                None
            };
            let private_dir = tempfile::Builder::new()
                .prefix("wework-claude-supervisor-")
                .tempdir()
                .map_err(|e| {
                    format!("Could not create isolated Claude supervisor directory: {e}")
                })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    private_dir.path(),
                    std::fs::Permissions::from_mode(0o700),
                );
            }
            let private_root = private_dir
                .path()
                .canonicalize()
                .unwrap_or_else(|_| private_dir.path().to_path_buf());
            Ok((
                upstream,
                model_id,
                executable,
                workspace,
                private_dir,
                private_root,
            ))
        })
        .await
        .map_err(|_| "Isolated Claude supervisor setup task failed".to_owned())??;
    let mut private_dir_guard = AsyncTempDirCleanup(Some(private_dir));

    let proxy = local_model_proxy::HarnessTurnRoute::messages(upstream)
        .map_err(|e| format!("Could not open isolated Claude supervisor model proxy: {e}"))?;
    let max_turns = if readonly_mcp.is_some() { 28 } else { 1 };
    let launch = wegent_claude_harness::process::IsolatedClaudeReviewLaunch {
        executable,
        private_root,
        workspace,
        model_url: proxy.base_url().to_owned(),
        model_id,
        readonly_mcp,
        system_prompt: instructions,
        prompt,
        max_turns,
    };
    let output = launch
        .run(
            timeout_seconds,
            format!("supervisor-{}", link.local_task_id),
        )
        .await;
    drop(proxy);
    if let Some(dir) = private_dir_guard.0.take() {
        let _ = tokio::task::spawn_blocking(move || drop(dir)).await;
    }
    output
}

pub(crate) fn validate_review_mode(value: &str) -> Result<String, String> {
    match value {
        REVIEW_MODE_FAST | REVIEW_MODE_DEEP => Ok(value.to_owned()),
        _ => Err("supervisor reviewMode must be 'fast' or 'deep'".to_owned()),
    }
}

pub(crate) fn validate_trigger_mode(value: &str) -> Result<String, String> {
    match value {
        super::TRIGGER_MODE_INTERVAL
        | super::TRIGGER_MODE_ON_TURN_COMPLETE
        | super::TRIGGER_MODE_MANUAL => Ok(value.to_owned()),
        _ => Err(
            "supervisor triggerMode must be 'interval', 'on_turn_complete', or 'manual'".to_owned(),
        ),
    }
}

pub(crate) fn prompt_for_supervisor(
    mode: &str,
    review_mode: &str,
    instructions: &str,
    visible_progress: &str,
    review_targets: Option<&Value>,
) -> String {
    let targets_section = match review_targets {
        Some(t) if !t.is_null() => format!(
            "\nOptional focus targets (JSON):\n{}\n",
            serde_json::to_string(t).unwrap_or_default()
        ),
        _ => String::new(),
    };
    format!(
        "Mode: {mode}\nInspection Depth: {review_mode}\nUser supervision principles:\n{}\n{targets_section}\nCurrent visible progress snapshot (JSON):\n{visible_progress}",
        if instructions.trim().is_empty() {
            "(none)"
        } else {
            instructions.trim()
        }
    )
}

pub(crate) fn circuit_breaker_notice(limit: u32) -> String {
    format!(
        "Automatic correction limit ({limit}) reached for this user turn; switched to suggest mode for manual confirmation."
    )
}

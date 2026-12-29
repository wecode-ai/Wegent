// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

pub(crate) const DEFAULT_HANDOFF_TOKEN_CAP: usize = 16_000;
pub(crate) const MIN_HANDOFF_TOKEN_CAP: usize = 1_024;
pub(crate) const MAX_HANDOFF_TOKEN_CAP: usize = 64_000;
pub(crate) const MAX_GIT_STATUS_PATHS: usize = 50;
const GIT_SUMMARY_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandoffContextMetadata {
    pub(crate) reason: String,
    pub(crate) from_runtime: String,
    pub(crate) from_model_label: String,
    pub(crate) estimated_tokens: usize,
    pub(crate) token_cap: usize,
    pub(crate) omitted_turns: usize,
    pub(crate) included_turns: usize,
    pub(crate) included_workspace_diff: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct BuiltHandoffContext {
    pub(crate) context_block: String,
    pub(crate) metadata: HandoffContextMetadata,
}

#[derive(Clone, Debug)]
pub(crate) struct HandoffTurnMessage {
    pub(crate) role: String,
    pub(crate) speaker_label: String,
    pub(crate) content: String,
    pub(crate) interrupted: bool,
    pub(crate) outcome_summary: Vec<String>,
    pub(crate) omitted_attachments: usize,
}

#[derive(Default)]
pub(crate) struct HandoffTranscript {
    pub(crate) turns: Vec<HandoffTurnMessage>,
    pub(crate) earlier_messages: usize,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspaceGitSummary {
    pub(crate) branch: Option<String>,
    pub(crate) baseline_commit_oid: Option<String>,
    pub(crate) changed_paths: Vec<String>,
    changed_count: usize,
    status_truncated: bool,
}

pub(crate) fn configured_handoff_token_cap() -> usize {
    std::env::var("WEWORK_HANDOFF_TOKEN_CAP")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .map(|cap| cap.clamp(MIN_HANDOFF_TOKEN_CAP, MAX_HANDOFF_TOKEN_CAP))
        .unwrap_or(DEFAULT_HANDOFF_TOKEN_CAP)
}

/// Conservative UTF-8 token estimate (~3 UTF-8 bytes per token: ~1 token/CJK char,
/// ~1.3x conservative on English text). Guarantees budgets never silently overshoot.
pub(crate) fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.len().div_ceil(3)
}

/// Truncates `text` to fit within `max_tokens`, preserving 70% head and 30% tail
/// on valid UTF-8 char boundaries.
pub(crate) fn truncate_head_tail(text: &str, max_tokens: usize) -> String {
    if max_tokens == 0 {
        return String::new();
    }
    if estimate_tokens(text) <= max_tokens {
        return text.to_owned();
    }
    let max_bytes = max_tokens.saturating_mul(3);
    let marker = "\n...[truncated]...\n";
    if max_bytes <= marker.len() + 6 {
        return truncate_prefix_bytes(text, max_bytes);
    }
    let avail = max_bytes - marker.len();
    let head_budget = (avail * 7) / 10;
    let tail_budget = avail.saturating_sub(head_budget);
    let head = slice_prefix_utf8(text, head_budget);
    let tail = slice_suffix_utf8(text, tail_budget);
    format!("{head}{marker}{tail}")
}

fn truncate_prefix_bytes(text: &str, max_bytes: usize) -> String {
    slice_prefix_utf8(text, max_bytes).to_owned()
}

fn slice_prefix_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn slice_suffix_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

fn message_model_label(message: &Value) -> Option<&str> {
    ["modelLabel", "model_label", "modelName"]
        .into_iter()
        .filter_map(|key| message[key].as_str().map(str::trim))
        .find(|label| !label.is_empty())
}

// Apply a segment label only to the context projection, never the stored transcript.
pub(crate) fn apply_segment_label(message: &mut Value, label: &str) {
    if message["role"] == "assistant" && message_model_label(message).is_none() {
        message["modelLabel"] = Value::String(label.to_owned());
    }
}

/// Converts normalized transcript JSON messages into sanitized handoff turns.
/// Strips raw reasoning traces, raw tool JSON blobs, and binary attachments.
pub(crate) fn extract_handoff_turns(
    messages: &[Value],
    earlier_messages: usize,
) -> HandoffTranscript {
    let mut turns = Vec::new();
    for message in messages {
        let Some(role) = message["role"].as_str() else {
            continue;
        };
        if message["suppressedUserMessage"] == true || !matches!(role, "user" | "assistant") {
            continue;
        }
        let status = message["status"].as_str().unwrap_or("done");
        let interrupted = matches!(status, "cancelled" | "interrupted" | "stopped");
        let raw_content = message["content"]
            .as_str()
            .or_else(|| message["text"].as_str())
            .unwrap_or_default()
            .trim();
        let omitted_attachments = message["attachments"].as_array().map(Vec::len).unwrap_or(0)
            + message["images"].as_array().map(Vec::len).unwrap_or(0);
        let outcome_summary = extract_concise_outcomes(message);
        if raw_content.is_empty() && outcome_summary.is_empty() && omitted_attachments == 0 {
            continue;
        }
        let speaker_label = if role == "user" {
            "User".to_owned()
        } else {
            message_model_label(message)
                .map(|label| format!("Assistant · {label}"))
                .unwrap_or_else(|| "Assistant".to_owned())
        };
        turns.push(HandoffTurnMessage {
            role: role.to_owned(),
            speaker_label,
            content: raw_content.to_owned(),
            interrupted,
            outcome_summary,
            omitted_attachments,
        });
    }
    HandoffTranscript {
        turns,
        earlier_messages,
    }
}

fn extract_concise_outcomes(message: &Value) -> Vec<String> {
    let mut outcomes = Vec::new();
    if let Some(changes) = message["fileChanges"]
        .as_array()
        .or_else(|| message["file_changes"].as_array())
    {
        for change in changes.iter().take(12) {
            if let Some(path) = change["path"].as_str().filter(|p| !p.trim().is_empty()) {
                let kind = change["kind"].as_str().unwrap_or("modified");
                outcomes.push(format!("file({kind}): {path}"));
            }
        }
    }
    if let Some(blocks) = message["blocks"].as_array() {
        for block in blocks {
            if outcomes.len() >= 12 {
                break;
            }
            let kind = block["type"].as_str().unwrap_or_default();
            // Intentionally skip reasoning/thinking blocks and raw tool payloads.
            if matches!(kind, "reasoning" | "thinking" | "thought") {
                continue;
            }
            if kind == "command" || kind == "exec" {
                let cmd = block["command"]
                    .as_str()
                    .or_else(|| block["title"].as_str())
                    .unwrap_or_default()
                    .trim();
                if !cmd.is_empty() {
                    let exit = block["exitCode"]
                        .as_i64()
                        .or_else(|| block["exit_code"].as_i64())
                        .map(|code| format!(" exit={code}"))
                        .unwrap_or_default();
                    let short_cmd = truncate_prefix_bytes(cmd, 120);
                    outcomes.push(format!("cmd({exit}): {short_cmd}"));
                }
            }
        }
    }
    outcomes
}

/// Builds a strictly hard-capped portable handoff context block.
///
/// Invariants:
/// - Total estimated tokens of `context_block` is strictly `<= token_cap` even at
///   the minimum boundary (`token_cap = 1,024`).
/// - Fixed wrapper and index overhead are reserved BEFORE sub-budgets so percentages
///   never sum past 100%.
/// - The user's new prompt is NEVER passed here and is NEVER truncated.
pub(crate) fn build_portable_handoff_context(
    task_id: &str,
    from_runtime: &str,
    from_model_label: &str,
    reason: &str,
    transcript: &HandoffTranscript,
    git_summary: Option<&WorkspaceGitSummary>,
    requested_token_cap: usize,
) -> BuiltHandoffContext {
    let turns = &transcript.turns;
    let token_cap = requested_token_cap.clamp(MIN_HANDOFF_TOKEN_CAP, MAX_HANDOFF_TOKEN_CAP);
    let header = format!(
        "<wework_portable_handoff from=\"{from_runtime}\" model=\"{from_model_label}\" reason=\"{reason}\">\n\
         You are continuing an existing Wework conversation handed off from another execution tool. \
         The workspace on disk reflects all completed file edits. Treat the following bounded context as prior history and answer the user's new message directly.\n"
    );
    let footer = "\n</wework_portable_handoff>";
    let wrapper_tokens = estimate_tokens(&header) + estimate_tokens(footer) + 16;
    let index_budget = 120_usize.min(token_cap / 8);
    let body_budget = token_cap.saturating_sub(wrapper_tokens + index_budget);

    let mut sections: Vec<String> = Vec::new();
    let mut used_body_tokens = 0_usize;

    // P0a: Original user goal (capped at min(2000, 15% of body_budget)).
    let p0a_cap = 2_000_usize.min((body_budget * 15) / 100);
    let first_user_index = turns
        .iter()
        .position(|turn| turn.role == "user" && !turn.content.is_empty());
    if let Some(idx) = first_user_index {
        let heading = "## Original Task Goal\n";
        let heading_tokens = estimate_tokens(heading);
        if p0a_cap > heading_tokens + 8 {
            let trimmed = truncate_head_tail(&turns[idx].content, p0a_cap - heading_tokens);
            let block = format!("{heading}{trimmed}");
            used_body_tokens += estimate_tokens(&block);
            sections.push(block);
        }
    }

    // P0b: Workspace git summary (capped at min(1500, 10% of body_budget), max 50 paths).
    let p0b_cap = 1_500_usize.min((body_budget * 10) / 100);
    let mut included_workspace_diff = false;
    if let Some(git) =
        git_summary.filter(|g| g.branch.is_some() || g.changed_count > 0 || g.status_truncated)
    {
        let mut lines = Vec::new();
        lines.push("## Workspace State".to_owned());
        if let Some(branch) = git.branch.as_deref() {
            lines.push(format!("Branch: {branch}"));
        }
        if let Some(oid) = git.baseline_commit_oid.as_deref() {
            let short = &oid[..oid.len().min(12)];
            lines.push(format!("HEAD: {short}"));
        }
        if git.changed_count > 0 {
            let count = if git.status_truncated {
                format!("at least {}", git.changed_count)
            } else {
                format!("{} total", git.changed_count)
            };
            lines.push(format!("Changed files ({count}):"));
            let shown = git.changed_paths.len().min(MAX_GIT_STATUS_PATHS);
            for path in git.changed_paths.iter().take(shown) {
                lines.push(format!("- {path}"));
            }
            if git.status_truncated {
                lines.push("... Git status truncated, remaining count unknown".to_owned());
            } else if git.changed_count > shown {
                lines.push(format!(
                    "... and {} more file(s)",
                    git.changed_count - shown
                ));
            }
        } else if git.status_truncated {
            lines.push("Git status truncated, changed file count unknown".to_owned());
        }
        let raw_git = lines.join("\n");
        if p0b_cap > 16 {
            let bounded_git = truncate_head_tail(&raw_git, p0b_cap);
            used_body_tokens += estimate_tokens(&bounded_git);
            sections.push(bounded_git);
            included_workspace_diff = true;
        }
    }

    // P1 + P2: Recent turns newest-first using all remaining body_budget (unused P0 rolls over!).
    let turns_budget = body_budget.saturating_sub(used_body_tokens);
    let history_heading = "## Recent Conversation\n";
    let heading_tokens = estimate_tokens(history_heading);
    let mut selected_turns: Vec<String> = Vec::new();
    let mut used_turns_tokens = 0_usize;
    let mut included_turns = 0_usize;

    if turns_budget > heading_tokens + 16 && !turns.is_empty() {
        let mut avail = turns_budget - heading_tokens;
        for turn in turns.iter().rev() {
            let formatted = format_handoff_turn(turn);
            let cost = estimate_tokens(&formatted) + 2;
            if cost <= avail {
                selected_turns.push(formatted);
                avail = avail.saturating_sub(cost);
                used_turns_tokens += cost;
                included_turns += 1;
            } else if selected_turns.is_empty() && avail > 24 {
                // Always try to preserve at least a truncated slice of the very latest turn.
                let partial = truncate_head_tail(&formatted, avail.saturating_sub(2));
                used_turns_tokens += estimate_tokens(&partial) + 2;
                selected_turns.push(partial);
                included_turns += 1;
                break;
            } else {
                break;
            }
        }
        selected_turns.reverse();
        if !selected_turns.is_empty() {
            let block = format!("{history_heading}{}", selected_turns.join("\n\n"));
            used_body_tokens += used_turns_tokens + heading_tokens;
            sections.push(block);
        }
    }

    // The existing wire fields count individual messages, including the ones
    // that fell outside the recent window before the token budget was applied.
    let omitted_turns = transcript
        .earlier_messages
        .saturating_add(turns.len().saturating_sub(included_turns));
    if omitted_turns > 0 && index_budget > 12 {
        let notice = format!(
            "[Omitted {omitted_turns} earlier message(s) from this bounded handoff. \
             Inspect task {task_id} history if earlier details are needed.]"
        );
        sections.push(truncate_prefix_bytes(&notice, index_budget * 3));
    }

    let mut context_block = format!("{header}{}{footer}", sections.join("\n\n"));
    let mut estimated_tokens = estimate_tokens(&context_block);
    // Final hard safety cap to guarantee estimated_tokens <= token_cap in every edge case.
    if estimated_tokens > token_cap {
        let max_inner =
            token_cap.saturating_sub(estimate_tokens(&header) + estimate_tokens(footer) + 2);
        let body = sections.join("\n\n");
        let clipped = truncate_head_tail(&body, max_inner);
        context_block = format!("{header}{clipped}{footer}");
        estimated_tokens = estimate_tokens(&context_block);
        if estimated_tokens > token_cap {
            context_block = truncate_prefix_bytes(&context_block, token_cap * 3);
            estimated_tokens = estimate_tokens(&context_block);
        }
    }
    let _ = used_body_tokens;

    BuiltHandoffContext {
        context_block,
        metadata: HandoffContextMetadata {
            reason: reason.to_owned(),
            from_runtime: from_runtime.to_owned(),
            from_model_label: from_model_label.to_owned(),
            estimated_tokens,
            token_cap,
            omitted_turns,
            included_turns,
            included_workspace_diff,
        },
    }
}

fn format_handoff_turn(turn: &HandoffTurnMessage) -> String {
    let mut parts = Vec::new();
    let status_tag = if turn.interrupted {
        " (interrupted)"
    } else {
        ""
    };
    parts.push(format!("[{}{status_tag}]", turn.speaker_label));
    if !turn.content.is_empty() {
        parts.push(turn.content.clone());
    }
    if !turn.outcome_summary.is_empty() {
        parts.push(format!("Outcomes: {}", turn.outcome_summary.join("; ")));
    }
    if turn.omitted_attachments > 0 {
        parts.push(format!(
            "[{} attachment(s) omitted]",
            turn.omitted_attachments
        ));
    }
    parts.join("\n")
}

const GIT_STATUS_MAX_BYTES: usize = 64 * 1024;
const GIT_STATUS_MAX_LINES: usize = 80;

/// Collects fast, bounded, read-only git state in a single subprocess call
/// (`git status --porcelain=v2 --branch --untracked-files=normal -- .`).
/// Never blocks for more than `GIT_SUMMARY_TIMEOUT`; caps stdout reads at 64 KB.
pub(crate) async fn collect_workspace_git_summary(
    workspace_path: &str,
) -> Option<WorkspaceGitSummary> {
    if workspace_path.trim().is_empty() {
        return None;
    }
    let deadline = tokio::time::Instant::now() + GIT_SUMMARY_TIMEOUT;
    let summary = run_git_porcelain_v2(Path::new(workspace_path), deadline);
    tokio::time::timeout_at(deadline, summary)
        .await
        .ok()
        .flatten()
}

async fn read_git_status(stdout: impl tokio::io::AsyncRead + Unpin) -> Option<WorkspaceGitSummary> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

    let mut reader = BufReader::new(stdout.take(GIT_STATUS_MAX_BYTES as u64));
    let mut summary = WorkspaceGitSummary {
        status_truncated: true,
        ..Default::default()
    };
    let mut bytes = Vec::new();
    for _ in 0..GIT_STATUS_MAX_LINES {
        bytes.clear();
        if reader.read_until(b'\n', &mut bytes).await.ok()? == 0 {
            // At either cap we cannot prove EOF without reading past the budget.
            summary.status_truncated = reader.get_ref().limit() == 0;
            break;
        }
        let Some(record) = bytes.strip_suffix(b"\n") else {
            break;
        };
        let line = std::str::from_utf8(record).ok()?.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            if oid != "(initial)" && !oid.is_empty() {
                summary.baseline_commit_oid = Some(oid.to_owned());
            }
            continue;
        }
        if let Some(head) = line.strip_prefix("# branch.head ") {
            if !head.is_empty() {
                summary.branch = Some(head.to_owned());
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        summary.changed_count += 1;
        if summary.changed_paths.len() < MAX_GIT_STATUS_PATHS {
            let formatted = format_porcelain_v2_entry(line);
            summary
                .changed_paths
                .push(truncate_prefix_bytes(&formatted, 160));
        }
    }
    if summary.baseline_commit_oid.is_none() && summary.branch.is_none() {
        return None;
    }
    Some(summary)
}

fn format_porcelain_v2_entry(line: &str) -> String {
    if let Some(rest) = line.strip_prefix("? ") {
        return format!("?? {rest}");
    }
    if line.starts_with("1 ") {
        let mut parts = line.splitn(9, ' ');
        let _tag = parts.next();
        let xy = parts.next().unwrap_or("..");
        let path = parts.nth(6).unwrap_or("");
        if !path.is_empty() {
            return format!("{xy} {path}");
        }
    } else if line.starts_with("2 ") {
        let mut parts = line.splitn(10, ' ');
        let _tag = parts.next();
        let xy = parts.next().unwrap_or("..");
        let path = parts.nth(7).unwrap_or("");
        if !path.is_empty() {
            return format!("{xy} {path}");
        }
    } else if line.starts_with("u ") {
        let mut parts = line.splitn(11, ' ');
        let _tag = parts.next();
        let xy = parts.next().unwrap_or("UU");
        let path = parts.nth(8).unwrap_or("");
        if !path.is_empty() {
            return format!("{xy} {path}");
        }
    }
    line.to_owned()
}

async fn run_git_porcelain_v2(
    workspace: &Path,
    deadline: tokio::time::Instant,
) -> Option<WorkspaceGitSummary> {
    // A slow executable lookup must not exhaust the shared blocking pool.
    static STARTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = STARTS.acquire().await.ok()?;
    let mut cmd = tokio::process::Command::new("git");
    crate::local::native_git::clear_local_git_env(cmd.as_std_mut());
    // Let the cancellable child enter the workspace, including on a slow mount.
    cmd.arg("-C").arg(workspace);
    // A working directory alone only changes how Git prints paths. Scope both sides
    // of a rename before Git emits any path into the handoff context.
    cmd.args([
        "--no-optional-locks",
        "-c",
        "status.relativePaths=true",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
        "--",
        ".",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    // Dropping the set cancels queued starts. An in-progress spawn keeps its
    // permit until it returns and GroupedChild owns cleanup even after timeout.
    let mut starts = tokio::task::JoinSet::new();
    starts.spawn_blocking(move || {
        let _permit = permit;
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        wegent_subprocess::GroupedChild::spawn(&mut cmd).ok()
    });
    let Some(Ok(Some(mut child))) = starts.join_next().await else {
        return None;
    };
    let summary = read_git_status(child.take_stdout()?).await?;
    if !summary.status_truncated && !child.wait().await.ok()?.success() {
        return None;
    }
    Some(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn git_summary_deadline_includes_the_launch_queue() {
        use tokio::{sync::oneshot, time};

        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _home = crate::test_env::isolated_executor_home(root.path());
        let mut git = std::process::Command::new("git");
        crate::local::native_git::clear_local_git_env(&mut git);
        assert!(git
            .args(["init", "-q"])
            .arg(root.path())
            .status()
            .unwrap()
            .success());
        let path = root.path().to_str().unwrap();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .start_paused(true)
            .build()
            .unwrap()
            .block_on(async {
                let (entered, ready) = oneshot::channel();
                let (release, held) = oneshot::channel();
                let worker = tokio::task::spawn_blocking(move || {
                    entered.send(()).unwrap();
                    held.blocking_recv()
                });
                ready.await.unwrap();
                let mut pending = std::pin::pin!(collect_workspace_git_summary(path));
                assert!(futures_util::poll!(pending.as_mut()).is_pending());
                time::advance(GIT_SUMMARY_TIMEOUT).await;
                time::resume();
                assert!(time::timeout(GIT_SUMMARY_TIMEOUT, pending)
                    .await
                    .expect("Git summary waited for the occupied blocking worker")
                    .is_none());
                release.send(()).unwrap();
                worker.await.unwrap().unwrap();
                assert!(collect_workspace_git_summary(path).await.is_some());
            });
    }

    #[test]
    fn git_summary_scopes_cross_directory_renames_to_the_workspace_on_every_read() {
        use std::fs;

        crate::test_env::run_with_executor_home(async {
            let root = tempfile::tempdir().unwrap();
            let config = root.path().join("gitconfig");
            let _config =
                crate::test_env::ScalarEnv::set("GIT_CONFIG_GLOBAL", config.to_str().unwrap());
            let repo = root.path().join("repo");
            let workspace = repo.join("a/app");
            let sibling = repo.join("b/app");
            fs::create_dir_all(&workspace).unwrap();
            fs::create_dir_all(&sibling).unwrap();
            let git = |args: &[&str]| {
                let mut cmd = std::process::Command::new("git");
                crate::local::native_git::clear_local_git_env(&mut cmd);
                cmd.current_dir(&repo).args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                ]);
                assert!(cmd.args(args).status().unwrap().success(), "git {args:?}");
            };
            git(&["init", "-q"]);
            git(&["config", "status.relativePaths", "false"]);
            git(&["config", "core.quotePath", "false"]);
            fs::write(sibling.join("private.txt"), "first").unwrap();
            git(&["add", "."]);
            git(&["commit", "-qm", "initial"]);
            git(&["mv", "b/app/private.txt", "a/app/新 文件.txt"]);
            fs::write(sibling.join("outside.txt"), "second").unwrap();

            let path = workspace.to_str().unwrap();
            let summary = collect_workspace_git_summary(path).await.unwrap();
            let context_for = |summary: &WorkspaceGitSummary| {
                build_portable_handoff_context(
                    "task",
                    "codex",
                    "model",
                    "provider_switch",
                    &HandoffTranscript::default(),
                    Some(summary),
                    DEFAULT_HANDOFF_TOKEN_CAP,
                )
            };
            let context = context_for(&summary);
            assert!(summary.baseline_commit_oid.is_some());
            assert!(context
                .context_block
                .contains("Changed files (1 total):\n- A. 新 文件.txt"));
            assert!(!context.context_block.contains("private.txt"));
            git(&["mv", "a/app/新 文件.txt", "b/app/renamed.txt"]);
            let retry = collect_workspace_git_summary(path).await.unwrap();
            assert_eq!(retry.changed_count, 0);
            assert!(retry.changed_paths.is_empty());

            for n in 0..100 {
                fs::write(workspace.join(format!("file-{n:03}.txt")), "added").unwrap();
            }
            git(&["add", "--", "a/app"]);
            let large = collect_workspace_git_summary(path).await.unwrap();
            let context = context_for(&large).context_block;
            assert!(context.contains("Changed files (at least 78):"));
            assert!(context.contains("remaining count unknown"));
            assert!(!context.contains("more file(s)"));
            assert!(!context.contains("file-050.txt"));
            assert!(!context.contains("outside.txt"));

            // Split a multibyte filename at the byte cap. Only complete entries count.
            let mut status = b"# branch.head main\n? complete.txt\n? partial-".to_vec();
            status.resize(GIT_STATUS_MAX_BYTES - 1, b'x');
            status.extend_from_slice("新.txt\n".as_bytes());
            let partial = read_git_status(status.as_slice()).await.unwrap();
            let context = context_for(&partial).context_block;
            assert!(context.contains("Changed files (at least 1):\n- ?? complete.txt"));
            assert!(!context.contains("partial-"));
        });
    }

    #[test]
    fn hard_cap_holds_at_minimum_1024_tokens_with_extreme_inputs() {
        let huge_goal = "这是一个非常长的初始需求背景。".repeat(2_000);
        let mut turns = vec![HandoffTurnMessage {
            role: "user".into(),
            speaker_label: "User".into(),
            content: huge_goal,
            interrupted: false,
            outcome_summary: vec![],
            omitted_attachments: 0,
        }];
        for i in 0..50 {
            turns.push(HandoffTurnMessage {
                role: "assistant".into(),
                speaker_label: "Assistant · Claude".into(),
                content: format!("Turn {i}: {}", "detailed analysis ".repeat(40)),
                interrupted: false,
                outcome_summary: vec![format!("file(modified): src/mod_{i}.rs")],
                omitted_attachments: 0,
            });
        }
        let git = WorkspaceGitSummary {
            branch: Some("feature/portable-handoff".into()),
            baseline_commit_oid: Some("1f234a5a04abcdef123456".into()),
            changed_paths: (0..5_000)
                .map(|i| format!("M  src/very/deep/path/file_{i}.rs"))
                .collect(),
            changed_count: 5_000,
            status_truncated: false,
        };

        let built = build_portable_handoff_context(
            "task-cap-test",
            "claude_code",
            "Claude Sonnet",
            "provider_switch",
            &HandoffTranscript {
                turns,
                earlier_messages: 0,
            },
            Some(&git),
            MIN_HANDOFF_TOKEN_CAP,
        );
        assert!(
            built.metadata.estimated_tokens <= MIN_HANDOFF_TOKEN_CAP,
            "estimated {} exceeded cap {}",
            built.metadata.estimated_tokens,
            MIN_HANDOFF_TOKEN_CAP
        );
        assert!(built.metadata.omitted_turns > 0);
        assert!(built.metadata.included_workspace_diff);
        assert!(built.context_block.contains("Original Task Goal"));
    }

    #[test]
    fn strips_reasoning_and_attachments_while_keeping_interrupted_replies() {
        let messages = vec![
            json!({
                "role": "user",
                "content": "Review the API module",
                "attachments": [{"name": "diagram.png"}]
            }),
            json!({
                "role": "assistant",
                "status": "cancelled",
                "modelLabel": "Codex · GPT-5.4",
                "content": "Partial finding: missing lock guard on write path",
                "blocks": [
                    {"type": "reasoning", "content": "secret chain of thought"},
                    {"type": "command", "command": "cargo test --lib", "exitCode": 1}
                ],
                "fileChanges": [{"path": "executor/src/lib.rs", "kind": "modified"}]
            }),
        ];
        let transcript = extract_handoff_turns(&messages, 0);
        assert_eq!(transcript.turns.len(), 2);
        assert_eq!(transcript.turns[0].omitted_attachments, 1);
        assert!(transcript.turns[1].interrupted);

        let built = build_portable_handoff_context(
            "task-1",
            "codex",
            "Codex · GPT-5.4",
            "provider_switch",
            &transcript,
            None,
            DEFAULT_HANDOFF_TOKEN_CAP,
        );
        assert!(!built.context_block.contains("secret chain of thought"));
        assert!(built
            .context_block
            .contains("Partial finding: missing lock guard"));
        assert!(built.context_block.contains("(interrupted)"));
        assert!(built.context_block.contains("[1 attachment(s) omitted]"));
        assert!(built
            .context_block
            .contains("file(modified): executor/src/lib.rs"));
        assert_eq!(built.metadata.omitted_turns, 0);
    }
}

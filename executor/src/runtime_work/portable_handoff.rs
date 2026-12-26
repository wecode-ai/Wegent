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

#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspaceGitSummary {
    pub(crate) branch: Option<String>,
    pub(crate) baseline_commit_oid: Option<String>,
    pub(crate) changed_paths: Vec<String>,
    pub(crate) total_changed_count: usize,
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

/// Converts normalized transcript JSON messages into sanitized handoff turns.
/// Strips raw reasoning traces, raw tool JSON blobs, and binary attachments.
pub(crate) fn extract_handoff_turns(
    messages: &[Value],
    default_assistant_label: &str,
) -> Vec<HandoffTurnMessage> {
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
            message["modelLabel"]
                .as_str()
                .or_else(|| message["model_label"].as_str())
                .or_else(|| message["modelName"].as_str())
                .filter(|label| !label.trim().is_empty())
                .map(|label| format!("Assistant · {}", label.trim()))
                .unwrap_or_else(|| format!("Assistant · {default_assistant_label}"))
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
    turns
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
    turns: &[HandoffTurnMessage],
    git_summary: Option<&WorkspaceGitSummary>,
    requested_token_cap: usize,
) -> BuiltHandoffContext {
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
    if let Some(git) = git_summary.filter(|g| g.branch.is_some() || g.total_changed_count > 0) {
        let mut lines = Vec::new();
        lines.push("## Workspace State".to_owned());
        if let Some(branch) = git.branch.as_deref() {
            lines.push(format!("Branch: {branch}"));
        }
        if let Some(oid) = git.baseline_commit_oid.as_deref() {
            let short = &oid[..oid.len().min(12)];
            lines.push(format!("HEAD: {short}"));
        }
        if git.total_changed_count > 0 {
            lines.push(format!(
                "Changed files ({} total):",
                git.total_changed_count
            ));
            let shown = git.changed_paths.len().min(MAX_GIT_STATUS_PATHS);
            for path in git.changed_paths.iter().take(shown) {
                lines.push(format!("- {path}"));
            }
            if git.total_changed_count > shown {
                lines.push(format!(
                    "... and {} more file(s)",
                    git.total_changed_count - shown
                ));
            }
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

    let omitted_turns = turns.len().saturating_sub(included_turns);
    if omitted_turns > 0 && index_budget > 12 {
        let notice = format!(
            "[Omitted {omitted_turns} earlier turn(s) due to the {token_cap}-token handoff cap. \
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
/// (`git status --porcelain=v2 --branch --untracked-files=normal`).
/// Never blocks for more than `GIT_SUMMARY_TIMEOUT`; caps stdout reads at 64 KB.
pub(crate) async fn collect_workspace_git_summary(
    workspace_path: &str,
) -> Option<WorkspaceGitSummary> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    if !tokio::fs::metadata(path)
        .await
        .is_ok_and(|meta| meta.is_dir())
    {
        return None;
    }
    let status_raw = run_git_porcelain_v2(path).await?;
    let mut branch: Option<String> = None;
    let mut head_oid: Option<String> = None;
    let mut changed_paths = Vec::new();
    let mut total_changed_count = 0_usize;

    for line in status_raw.lines() {
        let line = line.trim_end();
        if line.is_empty() {
            continue;
        }
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            if oid != "(initial)" && !oid.is_empty() {
                head_oid = Some(oid.to_owned());
            }
            continue;
        }
        if let Some(head) = line.strip_prefix("# branch.head ") {
            if !head.is_empty() {
                branch = Some(head.to_owned());
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        total_changed_count += 1;
        if changed_paths.len() < MAX_GIT_STATUS_PATHS {
            let formatted = format_porcelain_v2_entry(line);
            changed_paths.push(truncate_prefix_bytes(&formatted, 160));
        }
    }
    if head_oid.is_none() && branch.is_none() {
        return None;
    }
    Some(WorkspaceGitSummary {
        branch,
        baseline_commit_oid: head_oid,
        changed_paths,
        total_changed_count,
    })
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

async fn run_git_porcelain_v2(workspace: &Path) -> Option<String> {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let mut cmd = tokio::process::Command::new("git");
    cmd.args([
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=normal",
    ])
    .current_dir(workspace)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;

    let read_fut = async move {
        let mut reader = BufReader::new(stdout);
        let mut collected = String::new();
        let mut line = String::new();
        let mut lines_read = 0_usize;
        while lines_read < GIT_STATUS_MAX_LINES && collected.len() < GIT_STATUS_MAX_BYTES {
            line.clear();
            let n = reader.read_line(&mut line).await.ok()?;
            if n == 0 {
                break;
            }
            let remaining = GIT_STATUS_MAX_BYTES.saturating_sub(collected.len());
            if line.len() > remaining {
                collected.push_str(&truncate_prefix_bytes(&line, remaining));
                break;
            }
            collected.push_str(&line);
            lines_read += 1;
        }
        if collected.is_empty() {
            let status = child.wait().await.ok()?;
            if !status.success() {
                return None;
            }
        } else {
            // Stop reading early once our line/byte cap is reached; kill_on_drop cleans up.
            let _ = child.kill().await;
        }
        Some(collected)
    };
    tokio::time::timeout(GIT_SUMMARY_TIMEOUT, read_fut)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
            total_changed_count: 5_000,
        };

        let built = build_portable_handoff_context(
            "task-cap-test",
            "claude_code",
            "Claude Sonnet",
            "provider_switch",
            &turns,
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
        let turns = extract_handoff_turns(&messages, "Codex");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].omitted_attachments, 1);
        assert!(turns[1].interrupted);

        let built = build_portable_handoff_context(
            "task-1",
            "codex",
            "Codex · GPT-5.4",
            "provider_switch",
            &turns,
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

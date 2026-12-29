// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Unified 4 host read-only MCP tools (`read_file`, `search_code`, `read_diff`,
//! `list_files`) shared across Codex and Claude Code deep supervisor evaluations.
//!
//! Security & performance guarantees:
//! - Clause #2 live re-verification BEFORE every tool call + abort polling inside loops.
//! - Pre-canonicalized roots (zero per-call `workspace.canonicalize()`).
//! - Matched-root prefix stripping so `extra_roots` never leak absolute host paths.
//! - Streaming `BufReader` line reads, bounded traversal (`MAX_VISITED_ENTRIES`,
//!   `MAX_QUEUE_DEPTH`, `MAX_SCANNED_BYTES`), zero-alloc ASCII case-insensitive search,
//!   and single JSON serialization.

use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    diff_collector::{
        collect_bounded_diff_with_abort, read_bounded_line, validate_git_ref_or_range, ReviewFiles,
    },
    sandbox::{
        is_binary_bytes, is_sensitive_path, is_skipped_dir_name, resolve_workspace_path_canonical,
        validate_relative_diff_path,
    },
    truncate_utf8_bytes, ReviewReadOnlySession, DEEP_LIST_FILES_MAX, DEEP_SEARCH_MAX_RESULTS,
    DEEP_SINGLE_FILE_MAX_LINES,
};

const MAX_FILES_SCANNED: usize = 1_500;
const MAX_VISITED_ENTRIES: usize = 10_000;
const MAX_QUEUE_DEPTH: usize = 4_096;
const MAX_SCANNED_BYTES: usize = 32 * 1024 * 1024;
const MAX_DIR_ENTRIES_READ: usize = 512;
const TOOL_CALL_DEADLINE: Duration = Duration::from_secs(4);
const JSON_ENVELOPE_RESERVE_BYTES: usize = 256;

pub(crate) fn tool_definitions() -> Value {
    json!([
        {
            "name": "read_file",
            "description": "Read a bounded slice of a UTF-8 file inside the authorized workspace (max 200 lines / 16KB per call). Sensitive files and symlinks escaping the workspace are blocked.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "minLength": 1, "maxLength": 1024 },
                    "startLine": { "type": "integer", "minimum": 1 },
                    "endLine": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "search_code",
            "description": "Search UTF-8 workspace files for a literal substring (case-sensitive or insensitive). Skips sensitive, binary, and ignored directories (max 50 matches / 16KB).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "minLength": 1, "maxLength": 256 },
                    "path": { "type": "string", "maxLength": 1024 },
                    "caseInsensitive": { "type": "boolean" },
                    "maxResults": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }
        },
        {
            "name": "read_diff",
            "description": "Read a bounded, denylist-filtered git diff for the workspace (baseline..HEAD + uncommitted changes, or an explicit commit range / path filter; max 16KB).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "commitRange": { "type": "string", "maxLength": 200 },
                    "path": { "type": "string", "maxLength": 1024 }
                }
            }
        },
        {
            "name": "list_files",
            "description": "List non-sensitive files/directories inside the authorized workspace (max 100 entries).",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": { "type": "string", "maxLength": 1024 },
                    "maxEntries": { "type": "integer", "minimum": 1, "maximum": 100 }
                }
            }
        }
    ])
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadFileArgs {
    path: String,
    #[serde(default)]
    start_line: Option<usize>,
    #[serde(default)]
    end_line: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchCodeArgs {
    query: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    case_insensitive: bool,
    #[serde(default)]
    max_results: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadDiffArgs {
    #[serde(default)]
    commit_range: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListFilesArgs {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    max_entries: Option<usize>,
}

/// Release the reservation on unwind. Both success and failure settle the actual text.
struct ByteReservationGuard<'a> {
    session: &'a ReviewReadOnlySession,
    reserved: usize,
    settled: bool,
}

impl<'a> ByteReservationGuard<'a> {
    fn settle(mut self, actual: usize) {
        self.session.finish_call(self.reserved, actual);
        self.settled = true;
    }
}

impl Drop for ByteReservationGuard<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.session.finish_call(self.reserved, 0);
        }
    }
}

pub(crate) fn exhausted_budget(session: &ReviewReadOnlySession) -> String {
    session.budget_notice(json!({
        "budgetExhausted": true,
        "callsUsed": session.calls_used(),
        "bytesUsed": session.bytes_used(),
        "message": "Read-only inspection budget reached (max 24 calls / 64KB). Finalize your supervisor evaluation now using the evidence already gathered."
    }).to_string())
}

/// Executes one read-only host tool call under Clause #2 live re-verification
/// and per-call + cumulative session budgets, returning the already-serialized
/// JSON string (single serialization) so callers do not serialize twice.
pub(crate) fn execute_tool_json(
    session: &ReviewReadOnlySession,
    tool_name: &str,
    arguments: &Value,
) -> Result<String, String> {
    let Some(reserved_bytes) = session.reserve_call() else {
        return Ok(exhausted_budget(session));
    };
    let guard = ByteReservationGuard {
        session,
        reserved: reserved_bytes,
        settled: false,
    };
    let output = run_tool(session, tool_name, arguments, reserved_bytes).map_err(|mut message| {
        let (prefix, _) = truncate_utf8_bytes(&message, reserved_bytes);
        message.truncate(prefix.len());
        message
    });
    let bytes = match &output {
        Ok(text) | Err(text) => text.len(),
    };
    guard.settle(bytes);
    output
}

fn run_tool(
    session: &ReviewReadOnlySession,
    tool_name: &str,
    arguments: &Value,
    reserved_bytes: usize,
) -> Result<String, String> {
    session.verify_before_call()?;
    let call_budget = reserved_bytes.saturating_sub(JSON_ENVELOPE_RESERVE_BYTES);
    let result = match tool_name {
        "read_file" => {
            let args: ReadFileArgs = serde_json::from_value(arguments.clone())
                .map_err(|e| format!("Invalid read_file arguments: {e}"))?;
            exec_read_file(session, args, call_budget)?
        }
        "search_code" => {
            let args: SearchCodeArgs = serde_json::from_value(arguments.clone())
                .map_err(|e| format!("Invalid search_code arguments: {e}"))?;
            exec_search_code(session, args, call_budget)?
        }
        "read_diff" => serde_json::from_value::<ReadDiffArgs>(arguments.clone())
            .map_err(|e| format!("Invalid read_diff arguments: {e}"))
            .and_then(|args| exec_read_diff(session, args, call_budget))
            .inspect_err(|_| session.abort())?,
        "list_files" => {
            let args: ListFilesArgs = serde_json::from_value(arguments.clone())
                .map_err(|e| format!("Invalid list_files arguments: {e}"))?;
            exec_list_files(session, args, call_budget)?
        }
        _ => return Err(format!("Unknown read-only tool: {tool_name}")),
    };

    let mut serialized = result.to_string();
    // Enforce hard post-serialization bound so JSON escaping (quotes/backslashes/control chars)
    // can never overshoot `reserved_bytes` or push `bytes_used` past `max_cumulative_bytes`.
    if serialized.len() > reserved_bytes {
        let fallback = json!({
            "truncated": true,
            "budgetClamped": true,
            "message": "Tool output exceeded remaining read-only byte budget after JSON encoding; request a narrower line range or path."
        });
        let fallback_text = fallback.to_string();
        serialized = if fallback_text.len() <= reserved_bytes {
            fallback_text
        } else {
            r#"{"truncated":true}"#.to_owned()
        };
    }
    Ok(serialized)
}

#[cfg(test)]
pub(crate) fn execute_tool(
    session: &ReviewReadOnlySession,
    tool_name: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let text = execute_tool_json(session, tool_name, arguments)?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn exec_read_file(
    session: &ReviewReadOnlySession,
    args: ReadFileArgs,
    call_budget: usize,
) -> Result<Value, String> {
    let (canonical, matched_root, display_path) =
        resolve_workspace_path_canonical(&session.canonical_roots, &args.path, false)?;
    let files = ReviewFiles::for_path(session, &matched_root, &canonical)?;
    if !files.allows(
        canonical
            .strip_prefix(&matched_root)
            .map_err(|_| "Invalid review path")?,
        false,
    ) {
        return Err("File is outside the selected review scope".into());
    }
    let file = super::sandbox::open_regular_file(&canonical, 2 * 1024 * 1024)
        .map_err(|_| format!("Unable to read regular file within 2MB limit: {display_path}"))?;
    let mut reader = BufReader::with_capacity(8192, file.take(2 * 1024 * 1024));
    if is_binary_bytes(reader.fill_buf().map_err(|_| "Unable to inspect file")?) {
        return Err(format!(
            "Binary file is not supported for read-only text inspection: {display_path}"
        ));
    }
    let start_1 = args.start_line.unwrap_or(1).max(1);
    let max_end_1 = start_1.saturating_add(DEEP_SINGLE_FILE_MAX_LINES - 1);
    let requested_end_1 = args
        .end_line
        .unwrap_or(max_end_1)
        .max(start_1)
        .min(max_end_1);

    let mut content = String::new();
    let mut line_no = 0usize;
    let mut lines_emitted = 0usize;
    let mut truncated_by_bytes = false;
    let mut has_more_lines = false;
    let mut buf = Vec::new();

    let max_line_bytes = call_budget.saturating_add(1).max(256);
    loop {
        if session.is_aborted() {
            return Err("Supervisor read-only session was aborted".to_owned());
        }
        let (bytes_read, line_truncated) = read_bounded_line(&mut reader, &mut buf, max_line_bytes)
            .map_err(|_| format!("Unable to read file: {display_path}"))?;
        if bytes_read == 0 {
            break;
        }
        line_no += 1;
        if line_no < start_1 {
            continue;
        }
        if line_no > requested_end_1 || truncated_by_bytes {
            has_more_lines = true;
            break;
        }
        while matches!(buf.last(), Some(b'\n' | b'\r')) {
            buf.pop();
        }
        let line_str = String::from_utf8_lossy(&buf);
        let formatted = format!("{line_no}: {line_str}\n");
        if line_truncated || content.len().saturating_add(formatted.len()) > call_budget {
            let remaining = call_budget.saturating_sub(content.len());
            if remaining > 0 {
                let (prefix, _) = truncate_utf8_bytes(&formatted, remaining);
                content.push_str(prefix);
            }
            truncated_by_bytes = true;
            has_more_lines = true;
            break;
        }
        content.push_str(&formatted);
        lines_emitted += 1;
    }

    Ok(json!({
        "path": display_path,
        "startLine": start_1,
        "endLine": if lines_emitted == 0 { start_1 } else { start_1 + lines_emitted - 1 },
        "truncated": truncated_by_bytes || has_more_lines,
        "content": content,
    }))
}

fn review_child(
    entry: fs::DirEntry,
    root: &Path,
    files: &ReviewFiles,
) -> Result<Option<(PathBuf, bool)>, String> {
    let kind = entry
        .file_type()
        .map_err(|_| "Cannot inspect workspace entry")?;
    let is_dir = kind.is_dir();
    if kind.is_symlink() || (is_dir && is_skipped_dir_name(&entry.file_name().to_string_lossy())) {
        return Ok(None);
    }
    let path = entry.path();
    let relative = path.strip_prefix(root).map_err(|_| "Invalid review path")?;
    if is_sensitive_path(relative) || !files.allows(relative, is_dir) {
        return Ok(None);
    }
    Ok(Some((path, is_dir)))
}

fn exec_search_code(
    session: &ReviewReadOnlySession,
    args: SearchCodeArgs,
    call_budget: usize,
) -> Result<Value, String> {
    let query = args.query.trim();
    if query.is_empty() {
        return Err("search_code query must not be empty".to_owned());
    }
    let root_rel = args.path.as_deref().unwrap_or(".");
    let (search_root, matched_root, _) =
        resolve_workspace_path_canonical(&session.canonical_roots, root_rel, true)?;
    let files = ReviewFiles::for_path(session, &matched_root, &search_root)?;
    let max_results = args
        .max_results
        .unwrap_or(DEEP_SEARCH_MAX_RESULTS)
        .clamp(1, DEEP_SEARCH_MAX_RESULTS);
    let ascii_ci_needle =
        (args.case_insensitive && query.is_ascii()).then(|| query.to_ascii_lowercase());
    let unicode_ci_needle =
        (args.case_insensitive && ascii_ci_needle.is_none()).then(|| query.to_lowercase());
    let mut ascii_scratch = String::new();
    let deadline = Instant::now() + TOOL_CALL_DEADLINE;

    let mut matches: Vec<Value> = Vec::new();
    let mut approx_bytes = 0usize;
    let mut truncated = false;
    let mut files_scanned = 0usize;
    let mut remaining_entries = MAX_VISITED_ENTRIES;
    let mut scanned_bytes = 0usize;

    let mut queue = VecDeque::new();
    let relative = search_root
        .strip_prefix(&matched_root)
        .map_err(|_| "Invalid review path")?;
    let root_is_dir = search_root.is_dir();
    if files.allows(relative, root_is_dir) {
        queue.push_back((search_root, root_is_dir));
    }

    while let Some((dir_or_file, is_dir)) = queue.pop_front() {
        if session.is_aborted() {
            return Err("Supervisor read-only session was aborted".to_owned());
        }
        if Instant::now() >= deadline
            || matches.len() >= max_results
            || approx_bytes >= call_budget
            || files_scanned >= MAX_FILES_SCANNED
            || scanned_bytes >= MAX_SCANNED_BYTES
        {
            truncated = true;
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&dir_or_file) else {
            continue;
        };
        if meta.file_type().is_symlink() || meta.is_dir() != is_dir {
            continue;
        }
        if is_dir {
            if remaining_entries == 0 {
                truncated = true;
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir_or_file) else {
                continue;
            };
            let mut children = Vec::new();
            let limit = remaining_entries.min(MAX_DIR_ENTRIES_READ + 1);
            for (index, entry) in entries.take(limit).enumerate() {
                // Charge each directory entry once, even when it is filtered out.
                remaining_entries -= 1;
                if session.is_aborted() {
                    return Err("Supervisor read-only session was aborted".to_owned());
                }
                if index == MAX_DIR_ENTRIES_READ || Instant::now() >= deadline {
                    truncated = true;
                    break;
                }
                let Ok(entry) = entry else {
                    truncated = true;
                    continue;
                };
                if let Some(child) = review_child(entry, &matched_root, &files)? {
                    children.push(child);
                }
            }
            truncated |= remaining_entries == 0;
            children.sort();
            for child in children {
                if queue.len() >= MAX_QUEUE_DEPTH {
                    truncated = true;
                    break;
                }
                queue.push_back(child);
            }
            continue;
        }
        if !meta.is_file() || meta.len() > 512 * 1024 {
            continue;
        }
        let Ok(rel) = dir_or_file.strip_prefix(&matched_root) else {
            continue;
        };
        let Ok(mut file) = super::sandbox::open_regular_file(&dir_or_file, 512 * 1024) else {
            continue;
        };
        // Probe first 8 KiB before reading the full file or charging `scanned_bytes` so
        // binary assets (< 512 KiB) never exhaust the scan budget.
        let mut probe = vec![0u8; 8 * 1024];
        let Ok(probe_len) = file.read(&mut probe) else {
            continue;
        };
        probe.truncate(probe_len);
        if is_binary_bytes(&probe) {
            continue;
        }
        files_scanned += 1;
        let mut bytes = probe;
        if file
            .take((512 * 1024usize).saturating_sub(bytes.len()) as u64)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        scanned_bytes = scanned_bytes.saturating_add(bytes.len());
        let text = String::from_utf8_lossy(&bytes);
        let display_rel = rel.to_string_lossy().replace('\\', "/");
        for (idx, line) in text.lines().enumerate() {
            if (idx & 63) == 63 {
                if session.is_aborted() {
                    return Err("Supervisor read-only session was aborted".to_owned());
                }
                if Instant::now() >= deadline {
                    truncated = true;
                    break;
                }
            }
            let matched = if let Some(lower) = ascii_ci_needle.as_deref() {
                // Reusable scratch buffer + Two-Way O(|line|) substring search.
                ascii_scratch.clear();
                ascii_scratch.push_str(line);
                ascii_scratch.make_ascii_lowercase();
                ascii_scratch.contains(lower)
            } else if let Some(lower) = unicode_ci_needle.as_deref() {
                line.to_lowercase().contains(lower)
            } else {
                line.contains(query)
            };
            if !matched {
                continue;
            }
            let (snippet, _) = truncate_utf8_bytes(line.trim(), 240);
            let entry_len = display_rel.len() + snippet.len() + 48;
            if approx_bytes.saturating_add(entry_len) > call_budget {
                truncated = true;
                break;
            }
            approx_bytes += entry_len;
            matches.push(json!({
                "path": display_rel,
                "line": idx + 1,
                "text": snippet,
            }));
            if matches.len() >= max_results {
                truncated = true;
                break;
            }
        }
    }

    Ok(json!({
        "query": query,
        "matches": matches,
        "truncated": truncated || files.truncated,
    }))
}

fn exec_read_diff(
    session: &ReviewReadOnlySession,
    args: ReadDiffArgs,
    call_budget: usize,
) -> Result<Value, String> {
    let mut targets = session.targets.clone();
    if let Some(range) = args
        .commit_range
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_git_ref_or_range(range)?;
        targets.commit_range = Some(range.to_owned());
    }
    if let Some(path) = args
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // Validate lexically against workspace root so deleted files in git diff work too.
        let safe = validate_relative_diff_path(path)?;
        targets.file_paths = vec![safe];
    }
    let diff_budget = call_budget.saturating_sub(256);
    if diff_budget == 0 {
        return Ok(json!({
            "strategy": "budget_exhausted",
            "changedFiles": [],
            "totalChangedFiles": 0,
            "diff": "",
            "truncated": true,
            "omittedSensitiveFiles": 0,
        }));
    }
    let snapshot = collect_bounded_diff_with_abort(
        session
            .canonical_roots
            .first()
            .ok_or("Workspace root is unavailable")?,
        session.baseline_commit_oid.as_deref(),
        &targets,
        diff_budget,
        Some(Arc::clone(&session.aborted)),
    )?;
    Ok(json!(snapshot))
}

fn exec_list_files(
    session: &ReviewReadOnlySession,
    args: ListFilesArgs,
    call_budget: usize,
) -> Result<Value, String> {
    let target_rel = args.path.as_deref().unwrap_or(".");
    let (root, matched_root, display_root) =
        resolve_workspace_path_canonical(&session.canonical_roots, target_rel, true)?;
    if !root.is_dir() {
        return Err(format!("Path is not a directory: {display_root}"));
    }
    let files = ReviewFiles::for_path(session, &matched_root, &root)?;
    let max_entries = args
        .max_entries
        .unwrap_or(DEEP_LIST_FILES_MAX)
        .clamp(1, DEEP_LIST_FILES_MAX);

    let mut entries = Vec::new();
    let mut approx_bytes = 0usize;
    let mut truncated = false;
    let mut queue = VecDeque::new();
    queue.push_back((root, 0usize));
    const MAX_DEPTH: usize = 4;
    let deadline = Instant::now() + TOOL_CALL_DEADLINE;

    while let Some((dir, depth)) = queue.pop_front() {
        if session.is_aborted() {
            return Err("Supervisor read-only session was aborted".to_owned());
        }
        if Instant::now() >= deadline {
            truncated = true;
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<(PathBuf, bool)> = Vec::new();
        let mut dir_seen = 0usize;
        for entry in read_dir.take(MAX_DIR_ENTRIES_READ + 1).flatten() {
            dir_seen += 1;
            if dir_seen > MAX_DIR_ENTRIES_READ {
                truncated = true;
                break;
            }
            if let Some(child) = review_child(entry, &matched_root, &files)? {
                children.push(child);
            }
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));
        for (child, is_dir) in children {
            if entries.len() >= max_entries || approx_bytes >= call_budget {
                truncated = true;
                break;
            }
            let Ok(rel): Result<&Path, _> = child.strip_prefix(&matched_root) else {
                continue;
            };
            let display = rel.to_string_lossy().replace('\\', "/");
            let kind = if is_dir { "dir" } else { "file" };
            approx_bytes += display.len() + 32;
            entries.push(json!({ "path": display, "kind": kind }));
            if is_dir && depth + 1 < MAX_DEPTH && queue.len() < MAX_QUEUE_DEPTH {
                queue.push_back((child, depth + 1));
            }
        }
        if truncated {
            break;
        }
    }

    Ok(json!({
        "root": display_root,
        "entries": entries,
        "truncated": truncated || files.truncated,
    }))
}

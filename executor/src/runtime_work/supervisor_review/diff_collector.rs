// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Commit-aware, streaming, fail-closed denylist-filtered diff collection for Fast
//! and Deep supervisor evaluations.
//!
//! Guarantees:
//! - Deterministic `git diff` headers (`-c core.quotepath=false`, `--src-prefix=a/`,
//!   `--dst-prefix=b/`, `--no-textconv`) with **fail-closed** hunk filtering: any
//!   unparseable header is dropped, never passed through.
//! - Scoped strictly to `workspace` (`-- .`) so subdirectory workspaces never diff
//!   sibling repositories, and short-circuits when all explicit `filePaths` are denied.
//! - Streaming stdout reads with hard byte cap (`budget_bytes + 4 KiB`), 5-second
//!   wall-clock timeout, and abort polling so giant diffs or stalled git processes
//!   are killed immediately without memory amplification.
//! - `O(1)` `HashSet` file deduplication and bounded `File::take` reads for opted-in
//!   untracked files.

use std::{
    collections::HashSet,
    io::{self, BufRead, BufReader, Read},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;

use super::{
    sandbox::{
        is_binary_bytes, is_sensitive_path, resolve_workspace_path_canonical,
        validate_relative_diff_path,
    },
    truncate_utf8_bytes, ReviewTargets, FAST_MAX_FILES,
};

const GIT_DIFF_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_REV_PARSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_UNTRACKED_INSPECTED: usize = 256;
const DEFAULT_LOCKFILE_EXCLUDES: &[&str] = &[
    ":(exclude)pnpm-lock.yaml",
    ":(exclude)package-lock.json",
    ":(exclude)Cargo.lock",
    ":(exclude)yarn.lock",
    ":(exclude)poetry.lock",
    ":(exclude)*.lock",
];

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BoundedDiffSnapshot {
    pub(crate) strategy: String,
    pub(crate) changed_files: Vec<String>,
    pub(crate) total_changed_files: usize,
    pub(crate) diff: String,
    pub(crate) truncated: bool,
    pub(crate) omitted_sensitive_files: usize,
}

/// Validates a git ref or commit range (`a..b`, `HEAD~3..HEAD`, OID, branch name)
/// and strictly rejects leading `-` (flag injection), `:` (git tree-ish path scoping
/// such as `HEAD:secrets` that would strip directory prefixes), whitespace, NUL, or
/// shell metachars.
pub(crate) fn validate_git_ref_or_range(range: &str) -> Result<(), String> {
    let trimmed = range.trim();
    if trimmed.is_empty() || trimmed.len() > 200 || trimmed.starts_with('-') {
        return Err("Invalid git commit range".to_owned());
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'^' | b'~' | b'@' | b'-')
    }) {
        return Err("Invalid characters in git commit range".to_owned());
    }
    if trimmed.contains("..") {
        let parts: Vec<&str> = trimmed.split("..").collect();
        if parts.iter().any(|p| p.starts_with('-')) {
            return Err("Invalid git commit range component".to_owned());
        }
    }
    Ok(())
}

/// RAII watchdog that kills a spawned `git` child process if `deadline` elapses or
/// `abort` is triggered while the caller is blocked in synchronous stdout reads.
struct ChildWatchdog {
    child: Arc<Mutex<Option<Child>>>,
    signal: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl ChildWatchdog {
    fn start(
        child: Child,
        deadline: Instant,
        abort: Option<Arc<AtomicBool>>,
    ) -> Result<Self, String> {
        let child_slot = Arc::new(Mutex::new(Some(child)));
        let signal = Arc::new((Mutex::new(false), Condvar::new()));
        let child_for_thread = Arc::clone(&child_slot);
        let signal_for_thread = Arc::clone(&signal);
        let handle = std::thread::Builder::new()
            .name("supervisor-git-watchdog".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*signal_for_thread;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                while !*done {
                    if abort
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::Acquire))
                    {
                        break;
                    }
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let wait_for = if abort.is_some() {
                        deadline
                            .saturating_duration_since(now)
                            .min(Duration::from_millis(50))
                    } else {
                        deadline.saturating_duration_since(now)
                    };
                    let (guard, _) = cvar
                        .wait_timeout(done, wait_for)
                        .unwrap_or_else(|e| e.into_inner());
                    done = guard;
                }
                if !*done {
                    if let Ok(mut guard) = child_for_thread.lock() {
                        if let Some(child) = guard.as_mut() {
                            let _ = child.kill();
                        }
                    }
                }
            });
        let mut watcher = Self {
            child: child_slot,
            signal,
            handle: None,
        };
        watcher.handle = Some(handle.map_err(|err| format!("Cannot start Git watchdog: {err}"))?);
        Ok(watcher)
    }

    fn kill_now(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.as_mut() {
                let _ = child.kill();
            }
        }
    }

    fn stop_for_budget(&self) -> Result<bool, String> {
        let mut slot = self
            .child
            .lock()
            .map_err(|_| "Git review process lock failed")?;
        let child = slot.as_mut().ok_or("Missing Git process")?;
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Ok(false);
        }
        child.kill().map_err(|err| err.to_string())?;
        Ok(true)
    }

    fn finish(self) -> Option<std::process::ExitStatus> {
        // EOF does not mean the process exited. Keep the watchdog running and
        // release the child lock between checks so cancellation can still kill it.
        loop {
            {
                let mut child = self.child.lock().ok()?;
                if let Some(status) = child.as_mut()?.try_wait().ok()? {
                    child.take();
                    return Some(status);
                }
            }
            std::thread::park_timeout(Duration::from_millis(2));
        }
    }
}

impl Drop for ChildWatchdog {
    fn drop(&mut self) {
        self.kill_now();
        {
            let (lock, cvar) = &*self.signal;
            let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
            *done = true;
            cvar.notify_all();
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.wait();
            }
        }
    }
}

/// Reads one `\n`-terminated line into `out` up to `max_bytes`, discarding any trailing
/// bytes of an overlong line so a single minified line cannot amplify memory usage.
pub(super) fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    out: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<(usize, bool)> {
    out.clear();
    let mut total_read = 0usize;
    let mut line_truncated = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok((total_read, line_truncated));
        }
        let newline_pos = available.iter().position(|&b| b == b'\n');
        let consume_len = newline_pos.map_or(available.len(), |pos| pos + 1);
        total_read = total_read.saturating_add(consume_len);
        if out.len() < max_bytes {
            let keep = consume_len.min(max_bytes - out.len());
            out.extend_from_slice(&available[..keep]);
            if keep < consume_len {
                line_truncated = true;
            }
        } else {
            line_truncated = true;
        }
        reader.consume(consume_len);
        if newline_pos.is_some() {
            return Ok((total_read, line_truncated));
        }
    }
}

// A parent Git process can otherwise redirect both the diff and the tracked-file list.
pub(super) fn review_git(workspace: &Path) -> Command {
    let mut git = Command::new("git");
    crate::local::native_git::clear_local_git_env(&mut git);
    git.current_dir(workspace);
    git
}

/// Resolves the workspace's current `HEAD` commit OID if inside a git repository.
pub(crate) fn resolve_head_commit_oid(workspace: &Path) -> Option<String> {
    resolve_head_commit_oid_with_abort(workspace, Instant::now() + GIT_REV_PARSE_TIMEOUT, None)
}

fn resolve_head_commit_oid_with_abort(
    workspace: &Path,
    deadline: Instant,
    abort: Option<Arc<AtomicBool>>,
) -> Option<String> {
    if Instant::now() >= deadline
        || abort
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    {
        return None;
    }
    let mut child = review_git(workspace)
        .args(["rev-parse", "--verify", "HEAD"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let effective_deadline = deadline.min(Instant::now() + GIT_REV_PARSE_TIMEOUT);
    let watchdog = ChildWatchdog::start(child, effective_deadline, abort).ok()?;
    let mut buf = Vec::with_capacity(64);
    let _ = stdout.by_ref().take(128).read_to_end(&mut buf);
    let status = watchdog.finish()?;
    if !status.success() {
        return None;
    }
    let oid = String::from_utf8_lossy(&buf).trim().to_owned();
    if oid.len() >= 7 && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(oid)
    } else {
        None
    }
}

#[cfg(test)]
pub(crate) fn collect_bounded_diff(
    workspace: &Path,
    baseline_commit_oid: Option<&str>,
    targets: &ReviewTargets,
    budget_bytes: usize,
) -> Result<BoundedDiffSnapshot, String> {
    collect_bounded_diff_with_abort(workspace, baseline_commit_oid, targets, budget_bytes, None)
}

/// Collects a bounded, fail-closed denylist-filtered diff snapshot for `workspace`.
pub(crate) fn collect_bounded_diff_with_abort(
    workspace: &Path,
    baseline_commit_oid: Option<&str>,
    targets: &ReviewTargets,
    budget_bytes: usize,
    abort: Option<Arc<AtomicBool>>,
) -> Result<BoundedDiffSnapshot, String> {
    let explicit = targets.commit_range.is_some()
        || !targets.file_paths.is_empty()
        || targets.include_untracked;
    if !workspace.is_dir() {
        if explicit {
            return Err("Git review workspace is unavailable".into());
        }
        return Ok(BoundedDiffSnapshot {
            strategy: "no_workspace".into(),
            ..Default::default()
        });
    }
    // General supervision also runs in plain directories without a repository.
    if !explicit && baseline_commit_oid.is_none() {
        let mut repository = false;
        for dir in workspace.ancestors() {
            if dir.join(".git").try_exists().map_err(|e| e.to_string())? {
                repository = true;
                break;
            }
        }
        if !repository {
            return Ok(BoundedDiffSnapshot {
                strategy: "no_repository".into(),
                ..Default::default()
            });
        }
    }

    let mut omitted_sensitive_files = 0usize;
    let mut safe_file_filters = Vec::new();
    for raw in &targets.file_paths {
        match validate_relative_diff_path(raw) {
            Ok(safe) => safe_file_filters.push(safe),
            Err(_) => omitted_sensitive_files += 1,
        }
    }
    // Fail closed: if caller explicitly requested ONLY denied/invalid filePaths, never
    // drop the filter and dump the whole repository.
    if !targets.file_paths.is_empty() && safe_file_filters.is_empty() {
        if targets.commit_range.is_some() {
            return Err("No readable paths in requested Git range".into());
        }
        return Ok(BoundedDiffSnapshot {
            strategy: "filtered_empty".to_owned(),
            omitted_sensitive_files,
            ..Default::default()
        });
    }

    let deadline = Instant::now() + GIT_DIFF_TIMEOUT;
    let mut changed_files: Vec<String> = Vec::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut filtered_diff = String::new();
    let mut stream_truncated = false;
    let hard_cap = budget_bytes.saturating_add(4 * 1024);

    let mut run_section = |label: &str, args: &[&str]| -> Result<(), String> {
        check_git_deadline(deadline, abort.as_deref())?;
        if filtered_diff.len() >= hard_cap {
            stream_truncated = true;
            return Ok(());
        }
        let remaining_cap = hard_cap.saturating_sub(filtered_diff.len());
        let sec = stream_filtered_git_diff(
            workspace,
            args,
            &safe_file_filters,
            remaining_cap,
            deadline,
            abort.clone(),
        )?;
        omitted_sensitive_files += sec.omitted;
        stream_truncated |= sec.truncated;
        for f in sec.files {
            if seen_files.insert(f.clone()) {
                changed_files.push(f);
            }
        }
        if !sec.text.is_empty() {
            if !filtered_diff.is_empty() {
                filtered_diff.push('\n');
            }
            filtered_diff.push_str(&format!("# section: {label}\n"));
            filtered_diff.push_str(&sec.text);
        }
        Ok(())
    };

    let strategy;
    if let Some(range) = targets.commit_range.as_deref() {
        validate_git_ref_or_range(range)?;
        strategy = format!("commit_range:{range}");
        run_section("commit_range", &[range])?;
    } else {
        let mut has_new_commits = false;
        if let Some(base) = baseline_commit_oid {
            validate_git_ref_or_range(base)?;
            let head = resolve_head_commit_oid_with_abort(workspace, deadline, abort.clone())
                .ok_or("Cannot resolve Git HEAD for review")?;
            if base != head {
                run_section("committed_since_baseline", &[&format!("{base}..{head}")])?;
                has_new_commits = true;
            }
        }
        run_section("staged", &["--cached"])?;
        run_section("unstaged", &[])?;
        strategy = if has_new_commits {
            "baseline_commits_and_working_tree".to_owned()
        } else {
            "working_tree".to_owned()
        };
    }

    // Untracked files are NEVER included unless explicitly opted in.
    if targets.include_untracked {
        let (untracked_files, untracked_snippets, skipped, truncated) = collect_opted_in_untracked(
            workspace,
            &safe_file_filters,
            (budget_bytes / 3).max(1024),
            deadline,
            abort,
        )?;
        stream_truncated |= truncated;
        omitted_sensitive_files += skipped;
        for f in untracked_files {
            if seen_files.insert(f.clone()) {
                changed_files.push(f);
            }
        }
        if !untracked_snippets.is_empty() {
            if !filtered_diff.is_empty() {
                filtered_diff.push('\n');
            }
            filtered_diff.push_str("# section: untracked (explicitly opted-in)\n");
            filtered_diff.push_str(&untracked_snippets);
        }
    }

    let total_changed_files = changed_files.len();
    let files_truncated = total_changed_files > FAST_MAX_FILES;
    if files_truncated {
        changed_files.truncate(FAST_MAX_FILES);
    }

    let (bounded_text, text_truncated) = truncate_utf8_bytes(&filtered_diff, budget_bytes);
    let mut diff = bounded_text.to_owned();
    let any_text_trunc = text_truncated || stream_truncated;
    if any_text_trunc {
        let marker = "\n...[diff truncated to budget]";
        let keep = budget_bytes.saturating_sub(marker.len());
        let (prefix, _) = truncate_utf8_bytes(&filtered_diff, keep);
        diff = format!("{prefix}{marker}");
    }

    Ok(BoundedDiffSnapshot {
        strategy,
        changed_files,
        total_changed_files,
        diff,
        truncated: files_truncated || any_text_trunc,
        omitted_sensitive_files,
    })
}

fn check_git_deadline(deadline: Instant, abort: Option<&AtomicBool>) -> Result<(), String> {
    if abort.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return Err("Git review cancelled".into());
    }
    if Instant::now() >= deadline {
        return Err("Git review timed out".into());
    }
    Ok(())
}

fn finish_git(
    watchdog: ChildWatchdog,
    budget_stop: bool,
    deadline: Instant,
    abort: Option<&AtomicBool>,
) -> Result<(), String> {
    let stopped = budget_stop && watchdog.stop_for_budget()?;
    let status = watchdog.finish().ok_or("Cannot wait for Git review")?;
    check_git_deadline(deadline, abort)?;
    #[cfg(unix)]
    let stopped =
        stopped && std::os::unix::process::ExitStatusExt::signal(&status) == Some(libc::SIGKILL);
    if !stopped && !status.success() {
        return Err(format!("Git review failed ({status})"));
    }
    Ok(())
}

#[test]
fn budget_does_not_mask_an_already_failed_git_process() {
    let repo = tempfile::tempdir().unwrap();
    let mut git = review_git(repo.path())
        .args(["diff", "HEAD~987654..HEAD", "--"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert!(!git.wait().unwrap().success());
    let deadline = Instant::now() + GIT_DIFF_TIMEOUT;
    let watchdog = ChildWatchdog::start(git, deadline, None).unwrap();
    assert!(finish_git(watchdog, true, deadline, None).is_err());
}

struct StreamedDiffSection {
    files: Vec<String>,
    text: String,
    omitted: usize,
    truncated: bool,
}

fn stream_filtered_git_diff(
    workspace: &Path,
    args: &[&str],
    file_filters: &[String],
    max_kept_bytes: usize,
    deadline: Instant,
    abort: Option<Arc<AtomicBool>>,
) -> Result<StreamedDiffSection, String> {
    let mut cmd = review_git(workspace);
    if !file_filters.is_empty() {
        cmd.arg("--literal-pathspecs");
    }
    cmd.args([
        "-c",
        "core.quotepath=false",
        "diff",
        "--relative",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
    ])
    .args(args)
    .arg("--");
    if file_filters.is_empty() {
        // Scope strictly to workspace subtree and exclude noisy lockfiles at git level.
        cmd.arg(".");
        for excl in DEFAULT_LOCKFILE_EXCLUDES {
            cmd.arg(excl);
        }
    } else {
        for path in file_filters {
            cmd.arg(path);
        }
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| err.to_string())?;
    let stdout = child.stdout.take().ok_or("Missing Git output")?;
    let watchdog = ChildWatchdog::start(child, deadline, abort.clone())?;
    let mut reader = BufReader::new(stdout.take(256 * 1024));

    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let mut kept = String::new();
    let mut omitted = 0usize;
    let mut truncated = false;

    let mut current_allowed = false;
    let max_line_bytes = max_kept_bytes.clamp(4 * 1024, 64 * 1024);
    let mut raw_line = Vec::with_capacity(4096);

    let budget_stop = loop {
        check_git_deadline(deadline, abort.as_deref())?;
        if (reader.get_ref().limit() == 0 && reader.buffer().is_empty())
            || kept.len() >= max_kept_bytes
        {
            break true;
        }
        match read_bounded_line(&mut reader, &mut raw_line, max_line_bytes) {
            Ok((0, _)) => break false,
            Ok((_, line_was_truncated)) => {
                let line = String::from_utf8_lossy(&raw_line);
                // Combined diffs ("diff --cc", "diff --combined") and staged
                // "* Unmerged path" records must not inherit the previous file's access.
                if line.starts_with("diff ") || line.starts_with("* ") {
                    // Fail closed: if the header was truncated, cannot be parsed, OR matches
                    // the sensitive denylist on either side, drop the entire file chunk.
                    match (!line_was_truncated)
                        .then(|| parse_diff_git_header(&line))
                        .flatten()
                    {
                        Some((a, b))
                            if !is_sensitive_path(Path::new(&a))
                                && !is_sensitive_path(Path::new(&b)) =>
                        {
                            current_allowed = true;
                            let display = if b != "/dev/null" { b } else { a };
                            if seen.insert(display.clone()) {
                                files.push(display);
                            }
                        }
                        _ => {
                            current_allowed = false;
                            omitted += 1;
                        }
                    }
                }
                if current_allowed {
                    let remaining = max_kept_bytes.saturating_sub(kept.len());
                    if line.len() > remaining || line_was_truncated {
                        let (slice, _) = truncate_utf8_bytes(&line, remaining);
                        kept.push_str(slice);
                        if line_was_truncated
                            && !kept.ends_with('\n')
                            && kept.len() < max_kept_bytes
                        {
                            kept.push('\n');
                        }
                        truncated = true;
                        if kept.len() >= max_kept_bytes {
                            break true;
                        }
                    } else {
                        kept.push_str(&line);
                    }
                }
            }
            Err(err) => return Err(err.to_string()),
        }
    };
    finish_git(watchdog, budget_stop, deadline, abort.as_deref())?;

    Ok(StreamedDiffSection {
        files,
        text: kept,
        omitted,
        truncated: truncated || budget_stop,
    })
}

/// Parses `diff --git a/<left> b/<right>` or C-quoted `diff --git "a/<left>" "b/<right>"`.
/// Returns `None` on malformed/ambiguous headers so callers always fail closed.
pub(crate) fn parse_diff_git_header(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix("diff --git ")?.trim();
    if rest.starts_with('"') {
        let (left_raw, after_left) = parse_quoted_token(rest)?;
        let right_src = after_left.trim_start();
        let (right_raw, _) = if right_src.starts_with('"') {
            parse_quoted_token(right_src)?
        } else {
            (right_src.to_owned(), "")
        };
        let a = left_raw.strip_prefix("a/")?.to_owned();
        let b = right_raw.strip_prefix("b/")?.to_owned();
        return Some((a, b));
    }
    let (left, right) = rest.split_once(" b/")?;
    let a = left.strip_prefix("a/")?.to_owned();
    let b = right.to_owned();
    if a.is_empty() || b.is_empty() {
        return None;
    }
    // Fail closed if the unquoted right side still contains `" b/"` (ambiguous rename with
    // `" b/"` inside a path component), unless the header is unambiguously symmetric `a/<p> b/<p>`.
    if b.contains(" b/") {
        let mid = rest.len().checked_sub(1)? / 2;
        if rest.is_char_boundary(mid) {
            let (sym_l, sym_r) = rest.split_at(mid);
            if let (Some(sym_a), Some(sym_b)) =
                (sym_l.strip_prefix("a/"), sym_r.strip_prefix(" b/"))
            {
                if sym_a == sym_b && !sym_a.is_empty() {
                    return Some((sym_a.to_owned(), sym_b.to_owned()));
                }
            }
        }
        return None;
    }
    Some((a, b))
}

fn parse_quoted_token(input: &str) -> Option<(String, &str)> {
    let bytes = input.as_bytes();
    if bytes.first().copied() != Some(b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = 1usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some((out, &input[i + 1..])),
            b'\\' if i + 1 < bytes.len() => {
                i += 1;
                match bytes[i] {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'n' => out.push('\n'),
                    b't' => out.push('\t'),
                    _ => return None, // Reject opaque octal escapes (fail closed)
                }
                i += 1;
            }
            _ => {
                let ch = input[i..].chars().next()?;
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    None
}

fn collect_opted_in_untracked(
    workspace: &Path,
    file_filters: &[String],
    max_bytes: usize,
    deadline: Instant,
    abort: Option<Arc<AtomicBool>>,
) -> Result<(Vec<String>, String, usize, bool), String> {
    check_git_deadline(deadline, abort.as_deref())?;
    let canon_ws = workspace.canonicalize().map_err(|e| e.to_string())?;
    let roots = [canon_ws];
    let mut cmd = review_git(workspace);
    cmd.args([
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
    ]);
    if file_filters.is_empty() {
        cmd.arg(".");
    } else {
        for f in file_filters {
            cmd.arg(f);
        }
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| err.to_string())?;
    let stdout = child.stdout.take().ok_or("Missing Git output")?;
    let watchdog = ChildWatchdog::start(child, deadline, abort.clone())?;
    let mut reader = BufReader::new(stdout.take(512 * 1024));
    let mut files = Vec::new();
    let mut text = String::new();
    let mut omitted = 0usize;
    let mut inspected = 0usize;
    let mut content_truncated = false;
    let mut raw_entry = Vec::with_capacity(256);

    let budget_stop = loop {
        check_git_deadline(deadline, abort.as_deref())?;
        if inspected >= MAX_UNTRACKED_INSPECTED
            || files.len() >= FAST_MAX_FILES
            || (reader.get_ref().limit() == 0 && reader.buffer().is_empty())
        {
            break true;
        }
        raw_entry.clear();
        match reader.read_until(0, &mut raw_entry) {
            Ok(0) => break false,
            Ok(_) => {
                if raw_entry.pop() != Some(0) {
                    break true;
                }
                inspected += 1;
                if raw_entry.is_empty() || raw_entry.len() > 2048 {
                    continue;
                }
                let rel = String::from_utf8_lossy(&raw_entry).into_owned();
                if is_sensitive_path(Path::new(&rel)) {
                    omitted += 1;
                    continue;
                }
                let meta = roots[0]
                    .join(&rel)
                    .symlink_metadata()
                    .map_err(|err| format!("Cannot inspect untracked file: {err}"))?;
                if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
                    omitted += 1;
                    continue;
                }
                let (canon, _, display) = resolve_workspace_path_canonical(&roots, &rel, false)?;
                let remaining = max_bytes.saturating_sub(text.len());
                let read_cap = remaining.clamp(512, 8 * 1024) as u64;
                let file = super::sandbox::open_regular_file(&canon, 2 * 1024 * 1024)
                    .map_err(|err| format!("Cannot open untracked file: {err}"))?;
                let mut buf = Vec::new();
                file.take(read_cap + 1)
                    .read_to_end(&mut buf)
                    .map_err(|err| format!("Cannot read untracked file: {err}"))?;
                if is_binary_bytes(&buf) {
                    continue;
                }
                let header = format!("+++ untracked/{display}\n");
                files.push(display);
                if remaining <= header.len() {
                    content_truncated = true;
                    continue;
                }
                let content = String::from_utf8_lossy(&buf);
                let (slice, clipped) = truncate_utf8_bytes(
                    &content,
                    (remaining - header.len()).min(read_cap as usize),
                );
                content_truncated |= clipped || buf.len() > read_cap as usize;
                text.push_str(&header);
                text.push_str(slice);
                if text.len() < max_bytes && !text.ends_with('\n') {
                    text.push('\n');
                }
            }
            Err(err) => return Err(err.to_string()),
        }
    };
    finish_git(watchdog, budget_stop, deadline, abort.as_deref())?;
    Ok((files, text, omitted, budget_stop || content_truncated))
}

/// Use Git's own tracking rules. Bound the query to the requested subtree and
/// never authorize a path from a partial record or failed Git invocation.
pub(super) struct ReviewFiles {
    paths: Option<std::collections::BTreeSet<std::path::PathBuf>>,
    pub(super) truncated: bool,
}

impl ReviewFiles {
    pub(super) fn for_path(
        session: &super::ReviewReadOnlySession,
        root: &Path,
        path: &Path,
    ) -> Result<Self, String> {
        let mut repository = false;
        for ancestor in root.ancestors() {
            if ancestor
                .join(".git")
                .try_exists()
                .map_err(|_| "Cannot verify workspace tracking")?
            {
                repository = true;
                break;
            }
        }
        if !repository {
            return Ok(Self {
                paths: None,
                truncated: false,
            });
        }
        let relative = path.strip_prefix(root).map_err(|_| "Invalid review path")?;
        let mut cmd = review_git(root);
        cmd.args(["--literal-pathspecs", "ls-files", "-z", "--cached"]);
        if session.targets.include_untracked {
            cmd.args(["--others", "--exclude-standard"]);
        }
        let mut child = cmd
            .arg("--")
            .arg(if relative.as_os_str().is_empty() {
                Path::new(".")
            } else {
                relative
            })
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "Cannot check tracked files")?;
        let stdout = child.stdout.take().ok_or("Cannot read tracked files")?;
        let watchdog = ChildWatchdog::start(
            child,
            Instant::now() + GIT_REV_PARSE_TIMEOUT,
            Some(session.aborted.clone()),
        )?;
        let mut reader = BufReader::new(stdout.take(2 * 1024 * 1024));
        let mut files = std::collections::BTreeSet::new();
        let mut entry = Vec::new();
        let truncated = loop {
            if files.len() >= 32_768
                || (reader.get_ref().limit() == 0 && reader.buffer().is_empty())
            {
                // An exact fit is complete. Probe at most one byte without admitting another path.
                reader.get_mut().set_limit(1);
                break !reader
                    .fill_buf()
                    .map_err(|_| "Cannot read tracked files")?
                    .is_empty();
            }
            entry.clear();
            if reader
                .read_until(0, &mut entry)
                .map_err(|_| "Cannot read tracked files")?
                == 0
            {
                break false;
            }
            if entry.pop() != Some(0) {
                if reader.get_ref().limit() != 0 {
                    return Err("Incomplete Git file record".into());
                }
                break true;
            }
            if let Ok(name) = std::str::from_utf8(&entry) {
                files.insert(std::path::PathBuf::from(name));
            }
        };
        if truncated {
            watchdog.kill_now();
        } else if !watchdog.finish().is_some_and(|s| s.success()) {
            return Err("Cannot verify tracked files".into());
        }
        Ok(Self {
            paths: Some(files),
            truncated,
        })
    }

    pub(super) fn allows(&self, relative: &Path, directory: bool) -> bool {
        let Some(files) = &self.paths else {
            return true;
        };
        if directory {
            files
                .range(relative.to_path_buf()..)
                .next()
                .is_some_and(|f| f.starts_with(relative))
        } else {
            files.contains(relative)
        }
    }
}

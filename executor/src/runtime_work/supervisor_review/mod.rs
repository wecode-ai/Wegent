// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! General-purpose read-only background supervisor helpers:
//! workspace sandbox & sensitive-path denylist, bounded commit-aware diff collection,
//! and the unified 4-tool host read-only MCP session with cumulative budgets and
//! live pre-call re-verification (Clause #2).

pub(crate) mod diff_collector;
pub(crate) mod mcp_tools;
pub(crate) mod runner;
pub(crate) mod sandbox;
#[cfg(test)]
mod tests;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) const REVIEW_MODE_FAST: &str = "fast";
pub(crate) const REVIEW_MODE_DEEP: &str = "deep";

pub(crate) const TRIGGER_MODE_INTERVAL: &str = "interval";
pub(crate) const TRIGGER_MODE_ON_TURN_COMPLETE: &str = "on_turn_complete";
pub(crate) const TRIGGER_MODE_MANUAL: &str = "manual";

pub(crate) const DEFAULT_MAX_AUTO_CORRECTIONS: u32 = 3;
pub(crate) const MIN_AUTO_CORRECTIONS: u32 = 1;
pub(crate) const MAX_AUTO_CORRECTIONS: u32 = 10;

pub(crate) const MAX_CLI_SUPERVISOR_CONCURRENCY: usize = 2;

pub(crate) const FAST_DIFF_BUDGET_BYTES: usize = 12 * 1024;
pub(crate) const FAST_MAX_FILES: usize = 40;

pub(crate) const DEEP_CUMULATIVE_BYTES: usize = 64 * 1024;
pub(crate) const DEEP_MAX_TOOL_CALLS: usize = 24;
pub(crate) const DEEP_SINGLE_FILE_MAX_LINES: usize = 200;
pub(crate) const DEEP_SINGLE_CALL_MAX_BYTES: usize = 16 * 1024;
pub(crate) const DEEP_LIST_FILES_MAX: usize = 100;
pub(crate) const DEEP_SEARCH_MAX_RESULTS: usize = 50;

pub(crate) const SUPERVISOR_FAST_TIMEOUT_SECS: u64 = 60;
pub(crate) const SUPERVISOR_DEEP_TIMEOUT_SECS: u64 = 120;

pub(crate) const REVIEW_READONLY_MCP_SERVER: &str = "wework_review_readonly";
pub(crate) const REVIEW_READONLY_TOOLS: &[&str] =
    &["read_file", "search_code", "read_diff", "list_files"];

/// Trusted internal marker stamped into `ExecutionRequest.extra` ONLY by the Executor
/// supervisor runner (stripped from untrusted client RPC ingress).
pub(crate) const SUPERVISOR_REVIEW_EXTRA_KEY: &str = "weworkSupervisorReview";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReviewTargets {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) file_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) commit_range: Option<String>,
    #[serde(default)]
    pub(crate) include_untracked: bool,
}

impl ReviewTargets {
    pub(crate) fn from_value(value: Option<&Value>) -> Result<Self, String> {
        let Some(value) = value.filter(|v| !v.is_null()) else {
            return Ok(Self::default());
        };
        let obj = value
            .as_object()
            .ok_or_else(|| "reviewTargets must be a JSON object".to_owned())?;
        let mut targets = Self::default();
        if let Some(paths) = obj
            .get("filePaths")
            .or_else(|| obj.get("file_paths"))
            .filter(|v| !v.is_null())
        {
            let paths = paths
                .as_array()
                .ok_or("reviewTargets.filePaths must be an array")?;
            if paths.len() > FAST_MAX_FILES {
                return Err(format!(
                    "reviewTargets.filePaths cannot exceed {FAST_MAX_FILES} paths"
                ));
            }
            for item in paths {
                let raw = item
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "reviewTargets.filePaths entries must be non-empty strings".to_owned()
                    })?;
                if raw.contains('\0') || raw.len() > 1024 {
                    return Err("reviewTargets.filePaths contains an invalid path".to_owned());
                }
                targets
                    .file_paths
                    .push(sandbox::validate_relative_diff_path(raw)?);
            }
        }
        if let Some(range) = obj
            .get("commitRange")
            .or_else(|| obj.get("commit_range"))
            .filter(|v| !v.is_null())
        {
            let range = range
                .as_str()
                .ok_or("reviewTargets.commitRange must be a string")?
                .trim();
            diff_collector::validate_git_ref_or_range(range)?;
            targets.commit_range = Some(range.to_owned());
        }
        if let Some(include_untracked) = obj
            .get("includeUntracked")
            .or_else(|| obj.get("include_untracked"))
            .filter(|v| !v.is_null())
        {
            targets.include_untracked = include_untracked
                .as_bool()
                .ok_or("reviewTargets.includeUntracked must be boolean")?;
        }
        Ok(targets)
    }

    pub(crate) fn to_value(&self) -> Option<Value> {
        if self.file_paths.is_empty() && self.commit_range.is_none() && !self.include_untracked {
            return None;
        }
        serde_json::to_value(self).ok()
    }
}

pub(crate) type LiveVerificationFn = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

/// Shared state for one deep read-only supervisor evaluation session.
pub(crate) struct ReviewReadOnlySession {
    pub(crate) workspace_root: PathBuf,
    pub(crate) canonical_roots: Vec<PathBuf>,
    pub(crate) baseline_commit_oid: Option<String>,
    pub(crate) targets: ReviewTargets,
    pub(crate) verify_live: LiveVerificationFn,
    pub(crate) max_calls: usize,
    pub(crate) max_cumulative_bytes: usize,
    calls_used: AtomicUsize,
    bytes_used: AtomicUsize,
    pub(crate) aborted: Arc<AtomicBool>,
}

impl ReviewReadOnlySession {
    pub(crate) fn new(
        workspace_root: PathBuf,
        extra_roots: Vec<PathBuf>,
        baseline_commit_oid: Option<String>,
        targets: ReviewTargets,
        verify_live: LiveVerificationFn,
    ) -> Self {
        let mut canonical_roots = Vec::new();
        if let Ok(canon) = workspace_root.canonicalize() {
            canonical_roots.push(canon);
        }
        for root in extra_roots {
            if let Ok(canon) = root.canonicalize() {
                if !canonical_roots.contains(&canon) {
                    canonical_roots.push(canon);
                }
            }
        }
        Self {
            workspace_root,
            canonical_roots,
            baseline_commit_oid,
            targets,
            verify_live,
            max_calls: DEEP_MAX_TOOL_CALLS,
            max_cumulative_bytes: DEEP_CUMULATIVE_BYTES,
            calls_used: AtomicUsize::new(0),
            bytes_used: AtomicUsize::new(0),
            aborted: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn abort(&self) {
        self.aborted.store(true, Ordering::Release);
    }

    pub(crate) fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::Acquire)
    }

    pub(crate) fn verify_before_call(&self) -> Result<(), String> {
        if self.aborted.load(Ordering::Acquire) {
            return Err("Supervisor read-only session was aborted".to_owned());
        }
        if let Err(reason) = (self.verify_live)() {
            self.aborted.store(true, Ordering::Release);
            return Err(reason);
        }
        Ok(())
    }

    /// Atomically reserves one tool call slot AND pessimistically reserves up to
    /// `DEEP_SINGLE_CALL_MAX_BYTES` from the cumulative byte budget via CAS so
    /// parallel `tools/call` requests can never exceed `max_cumulative_bytes`.
    pub(crate) fn reserve_call(&self) -> Option<usize> {
        const MIN_USEFUL_RESERVE_BYTES: usize = 512;
        let prev_calls = self.calls_used.fetch_add(1, Ordering::AcqRel);
        if prev_calls >= self.max_calls {
            self.calls_used.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        loop {
            let used = self.bytes_used.load(Ordering::Acquire);
            let remaining = self.max_cumulative_bytes.saturating_sub(used);
            if remaining < MIN_USEFUL_RESERVE_BYTES {
                self.calls_used.fetch_sub(1, Ordering::AcqRel);
                return None;
            }
            let reserve = remaining.min(DEEP_SINGLE_CALL_MAX_BYTES);
            if self
                .bytes_used
                .compare_exchange_weak(used, used + reserve, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Some(reserve);
            }
        }
    }

    /// Reconciles a pessimistic byte reservation with the actual serialized response
    /// length, refunding unused bytes (or accounting for any slight overhead).
    pub(crate) fn finish_call(&self, reserved: usize, actual: usize) {
        if actual < reserved {
            self.bytes_used
                .fetch_sub(reserved - actual, Ordering::AcqRel);
        } else if actual > reserved {
            self.bytes_used
                .fetch_add(actual - reserved, Ordering::AcqRel);
        }
    }

    pub(crate) fn calls_used(&self) -> usize {
        self.calls_used.load(Ordering::Acquire)
    }

    pub(crate) fn bytes_used(&self) -> usize {
        self.bytes_used.load(Ordering::Acquire)
    }
}

pub(crate) fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> (&str, bool) {
    if input.len() <= max_bytes {
        return (input, false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (&input[..end], true)
}

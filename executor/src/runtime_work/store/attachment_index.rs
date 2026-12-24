// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::RuntimeWorkStore;
use crate::local::app_ipc::AppIpcError;

#[derive(Clone, Default)]
pub(super) struct AttachmentIndex {
    cursors: [usize; 2],
    paths: HashSet<String>,
    by_id: HashMap<i64, HashSet<String>>,
}

impl AttachmentIndex {
    // Bound the work per catalog lock. An append only adds the new suffix.
    pub(super) fn advance(index: &mut std::sync::Arc<Self>, handle: &Value) -> usize {
        let mut budget = 128;
        let mut remaining = 0;
        for (i, key) in ["userMessagePresentations", "messages"].iter().enumerate() {
            let Some(entries) = handle.get(*key).and_then(Value::as_array) else {
                continue;
            };
            let start = index.cursors[i];
            let end = entries.len().min(start + budget);
            remaining += entries.len() - end;
            if start == end {
                continue;
            }
            budget -= end - start;
            let index = std::sync::Arc::make_mut(index);
            index.cursors[i] = end;
            for entry in &entries[start..end] {
                let Some(files) = entry.get("attachments").and_then(Value::as_array) else {
                    continue;
                };
                for file in files {
                    let Some(path) = file.as_object().and_then(extract_recorded_attachment_path)
                    else {
                        continue;
                    };
                    if let Some(id) = file.get("id").and_then(Value::as_i64) {
                        index.by_id.entry(id).or_default().insert(path.clone());
                    }
                    index.paths.insert(path);
                }
            }
        }
        remaining
    }

    fn resolve(&self, id: Option<i64>, hint: Option<&str>) -> Result<String, AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "workspace_access_denied",
                "The requested attachment is not recorded on this task",
            )
        };
        let candidates = match id {
            Some(id) => self.by_id.get(&id).ok_or_else(denied)?,
            None => &self.paths,
        };
        if let Some(path) = hint {
            return candidates.get(path).cloned().ok_or_else(denied);
        }
        if id.is_none() || candidates.len() != 1 {
            return Err(AppIpcError::new(
                "workspace_access_denied",
                "Attachment reference is ambiguous on this task",
            ));
        }
        candidates.iter().next().cloned().ok_or_else(denied)
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn task_attachment_path(
        &self,
        task: &str,
        id: Option<i64>,
        hint: Option<&str>,
        budget: std::time::Duration,
    ) -> Result<(String, String), AppIpcError> {
        let start = std::time::Instant::now();
        let step = |index: &mut super::RuntimeWorkIndex| {
            let unavailable = || {
                AppIpcError::new(
                    "workspace_access_denied",
                    "The requested task attachment is unavailable",
                )
            };
            if !index.public_catalog_identity(task) {
                return Err(unavailable());
            }
            let (workspace, attachments, remaining) = index
                .tasks
                .task_attachment_index(task)
                .ok_or_else(unavailable)?;
            if remaining > 0 {
                return Ok(None);
            }
            Ok(Some((workspace.to_owned(), attachments.resolve(id, hint)?)))
        };
        let unavailable = || AppIpcError::new("task_read_failed", "Task metadata is unavailable");
        let mut result = self.with_catalog_index(step).map_err(|_| unavailable())??;
        // Release the catalog between batches even if a concurrent replacement
        // resets the cursor. Never resolve a path against an incomplete index.
        while result.is_none() {
            if start.elapsed() >= budget {
                return Err(unavailable());
            }
            let mut index = self.index.lock().map_err(|_| unavailable())?;
            result = step(&mut index)?;
        }
        result.ok_or_else(unavailable)
    }
}

fn is_remote_or_inline_url(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("file://")
}

fn extract_recorded_attachment_path(attachment: &serde_json::Map<String, Value>) -> Option<String> {
    for key in [
        "local_path",
        "localPath",
        "local_preview_url",
        "localPreviewUrl",
    ] {
        let Some(raw) = attachment
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if !is_remote_or_inline_url(raw) {
            return Some(raw.to_owned());
        }
    }
    None
}

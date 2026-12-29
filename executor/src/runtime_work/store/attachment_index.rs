// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

use super::RuntimeWorkStore;
use crate::local::app_ipc::AppIpcError;

pub(super) const PRESENTATION_SOURCE: usize = 0;
pub(super) const MESSAGE_SOURCE: usize = 1;

const ATTACHMENT_SOURCES: [&str; 2] = ["userMessagePresentations", "messages"];

#[derive(Clone, Default)]
pub(super) struct SourceAttachmentIndex {
    slots: BTreeMap<usize, Vec<(Option<i64>, String)>>,
    paths: HashMap<String, usize>,
    by_id: HashMap<i64, HashMap<String, usize>>,
}

impl SourceAttachmentIndex {
    fn from_entries(entries: Option<&Value>) -> Self {
        let mut index = Self::default();
        let Some(entries) = entries.and_then(Value::as_array) else {
            return index;
        };
        for (ordinal, entry) in entries.iter().enumerate() {
            index.set_entry(ordinal, entry);
        }
        index
    }

    fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }

    fn set_entry(&mut self, ordinal: usize, entry: &Value) {
        if let Some(previous) = self.slots.remove(&ordinal) {
            self.remove_records(&previous);
        }
        let records = extract_entry_attachments(entry);
        if records.is_empty() {
            return;
        }
        self.add_records(&records);
        self.slots.insert(ordinal, records);
    }

    fn add_records(&mut self, records: &[(Option<i64>, String)]) {
        for (id, path) in records {
            *self.paths.entry(path.clone()).or_default() += 1;
            if let Some(id) = id {
                *self
                    .by_id
                    .entry(*id)
                    .or_default()
                    .entry(path.clone())
                    .or_default() += 1;
            }
        }
    }

    fn remove_records(&mut self, records: &[(Option<i64>, String)]) {
        for (id, path) in records {
            decrement_count(&mut self.paths, path);
            if let Some(id) = id {
                if let Some(paths) = self.by_id.get_mut(id) {
                    decrement_count(paths, path);
                    if paths.is_empty() {
                        self.by_id.remove(id);
                    }
                }
            }
        }
    }

    fn has_path(&self, id: Option<i64>, path: &str) -> bool {
        match id {
            Some(id) => self
                .by_id
                .get(&id)
                .is_some_and(|candidates| candidates.contains_key(path)),
            None => self.paths.contains_key(path),
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct AttachmentIndex {
    sources: [SourceAttachmentIndex; 2],
}

impl AttachmentIndex {
    pub(super) fn from_handle(handle: &Value) -> Self {
        Self {
            sources: [
                SourceAttachmentIndex::from_entries(handle.get(ATTACHMENT_SOURCES[0])),
                SourceAttachmentIndex::from_entries(handle.get(ATTACHMENT_SOURCES[1])),
            ],
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.sources.iter().all(SourceAttachmentIndex::is_empty)
    }

    pub(super) fn set_entry(&mut self, source: usize, ordinal: usize, entry: &Value) {
        self.sources[source].set_entry(ordinal, entry);
    }

    pub(super) fn clear_source(&mut self, source: usize) -> SourceAttachmentIndex {
        std::mem::take(&mut self.sources[source])
    }

    pub(super) fn replace_source(&mut self, source: usize, handle: &Value) {
        self.sources[source] =
            SourceAttachmentIndex::from_entries(handle.get(ATTACHMENT_SOURCES[source]));
    }

    pub(super) fn resolve(
        &self,
        id: Option<i64>,
        hint: Option<&str>,
    ) -> Result<String, AppIpcError> {
        let denied = || {
            AppIpcError::new(
                "workspace_access_denied",
                "The requested attachment is not recorded on this task",
            )
        };
        if let Some(path) = hint {
            return self
                .sources
                .iter()
                .any(|source| source.has_path(id, path))
                .then(|| path.to_owned())
                .ok_or_else(denied);
        }
        let ambiguous = || {
            AppIpcError::new(
                "workspace_access_denied",
                "Attachment reference is ambiguous on this task",
            )
        };
        let Some(id) = id else {
            return Err(if self.is_empty() {
                denied()
            } else {
                ambiguous()
            });
        };
        let mut resolved: Option<&str> = None;
        for source in &self.sources {
            let Some(candidates) = source.by_id.get(&id) else {
                continue;
            };
            if candidates.len() > 1 {
                return Err(ambiguous());
            }
            if let Some(path) = candidates.keys().next() {
                if let Some(existing) = resolved {
                    if existing != path.as_str() {
                        return Err(ambiguous());
                    }
                } else {
                    resolved = Some(path.as_str());
                }
            }
        }
        resolved.map(str::to_owned).ok_or_else(denied)
    }
}

impl RuntimeWorkStore {
    pub(in crate::runtime_work) fn task_attachment_path(
        &self,
        task: &str,
        id: Option<i64>,
        hint: Option<&str>,
    ) -> Result<(String, String), AppIpcError> {
        let unavailable = || AppIpcError::new("task_read_failed", "Task metadata is unavailable");
        self.with_catalog_index(|index| {
            let denied = || {
                AppIpcError::new(
                    "workspace_access_denied",
                    "The requested task attachment is unavailable",
                )
            };
            if !index.public_catalog_identity(task) {
                return Err(denied());
            }
            let (workspace, attachments) =
                index.tasks.task_attachment_index(task).ok_or_else(denied)?;
            let attachments = attachments.ok_or_else(|| {
                AppIpcError::new(
                    "workspace_access_denied",
                    "The requested attachment is not recorded on this task",
                )
            })?;
            Ok((workspace.to_owned(), attachments.resolve(id, hint)?))
        })
        .map_err(|_| unavailable())?
    }
}

fn decrement_count(counts: &mut HashMap<String, usize>, key: &str) {
    let remove = match counts.get_mut(key) {
        Some(count) if *count > 1 => {
            *count -= 1;
            false
        }
        Some(_) => true,
        None => false,
    };
    if remove {
        counts.remove(key);
    }
}

fn extract_entry_attachments(entry: &Value) -> Vec<(Option<i64>, String)> {
    let Some(files) = entry.get("attachments").and_then(Value::as_array) else {
        return Vec::new();
    };
    files
        .iter()
        .filter_map(|file| {
            let path = file
                .as_object()
                .and_then(extract_recorded_attachment_path)?;
            let id = file.get("id").and_then(Value::as_i64);
            Some((id, path))
        })
        .collect()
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

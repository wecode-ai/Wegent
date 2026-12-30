// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::VecDeque,
    path::PathBuf,
    time::{Duration, Instant},
};

use super::{json, CommandResult, Value};
type Scope = (PathBuf, String, Option<String>, String, String, String);

// Stay below the RPC compression threshold even after JSON escaping.
const PAGE_BYTES: usize = 480_000;
const MAX_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(90);

struct Snapshot {
    scope: Scope,
    cursor: String,
    created: Instant,
    text: String,
    offset: usize,
}

#[derive(Default)]
struct DiffPages(VecDeque<Snapshot>);

fn page_end(text: &str) -> usize {
    if text.len() <= PAGE_BYTES / 6 {
        return text.len();
    }
    let mut remaining = PAGE_BYTES;
    for (index, byte) in text.bytes().enumerate() {
        let cost = match byte {
            0..=31 => 6,
            b'"' | b'\\' => 2,
            _ => 1,
        };
        if cost > remaining {
            let mut end = index;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            return end;
        }
        remaining -= cost;
    }
    text.len()
}

impl DiffPages {
    fn insert(&mut self, scope: Scope, text: String, offset: usize) -> Option<String> {
        self.0.retain(|entry| entry.created.elapsed() < TTL);
        let used: usize = self.0.iter().map(|entry| entry.text.capacity()).sum();
        if used + text.capacity() > MAX_SNAPSHOT_BYTES {
            return None;
        }
        let cursor = uuid::Uuid::new_v4().to_string();
        self.0.push_back(Snapshot {
            scope,
            cursor: cursor.clone(),
            created: Instant::now(),
            text,
            offset,
        });
        Some(cursor)
    }

    fn next(&mut self, scope: &Scope, cursor: &str) -> Option<(String, Option<String>)> {
        self.0.retain(|entry| entry.created.elapsed() < TTL);
        let index = self
            .0
            .iter()
            .position(|entry| entry.cursor == cursor && &entry.scope == scope)?;
        let entry = &mut self.0[index];
        let remaining = &entry.text[entry.offset..];
        let end = page_end(remaining);
        let page = remaining[..end].to_owned();
        if end == remaining.len() {
            self.0.remove(index);
            return Some((page, None));
        }
        entry.created = Instant::now();
        entry.offset += end;
        entry.cursor = uuid::Uuid::new_v4().to_string();
        Some((page, Some(entry.cursor.clone())))
    }
}

#[derive(Default)]
pub(crate) struct FilePages(std::sync::Mutex<DiffPages>);

impl FilePages {
    pub(crate) async fn read(
        &self,
        root: PathBuf,
        path: &str,
        task: Option<String>,
        key: &str,
        args: &[String],
    ) -> Value {
        let mut cursor = None;
        let result = if let [op, file, old, tail @ ..] = args {
            if op != "file" || tail.len() > 1 {
                return json!(CommandResult::error(
                    "Invalid Git review request".into(),
                    0.0,
                    false
                ));
            }
            let scope = (
                root,
                path.to_owned(),
                task,
                key.to_owned(),
                file.clone(),
                old.clone(),
            );
            if let Some(token) = tail.first() {
                match self.0.lock().unwrap().next(&scope, token) {
                    Some((text, next)) => {
                        cursor = next;
                        CommandResult::ok(text)
                    }
                    None => CommandResult::error(
                        "Diff snapshot expired or unavailable".into(),
                        0.0,
                        false,
                    ),
                }
            } else {
                let mut result = super::review::read(key, path, args).await;
                if let Value::String(text) = &mut result.stdout {
                    let end = page_end(text);
                    if end < text.len() && result.success {
                        let page = text[..end].to_owned();
                        let snapshot = std::mem::replace(text, page);
                        cursor = self.0.lock().unwrap().insert(scope, snapshot, end);
                        if cursor.is_none() {
                            return json!(CommandResult::error(
                                "File diff snapshot capacity reached".into(),
                                0.0,
                                false
                            ));
                        }
                    }
                }
                result
            }
        } else {
            super::review::read(key, path, args).await
        };
        let mut response = json!(result);
        if let Some(token) = cursor {
            response["diffCursor"] = Value::String(token);
        }
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_preserve_utf8_and_reject_wrong_scope_and_replay() {
        let text = format!(
            "{}🌐{}",
            "a".repeat(PAGE_BYTES - 1),
            "\0".repeat(PAGE_BYTES / 5)
        );
        let scope = (
            "/repo".into(),
            "/repo".into(),
            None,
            "git_branch_diff".into(),
            "a".into(),
            "a".into(),
        );
        let mut pages = DiffPages::default();
        let end = page_end(&text);
        let mut output = text[..end].to_owned();
        let mut cursor = pages.insert(scope.clone(), text.clone(), end).unwrap();
        for _ in 0..9 {
            assert!(pages.insert(scope.clone(), text.clone(), end).is_some());
        }
        let mut other = scope.clone();
        other.2 = Some("other".into());
        assert!(pages.next(&other, &cursor).is_none());
        loop {
            let (page, next) = pages.next(&scope, &cursor).unwrap();
            assert!(serde_json::to_vec(&page).unwrap().len() <= PAGE_BYTES + 2);
            assert!(pages.next(&scope, &cursor).is_none());
            output.push_str(&page);
            let Some(next) = next else { break };
            cursor = next;
        }
        assert_eq!(output, text);
    }
}

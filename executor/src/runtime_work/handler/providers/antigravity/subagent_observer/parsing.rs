// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Incremental file readers and Antigravity transcript/Swarm parsers.

use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::Path,
    time::SystemTime,
};

use serde::Deserialize;
use serde_json::{Map, Value};

use crate::emitter::{EventEnvelope, ResponsesEventBuilder};

use super::core::{PendingChildTool, TrackedChild};

const READ_CHUNK_BYTES: usize = 64 * 1024;
const MAX_READ_BYTES_PER_POLL: usize = 64 * 1024 * 1024;
const MAX_FINAL_FLUSH_BYTES: usize = 256 * 1024 * 1024;
const MAX_PARTIAL_LINE_BYTES: usize = 2 * 1024 * 1024;
const PARTIAL_LINE_SHRINK_THRESHOLD: usize = 8 * 1024;
pub(super) const MAX_CHILD_TEXT_BYTES: usize = 32 * 1024;
const MAX_TOOL_ARGS_TOTAL_BYTES: usize = 32 * 1024;
const MAX_TOOL_ARG_VALUE_BYTES: usize = 8 * 1024;
const MAX_TOOL_ARG_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FileStamp {
    pub len: u64,
    pub mtime: Option<SystemTime>,
    #[cfg(unix)]
    pub ino: u64,
}

impl FileStamp {
    pub(super) fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Self {
            len: meta.len(),
            mtime: meta.modified().ok(),
            #[cfg(unix)]
            ino: meta.ino(),
        }
    }
}

#[derive(Default)]
pub(super) struct FileCursor {
    offset: u64,
    stamp: Option<FileStamp>,
    partial_line: Vec<u8>,
    oversized_partial: bool,
}

const REVERSE_SCAN_THRESHOLD_BYTES: u64 = 256 * 1024;
const MAX_REVERSE_SCAN_BYTES: u64 = 16 * 1024 * 1024;

impl FileCursor {
    /// On first activation for a large parent transcript, seek directly to the
    /// start of the latest `USER_INPUT` line from EOF so multi-turn catch-up is
    /// `O(current_turn_bytes)` instead of scanning the entire session history.
    pub(super) fn seek_to_last_user_input(&mut self, path: &Path) {
        if self.offset > 0 || self.stamp.is_some() {
            return;
        }
        let Ok(meta) = fs::metadata(path) else {
            return;
        };
        let len = meta.len();
        if len <= REVERSE_SCAN_THRESHOLD_BYTES {
            return;
        }
        let Ok(mut file) = File::open(path) else {
            return;
        };
        let mut cursor = len;
        let mut scanned = 0u64;
        let mut tail = Vec::new();
        let mut tail_oversized = false;
        let mut buf = Vec::with_capacity(READ_CHUNK_BYTES);
        let mut scratch = Vec::new();
        while cursor > 0 && scanned < MAX_REVERSE_SCAN_BYTES {
            let start = cursor.saturating_sub(READ_CHUNK_BYTES as u64);
            let to_read = (cursor - start) as usize;
            if file.seek(SeekFrom::Start(start)).is_err() {
                return;
            }
            buf.resize(to_read, 0);
            if file.read_exact(&mut buf).is_err() {
                return;
            }
            scanned += to_read as u64;
            let first_nl = buf.iter().position(|&b| b == b'\n');
            if start > 0 && first_nl.is_none() {
                if !tail_oversized {
                    if buf.len() + tail.len() <= MAX_PARTIAL_LINE_BYTES {
                        scratch.clear();
                        scratch.extend_from_slice(&buf);
                        scratch.extend_from_slice(&tail);
                        std::mem::swap(&mut tail, &mut scratch);
                    } else {
                        tail.clear();
                        tail_oversized = true;
                    }
                }
                cursor = start;
                continue;
            }
            let inspect_from = if start == 0 { 0 } else { first_nl.unwrap() + 1 };
            let inspect_slice = if tail_oversized {
                buf[inspect_from..]
                    .iter()
                    .rposition(|&b| b == b'\n')
                    .map(|last_nl| &buf[inspect_from..inspect_from + last_nl])
            } else if tail.is_empty() {
                Some(&buf[inspect_from..])
            } else {
                scratch.clear();
                scratch.extend_from_slice(&buf[inspect_from..]);
                scratch.extend_from_slice(&tail);
                Some(scratch.as_slice())
            };
            if let Some(rel_offset) = inspect_slice.and_then(find_last_user_input_line_offset) {
                self.offset = start + (inspect_from + rel_offset) as u64;
                return;
            }
            let Some(pos) = first_nl else {
                break;
            };
            // Save bytes strictly before the first newline (excluding `\n`) as the
            // suffix of the line straddling `start`.
            let prefix = &buf[..pos];
            if prefix.len() <= MAX_PARTIAL_LINE_BYTES {
                tail.clear();
                tail.extend_from_slice(prefix);
                tail_oversized = false;
            } else {
                tail.clear();
                tail_oversized = true;
            }
            cursor = start;
        }
    }

    /// Stream newly appended lines in bounded chunks without retaining full-file buffers.
    pub(super) fn visit_new_lines(
        &mut self,
        path: &Path,
        flush_partial: bool,
        mut on_line: impl FnMut(&str),
    ) {
        let Ok(meta) = fs::metadata(path) else {
            return;
        };
        let next_stamp = FileStamp::from_metadata(&meta);
        if self.stamp.as_ref() == Some(&next_stamp) {
            if flush_partial {
                self.flush_valid_partial(&mut on_line);
            }
            return;
        }
        if next_stamp.len < self.offset {
            self.offset = 0;
            self.clear_partial();
        }
        if next_stamp.len > self.offset {
            if let Ok(mut file) = File::open(path) {
                if file.seek(SeekFrom::Start(self.offset)).is_ok() {
                    let max_read = if flush_partial {
                        MAX_FINAL_FLUSH_BYTES
                    } else {
                        MAX_READ_BYTES_PER_POLL
                    };
                    let mut remaining =
                        (next_stamp.len - self.offset).min(max_read as u64) as usize;
                    let mut buf = [0u8; READ_CHUNK_BYTES];
                    while remaining > 0 {
                        let to_read = remaining.min(buf.len());
                        match file.read(&mut buf[..to_read]) {
                            Ok(0) | Err(_) => break,
                            Ok(read) => {
                                self.offset += read as u64;
                                remaining -= read;
                                self.consume_chunk(&buf[..read], &mut on_line);
                            }
                        }
                    }
                    if self.offset >= next_stamp.len {
                        self.stamp = Some(next_stamp);
                    }
                }
            }
        } else {
            self.stamp = Some(next_stamp);
        }
        if flush_partial {
            self.flush_valid_partial(&mut on_line);
        }
    }

    fn consume_chunk(&mut self, chunk: &[u8], on_line: &mut impl FnMut(&str)) {
        let mut start = 0usize;
        while let Some(rel) = chunk[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let piece = &chunk[start..end];
            if self.oversized_partial {
                self.clear_partial();
            } else if !self.partial_line.is_empty() {
                if self.partial_line.len() + piece.len() <= MAX_PARTIAL_LINE_BYTES {
                    self.partial_line.extend_from_slice(piece);
                    let raw = self
                        .partial_line
                        .strip_suffix(b"\r")
                        .unwrap_or(&self.partial_line);
                    if !raw.is_empty() {
                        emit_utf8_line(raw, on_line);
                    }
                }
                self.clear_partial();
            } else {
                let raw = piece.strip_suffix(b"\r").unwrap_or(piece);
                if !raw.is_empty() {
                    emit_utf8_line(raw, on_line);
                }
            }
            start = end + 1;
        }
        let trailing = &chunk[start..];
        if !trailing.is_empty() && !self.oversized_partial {
            if self.partial_line.len() + trailing.len() > MAX_PARTIAL_LINE_BYTES {
                self.partial_line.clear();
                self.partial_line.shrink_to_fit();
                self.oversized_partial = true;
            } else {
                self.partial_line.extend_from_slice(trailing);
            }
        }
    }

    fn flush_valid_partial(&mut self, on_line: &mut impl FnMut(&str)) {
        if self.oversized_partial || self.partial_line.is_empty() {
            return;
        }
        let raw = self
            .partial_line
            .strip_suffix(b"\r")
            .unwrap_or(&self.partial_line);
        let text = String::from_utf8_lossy(raw);
        if serde_json::from_str::<serde::de::IgnoredAny>(&text).is_ok() {
            on_line(&text);
            self.clear_partial();
        }
    }

    fn clear_partial(&mut self) {
        self.partial_line.clear();
        self.oversized_partial = false;
        if self.partial_line.capacity() > PARTIAL_LINE_SHRINK_THRESHOLD {
            self.partial_line.shrink_to(0);
        }
    }
}

fn find_last_user_input_line_offset(slice: &[u8]) -> Option<usize> {
    let mut end = slice.len();
    while end > 0 {
        let line_start = match slice[..end].iter().rposition(|&b| b == b'\n') {
            Some(pos) => pos + 1,
            None => 0,
        };
        let raw = slice[line_start..end]
            .strip_suffix(b"\r")
            .unwrap_or(&slice[line_start..end]);
        if !raw.is_empty() && raw.windows(12).any(|w| w == b"\"USER_INPUT\"") {
            if let Ok(text) = std::str::from_utf8(raw) {
                if let Ok(entry) = serde_json::from_str::<ParentTranscriptLine>(text) {
                    if entry.kind.as_deref() == Some("USER_INPUT") {
                        return Some(line_start);
                    }
                }
            }
        }
        if line_start == 0 {
            break;
        }
        end = line_start - 1;
    }
    None
}

fn emit_utf8_line(raw: &[u8], on_line: &mut impl FnMut(&str)) {
    match std::str::from_utf8(raw) {
        Ok(line) => on_line(line),
        Err(_) => on_line(&String::from_utf8_lossy(raw)),
    }
}

#[derive(Deserialize)]
pub(super) struct ParentTranscriptLine {
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub step_index: Option<u64>,
    #[serde(default)]
    pub content: Option<String>,
}

pub(super) fn project_child_transcript_entry(
    builder: &ResponsesEventBuilder,
    child: &mut TrackedChild,
    entry: &Value,
    events: &mut Vec<EventEnvelope>,
) {
    match entry["type"].as_str() {
        Some("PLANNER_RESPONSE") => {
            if let Some(thinking) = entry["thinking"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Some(block_id) = child.next_child_block_id("thinking") {
                    let text = truncate_utf8(thinking, MAX_CHILD_TEXT_BYTES);
                    events.push(builder.response_child_block_created(
                        &block_id,
                        "thinking",
                        &child.block_id,
                        &text,
                    ));
                }
            }
            if let Some(calls) = entry["tool_calls"].as_array() {
                for call in calls {
                    let name = call["name"].as_str().unwrap_or("Tool");
                    let args = decode_transcript_tool_args(&call["args"]);
                    if let Some(block_id) = child.next_child_block_id("tool") {
                        events.push(builder.response_tool_block_created(
                            &block_id,
                            name,
                            &args,
                            Some(&child.block_id),
                        ));
                        child.pending_tools.push_back(PendingChildTool {
                            block_id,
                            input: args,
                        });
                    }
                }
            }
            if let Some(content) = entry["content"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let text = truncate_utf8(content, MAX_CHILD_TEXT_BYTES);
                child.latest_text = Some(text.clone());
                if let Some(block_id) = child.next_child_block_id("text") {
                    events.push(builder.response_child_block_created(
                        &block_id,
                        "text",
                        &child.block_id,
                        &text,
                    ));
                }
            }
        }
        Some("GENERIC") => {
            let Some(pending) = child.pending_tools.pop_front() else {
                return;
            };
            let output = entry["content"]
                .as_str()
                .map(strip_tool_timestamps)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf8(value, MAX_CHILD_TEXT_BYTES));
            let is_error = entry["status"].as_str().is_some_and(|s| {
                s.eq_ignore_ascii_case("ERROR") || s.eq_ignore_ascii_case("FAILED")
            }) || entry["exit_code"].as_i64().is_some_and(|code| code != 0);
            events.push(builder.response_tool_block_updated(
                &pending.block_id,
                &pending.input,
                output.as_deref(),
                is_error,
                Some(&child.block_id),
            ));
        }
        _ => {}
    }
}

pub(super) fn settle_pending_child_tools(
    builder: &ResponsesEventBuilder,
    child: &mut TrackedChild,
    is_error: bool,
    events: &mut Vec<EventEnvelope>,
) {
    while let Some(pending) = child.pending_tools.pop_front() {
        events.push(builder.response_tool_block_updated(
            &pending.block_id,
            &pending.input,
            None,
            is_error,
            Some(&child.block_id),
        ));
    }
}

pub(super) fn decode_transcript_tool_args(args: &Value) -> Value {
    let Some(map) = args.as_object() else {
        return Value::Object(Map::new());
    };
    let mut decoded = Map::with_capacity(map.len().min(MAX_TOOL_ARG_ENTRIES));
    let mut budget = MAX_TOOL_ARGS_TOTAL_BYTES;
    for (key, value) in map.iter().take(MAX_TOOL_ARG_ENTRIES) {
        let key_cost = json_string_encoded_len(key) + 2;
        if budget <= key_cost + 6 {
            break;
        }
        budget -= key_cost;
        let next = match value.as_str() {
            Some(raw) if raw.len() <= MAX_TOOL_ARG_VALUE_BYTES * 2 => {
                serde_json::from_str::<Value>(raw).unwrap_or_else(|_| value.clone())
            }
            Some(raw) => Value::String(truncate_utf8(raw, MAX_TOOL_ARG_VALUE_BYTES)),
            None => value.clone(),
        };
        let bounded = bound_arg_value(next, budget.min(MAX_TOOL_ARG_VALUE_BYTES), 0);
        let cost = estimate_value_bytes(&bounded);
        budget = budget.saturating_sub(cost);
        decoded.insert(key.clone(), bounded);
    }
    Value::Object(decoded)
}

fn bound_arg_value(value: Value, max_bytes: usize, depth: usize) -> Value {
    match value {
        Value::String(text) => Value::String(truncate_utf8(&text, max_bytes)),
        Value::Array(items) if depth < 3 => {
            let mut out = Vec::with_capacity(items.len().min(16));
            let mut remaining = max_bytes;
            for item in items.into_iter().take(16) {
                if remaining < 8 {
                    break;
                }
                let bounded = bound_arg_value(item, remaining, depth + 1);
                remaining = remaining.saturating_sub(estimate_value_bytes(&bounded));
                out.push(bounded);
            }
            Value::Array(out)
        }
        Value::Object(map) if depth < 3 => {
            let mut out = Map::with_capacity(map.len().min(16));
            let mut remaining = max_bytes;
            for (k, v) in map.into_iter().take(16) {
                let key_cost = json_string_encoded_len(&k) + 2;
                if remaining <= key_cost + 6 {
                    break;
                }
                remaining -= key_cost;
                let bounded = bound_arg_value(v, remaining, depth + 1);
                remaining = remaining.saturating_sub(estimate_value_bytes(&bounded));
                out.insert(k, bounded);
            }
            Value::Object(out)
        }
        Value::Array(_) | Value::Object(_) => {
            Value::String(truncate_utf8(&value.to_string(), max_bytes))
        }
        other => other,
    }
}

fn json_byte_encoded_len(byte: u8) -> usize {
    match byte {
        b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 2,
        0x00..=0x1f => 6,
        _ => 1,
    }
}

fn json_string_encoded_len(text: &str) -> usize {
    2 + text.bytes().map(json_byte_encoded_len).sum::<usize>()
}

fn estimate_value_bytes(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) => 6,
        Value::Number(_) => 16,
        Value::String(text) => json_string_encoded_len(text),
        Value::Array(items) => 2 + items.iter().map(estimate_value_bytes).sum::<usize>(),
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(k, v)| json_string_encoded_len(k) + 2 + estimate_value_bytes(v))
                .sum::<usize>()
        }
    }
}

fn strip_tool_timestamps(content: &str) -> &str {
    let mut rest = content;
    for prefix in ["Created At:", "Completed At:"] {
        if rest.starts_with(prefix) {
            if let Some((_, after)) = rest.split_once('\n') {
                rest = after;
            }
        }
    }
    rest.trim()
}

pub(super) fn parse_parent_subagent_completion(content: &str) -> Option<(String, Option<String>)> {
    if let Some((sender, body)) = parse_system_message(content) {
        if let Some(idle) = parse_idle_notice(body) {
            return Some(idle);
        }
        if sender != "system" && is_safe_id(sender) {
            let output = (!body.is_empty()).then(|| body.to_owned());
            return Some((sender.to_owned(), output));
        }
    }
    parse_idle_notice(content)
}

fn parse_idle_notice(text: &str) -> Option<(String, Option<String>)> {
    let after = text.split_once("Subagent ")?.1;
    let (child_id, rest) = after.split_once(" has gone idle")?;
    let child_id = child_id.trim();
    if !is_safe_id(child_id) {
        return None;
    }
    let response = rest
        .split_once("most recent response:")
        .map(|(_, tail)| strip_system_message_tail(tail))
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    Some((child_id.to_owned(), response))
}

fn parse_system_message(raw: &str) -> Option<(&str, &str)> {
    let line = raw.split_once("[Message] ")?.1;
    let after_sender = line.split_once("sender=")?.1;
    let sender = after_sender.split_whitespace().next()?;
    let content = after_sender.split_once(" content=")?.1;
    Some((sender, strip_system_message_tail(content)))
}

fn strip_system_message_tail(raw: &str) -> &str {
    raw.split_once("</SYSTEM_MESSAGE>")
        .map_or(raw, |(head, _)| head)
        .trim()
}

pub(super) fn parse_swarm_brief(text: &str) -> Option<(String, String)> {
    let rest = text.trim_start().strip_prefix('@')?;
    let end = rest
        .find(|ch: char| ch.is_whitespace() || ch == ':')
        .unwrap_or(rest.len());
    let target = &rest[..end];
    if target.is_empty() {
        return None;
    }
    let body = rest[end..]
        .trim_start_matches([':', ' ', '\t', '\n'])
        .trim();
    if body.is_empty() {
        return None;
    }
    Some((target.to_owned(), truncate_utf8(body, MAX_CHILD_TEXT_BYTES)))
}

pub(super) fn parse_swarm_worker_role(role: &str) -> Option<String> {
    let inner = role
        .strip_prefix("Swarm Worker (")?
        .strip_suffix(')')?
        .trim();
    (!inner.is_empty()).then(|| inner.to_owned())
}

pub(super) fn read_child_initial_prompt(brain_root: &Path, child_id: &str) -> Option<String> {
    let path = brain_root
        .join(child_id)
        .join(".system_generated/logs/transcript.jsonl");
    let mut file = File::open(path).ok()?;
    let mut buf = vec![0u8; 64 * 1024];
    let read = file.read(&mut buf).ok()?;
    buf.truncate(read);
    let first_line = buf.split(|&b| b == b'\n').next()?;
    let entry: ParentTranscriptLine = serde_json::from_slice(first_line).ok()?;
    if entry.kind.as_deref() != Some("SYSTEM_MESSAGE") {
        return None;
    }
    let (_, body) = parse_system_message(entry.content.as_deref()?)?;
    (!body.is_empty()).then(|| truncate_utf8(body, MAX_CHILD_TEXT_BYTES))
}

pub(super) fn read_json_if_changed(
    path: &Path,
    cached_stamp: &mut Option<FileStamp>,
) -> Option<Value> {
    let meta = fs::metadata(path).ok()?;
    let next_stamp = FileStamp::from_metadata(&meta);
    if cached_stamp.as_ref() == Some(&next_stamp) {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let value = serde_json::from_slice::<Value>(&bytes).ok()?;
    *cached_stamp = Some(next_stamp);
    Some(value)
}

pub(super) fn subagent_block_id(child_id: &str) -> String {
    format!("subagent-{child_id}")
}

pub(super) fn short_id(id: &str) -> String {
    if id.len() > 8 {
        id[..8].to_owned()
    } else {
        id.to_owned()
    }
}

pub(super) fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Truncate `text` on a UTF-8 char boundary so its JSON-escaped payload fits within `max_bytes`.
pub(super) fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len().saturating_mul(6) <= max_bytes {
        return text.to_owned();
    }
    let mut encoded = 0usize;
    let mut end = 0usize;
    for (idx, ch) in text.char_indices() {
        let ch_len = if ch.is_ascii() {
            json_byte_encoded_len(ch as u8)
        } else {
            ch.len_utf8()
        };
        if encoded + ch_len > max_bytes {
            return text[..end].to_owned();
        }
        encoded += ch_len;
        end = idx + ch.len_utf8();
    }
    text.to_owned()
}

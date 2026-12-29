// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use flate2::{write::GzEncoder, Compression};
use regex::{Captures, Regex};
use serde_json::{json, Value};
use wegent_runtime_logging::{read_file_tail, read_recent_executor_log_tail};

use super::*;

const DEFAULT_TAIL_MAX_BYTES: usize = 512 * 1024;
const MIN_TAIL_MAX_BYTES: usize = 4 * 1024;
const MAX_TOTAL_RAW_BYTES: usize = 512 * 1024;
const MAX_CHILD_LOG_BYTES: usize = 128 * 1024;
// Match runtime_rpc_encoding.rs:20 (980_000 bytes) with safe headroom for outer RPC envelope fields.
const RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES: usize = 512 * 1024;
const SAFE_TRANSPORT_ENCODED_BYTES: usize = 900_000;
const ALLOWLISTED_CHILD_LOGS: [&str; 2] = ["space-mcp.log", "wework-browser-mcp.log"];

struct RedactionPatterns {
    authorization: Regex,
    bearer: Regex,
    quoted_credential_pair: Regex,
    cookie_header: Regex,
    credential_pair: Regex,
    url_userinfo: Regex,
    url_userinfo_token: Regex,
    query_secret: Regex,
    jwt: Regex,
    prefixed_key: Regex,
    sensitive_header: Regex,
    email: Regex,
    current_home: Option<HomeDirMatcher>,
}

struct HomeDirMatcher {
    is_windows: bool,
    first_segment: String,
    segment_units: Vec<Vec<u16>>,
    anchor_regex: Option<Regex>,
}

fn parse_hex4(bytes: &[u8], pos: usize) -> Option<u16> {
    if pos + 4 > bytes.len() {
        return None;
    }
    let mut value = 0u16;
    for &b in &bytes[pos..pos + 4] {
        let digit = match b {
            b'0'..=b'9' => (b - b'0') as u16,
            b'A'..=b'F' => (b - b'A' + 10) as u16,
            b'a'..=b'f' => (b - b'a' + 10) as u16,
            _ => return None,
        };
        value = (value << 4) | digit;
    }
    Some(value)
}

fn is_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '-'
}

fn is_ident_at(text: &str, byte_index: usize) -> bool {
    let bytes = text.as_bytes();
    if byte_index >= bytes.len() {
        return false;
    }
    if bytes[byte_index] == b'\\' && byte_index + 5 < bytes.len() && bytes[byte_index + 1] == b'u' {
        if let Some(unit) = parse_hex4(bytes, byte_index + 2) {
            if (0xd800..=0xdbff).contains(&unit)
                && byte_index + 11 < bytes.len()
                && bytes[byte_index + 6] == b'\\'
                && bytes[byte_index + 7] == b'u'
            {
                if let Some(low) = parse_hex4(bytes, byte_index + 8) {
                    if (0xdc00..=0xdfff).contains(&low) {
                        let cp =
                            (((unit - 0xd800) as u32) << 10) + ((low - 0xdc00) as u32) + 0x10000;
                        if let Some(ch) = char::from_u32(cp) {
                            return is_ident_char(ch);
                        }
                    }
                }
            }
            if let Some(ch) = char::from_u32(unit as u32) {
                return is_ident_char(ch);
            }
        }
    }
    text.get(byte_index..)
        .and_then(|rest| rest.chars().next())
        .is_some_and(is_ident_char)
}

fn is_home_path_right_boundary(text: &str, byte_index: usize) -> bool {
    let bytes = text.as_bytes();
    if byte_index >= bytes.len() {
        return true;
    }
    if bytes[byte_index] == b'.' {
        let mut dot_end = byte_index;
        while dot_end < bytes.len() && bytes[dot_end] == b'.' {
            dot_end += 1;
        }
        if dot_end >= bytes.len() {
            return true;
        }
        return !is_ident_at(text, dot_end);
    }
    !is_ident_at(text, byte_index)
}

fn match_segment_at(text: &str, pos: usize, units: &[u16], is_windows: bool) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut p = pos;
    let mut i = 0usize;
    while i < units.len() {
        if p >= bytes.len() {
            return None;
        }
        let expected = units[i];
        if expected < 0x80 {
            let mut b = bytes[p];
            if is_windows && b.is_ascii_uppercase() {
                b = b.to_ascii_lowercase();
            }
            if b as u16 == expected {
                p += 1;
                i += 1;
                continue;
            }
            return None;
        }
        // Check JSON \uXXXX or \\uXXXX escape for non-ASCII UTF-16 code units.
        if bytes[p] == b'\\' {
            if p + 5 < bytes.len()
                && bytes[p + 1] == b'u'
                && parse_hex4(bytes, p + 2) == Some(expected)
            {
                p += 6;
                i += 1;
                continue;
            }
            if p + 6 < bytes.len()
                && bytes[p + 1] == b'\\'
                && bytes[p + 2] == b'u'
                && parse_hex4(bytes, p + 3) == Some(expected)
            {
                p += 7;
                i += 1;
                continue;
            }
        }
        // Check raw UTF-8 character encoded as 1 or 2 UTF-16 code units.
        let ch = text.get(p..)?.chars().next()?;
        let mut utf16_buf = [0u16; 2];
        let encoded = ch.encode_utf16(&mut utf16_buf);
        if i + encoded.len() <= units.len() && &units[i..i + encoded.len()] == encoded {
            p += ch.len_utf8();
            i += encoded.len();
            continue;
        }
        return None;
    }
    Some(p)
}

fn build_home_dir_matcher(home_path: &str) -> Option<HomeDirMatcher> {
    let normalized = home_path.trim_end_matches(['/', '\\']);
    if normalized.is_empty() {
        return None;
    }
    if normalized.len() == 2
        && normalized.as_bytes()[0].is_ascii_alphabetic()
        && normalized.as_bytes()[1] == b':'
    {
        return None;
    }
    let is_windows = normalized.contains('\\')
        || (normalized.len() >= 2
            && normalized.as_bytes()[0].is_ascii_alphabetic()
            && normalized.as_bytes()[1] == b':');
    let raw_segments: Vec<&str> = normalized
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .collect();
    if raw_segments.is_empty() {
        return None;
    }
    let segment_units: Vec<Vec<u16>> = raw_segments
        .iter()
        .map(|segment| {
            let normalized_seg = if is_windows {
                segment.to_ascii_lowercase()
            } else {
                (*segment).to_owned()
            };
            normalized_seg.encode_utf16().collect()
        })
        .collect();
    let first_segment = raw_segments[0].to_owned();
    let anchor_regex = if is_windows {
        Regex::new(&format!(r"(?i){}[\\/]", regex::escape(&first_segment))).ok()
    } else if let Some(&first_unit) = segment_units[0].first() {
        if first_unit >= 0x80 {
            let first_char = first_segment.chars().next()?;
            Regex::new(&format!(
                r"(?i)(?:{}|\\{{1,2}}u{:04x})",
                regex::escape(&first_char.to_string()),
                first_unit
            ))
            .ok()
        } else {
            None
        }
    } else {
        None
    };
    Some(HomeDirMatcher {
        is_windows,
        first_segment,
        segment_units,
        anchor_regex,
    })
}

fn replace_home_dir_linear(text: &str, matcher: &HomeDirMatcher) -> String {
    if matcher.segment_units.is_empty() {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut out_cursor = 0usize;
    let mut search_pos = 0usize;
    let mut last_match_end: Option<usize> = None;

    while search_pos < text.len() {
        let idx = if let Some(anchor) = &matcher.anchor_regex {
            let Some(found) = anchor.find_at(text, search_pos) else {
                break;
            };
            found.start()
        } else {
            let Some(rel_idx) = text[search_pos..].find(matcher.first_segment.as_str()) else {
                break;
            };
            search_pos + rel_idx
        };

        let mut match_start = idx;
        let mut valid_prefix = true;
        if !matcher.is_windows {
            if idx == 0 || bytes[idx - 1] != b'/' {
                valid_prefix = false;
            } else {
                match_start = if idx >= 2 && bytes[idx - 2] == b'\\' {
                    idx - 2
                } else {
                    idx - 1
                };
            }
        }

        if !valid_prefix || match_start < out_cursor || last_match_end == Some(match_start) {
            search_pos = idx + 1;
            while search_pos < text.len() && !text.is_char_boundary(search_pos) {
                search_pos += 1;
            }
            continue;
        }

        let mut pos_opt =
            match_segment_at(text, idx, &matcher.segment_units[0], matcher.is_windows);
        let mut first_separator_end = idx + 1;
        for (offset, seg) in matcher.segment_units[1..].iter().enumerate() {
            let Some(mut pos) = pos_opt else {
                break;
            };
            if matcher.is_windows {
                if pos < bytes.len() && bytes[pos] == b'/' {
                    pos += 1;
                    if offset == 0 {
                        first_separator_end = pos;
                    }
                    pos_opt = match_segment_at(text, pos, seg, true);
                } else if pos < bytes.len() && bytes[pos] == b'\\' {
                    let bs_start = pos;
                    while pos < bytes.len() && bytes[pos] == b'\\' {
                        pos += 1;
                    }
                    let bs_count = pos - bs_start;
                    if offset == 0 {
                        first_separator_end = pos;
                    }
                    let mut next_pos = match_segment_at(text, pos, seg, true);
                    if next_pos.is_none()
                        && bs_count >= 2
                        && seg.first().is_some_and(|&u| u >= 0x80)
                    {
                        next_pos = match_segment_at(text, pos - 1, seg, true);
                    }
                    if next_pos.is_none()
                        && bs_count >= 3
                        && seg.first().is_some_and(|&u| u >= 0x80)
                    {
                        next_pos = match_segment_at(text, pos - 2, seg, true);
                    }
                    pos_opt = next_pos;
                } else {
                    pos_opt = None;
                }
            } else if pos < bytes.len() && bytes[pos] == b'/' {
                pos += 1;
                pos_opt = match_segment_at(text, pos, seg, false);
            } else if pos + 1 < bytes.len() && bytes[pos] == b'\\' && bytes[pos + 1] == b'/' {
                pos += 2;
                pos_opt = match_segment_at(text, pos, seg, false);
            } else {
                pos_opt = None;
            }
        }

        if let Some(end_pos) = pos_opt.filter(|&end_pos| is_home_path_right_boundary(text, end_pos))
        {
            out.push_str(&text[out_cursor..match_start]);
            out.push('~');
            out_cursor = end_pos;
            last_match_end = Some(end_pos);
            search_pos = end_pos;
        } else {
            search_pos = if matcher.is_windows {
                first_separator_end.max(idx + 1)
            } else {
                idx + 1
            };
            while search_pos < text.len() && !text.is_char_boundary(search_pos) {
                search_pos += 1;
            }
        }
    }

    if out_cursor == 0 {
        return text.to_owned();
    }
    out.push_str(&text[out_cursor..]);
    out
}

fn redaction_patterns() -> &'static RedactionPatterns {
    static PATTERNS: OnceLock<RedactionPatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| RedactionPatterns {
        authorization: Regex::new(
            r#"(?i)((?:\\?["'])?\bauthorization(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\")?|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|(?:basic|bearer)\s+[A-Za-z0-9._~+/-]+=*|\[REDACTED\]|[^\r\n]+)"#,
        )
        .expect("authorization regex"),
        bearer: Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]+").expect("bearer regex"),
        quoted_credential_pair: Regex::new(
            r#"(?i)((?:\\?["'])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret|token|set-cookie|cookie)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\")?|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?)"#,
        )
        .expect("quoted_credential_pair regex"),
        cookie_header: Regex::new(r"(?i)\b((?:set-)?cookie\s*:\s*)[^\r\n]+")
            .expect("cookie_header regex"),
        credential_pair: Regex::new(
            r#"(?i)(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret|token|cookie)["']?\s*[:=]\s*)[^\s,"'&;}\r\n]+"#,
        )
        .expect("credential_pair regex"),
        url_userinfo: Regex::new(r#"(?i)\b([a-z][a-z0-9+.-]{1,15}://[^\s/:?#"<>]*:)[^\s/?#"<>]+@"#)
            .expect("url_userinfo regex"),
        url_userinfo_token: Regex::new(r#"(?i)\b([a-z][a-z0-9+.-]{1,15}://)[^\s/:?#"<>@]+@"#)
            .expect("url_userinfo_token regex"),
        query_secret: Regex::new(
            r#"(?i)([?&](?:token|access_token|refresh_token|auth|auth_token|code|ticket|key|api_key|secret|sig|signature|password)=)[^&\s#"']+"#,
        )
        .expect("query_secret regex"),
        jwt: Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
            .expect("jwt regex"),
        prefixed_key: Regex::new(
            r"\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|wg-[A-Za-z0-9_-]{16,})\b",
        )
        .expect("prefixed_key regex"),
        sensitive_header: Regex::new(
            r#"(?i)((?:\\?["'])?\b(?:x-acs-dingtalk-access-token|x-api-key|x-auth-token)(?:\\?["'])?\s*[:=]\s*)(\\"(?:\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*(?:\\")?|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s,"';}\r\n]+)"#,
        )
        .expect("sensitive_header regex"),
        email: Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
            .expect("email regex"),
        current_home: dirs::home_dir()
            .and_then(|path| path.to_str().map(build_home_dir_matcher))
            .flatten(),
    })
}

fn preserve_quote_replacement(captures: &Captures<'_>) -> String {
    let field = captures.get(1).map_or("", |m| m.as_str());
    let credential = captures.get(2).map_or("", |m| m.as_str());
    let quote = if credential.starts_with("\\\"") {
        "\\\""
    } else if credential.starts_with('"') {
        "\""
    } else if credential.starts_with('\'') {
        "'"
    } else {
        ""
    };
    format!("{field}{quote}[REDACTED]{quote}")
}

pub(crate) fn redact_diagnostic_text(content: &str) -> String {
    redact_diagnostic_text_with_home_matcher(content, redaction_patterns().current_home.as_ref())
}

fn redact_diagnostic_text_with_home_matcher(
    content: &str,
    home_matcher: Option<&HomeDirMatcher>,
) -> String {
    let patterns = redaction_patterns();
    let value = patterns
        .authorization
        .replace_all(content, preserve_quote_replacement);
    let value = patterns
        .sensitive_header
        .replace_all(&value, preserve_quote_replacement);
    let value = patterns.bearer.replace_all(&value, "${1}[REDACTED]");
    let value = patterns
        .quoted_credential_pair
        .replace_all(&value, preserve_quote_replacement);
    let value = patterns.cookie_header.replace_all(&value, "${1}[REDACTED]");
    let value = patterns
        .credential_pair
        .replace_all(&value, "${1}[REDACTED]");
    let value = patterns.url_userinfo.replace_all(&value, "${1}[REDACTED]@");
    let value = patterns
        .url_userinfo_token
        .replace_all(&value, "${1}[REDACTED]@");
    let value = patterns.query_secret.replace_all(&value, "${1}[REDACTED]");
    let value = patterns.jwt.replace_all(&value, "[REDACTED_JWT]");
    let value = patterns.prefixed_key.replace_all(&value, "[REDACTED_KEY]");
    let value = patterns.email.replace_all(&value, "[REDACTED_EMAIL]");
    if let Some(matcher) = home_matcher {
        return replace_home_dir_linear(&value, matcher);
    }
    value.into_owned()
}

fn bound_redacted_tail(content: String, max_bytes: usize) -> (String, bool) {
    if content.len() <= max_bytes {
        return (content, false);
    }
    if max_bytes == 0 {
        return (String::new(), true);
    }
    let mut start = content.len() - max_bytes;
    while start < content.len() && !content.is_char_boundary(start) {
        start += 1;
    }
    let slice = &content[start..];
    let slice = match slice.find('\n') {
        Some(newline) => &slice[newline + 1..],
        None => "",
    };
    (slice.to_owned(), true)
}

fn resolve_executor_logs_dir(executor_home: &Path, configured_log_dir: Option<&Path>) -> PathBuf {
    configured_log_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| executor_home.join("logs"))
}

fn resolve_claude_home() -> PathBuf {
    wegent_claude_harness::claude_code::default_claude_config_dir()
}

struct DiagnosticLogSources<'a> {
    executor_home: &'a Path,
    configured_log_dir: Option<&'a Path>,
    codex_home: &'a Path,
    claude_home: &'a Path,
}

fn collect_diagnostics_logs(sources: &DiagnosticLogSources<'_>, max_bytes: usize) -> Vec<Value> {
    let total_budget = max_bytes.clamp(MIN_TAIL_MAX_BYTES, MAX_TOTAL_RAW_BYTES);
    // Reserve an independent quota per allowlisted MCP log so one noisy MCP log cannot starve the other.
    let per_mcp_budget = (total_budget * 10 / 100).min(MAX_CHILD_LOG_BYTES);
    let mut codex_budget = (total_budget * 20 / 100).min(MAX_CHILD_LOG_BYTES);
    let mut claude_budget = (total_budget * 15 / 100).min(MAX_CHILD_LOG_BYTES);

    let mut child_logs = Vec::new();
    let mut child_bytes_used = 0usize;

    let logs_dir = resolve_executor_logs_dir(sources.executor_home, sources.configured_log_dir);
    for file_name in ALLOWLISTED_CHILD_LOGS {
        if per_mcp_budget == 0 {
            break;
        }
        let candidate = logs_dir.join(file_name);
        if let Ok(Some(tail)) = read_file_tail(&candidate, per_mcp_budget) {
            if !tail.content.is_empty() || tail.truncated {
                let (redacted, post_truncated) =
                    bound_redacted_tail(redact_diagnostic_text(&tail.content), per_mcp_budget);
                let used = redacted.len();
                child_bytes_used = child_bytes_used.saturating_add(used);
                child_logs.push(json!({
                    "name": file_name,
                    "content": redacted,
                    "truncated": tail.truncated || post_truncated,
                    "sourceBytes": tail.source_bytes,
                }));
            }
        }
    }

    let codex_before = codex_budget;
    collect_recent_dir_logs(
        &sources.codex_home.join("log"),
        "subprocesses/codex",
        codex_budget,
        2,
        &mut codex_budget,
        &mut child_logs,
    );
    child_bytes_used = child_bytes_used.saturating_add(codex_before.saturating_sub(codex_budget));

    let claude_before = claude_budget;
    collect_recent_dir_logs(
        &sources.claude_home.join("logs"),
        "subprocesses/claude",
        claude_budget,
        2,
        &mut claude_budget,
        &mut child_logs,
    );
    child_bytes_used = child_bytes_used.saturating_add(claude_before.saturating_sub(claude_budget));

    // Give executor.log at least 45% of the total budget, plus any unused child quota.
    let executor_budget = total_budget.saturating_sub(child_bytes_used);
    let mut logs = Vec::with_capacity(child_logs.len() + 1);
    if executor_budget > 0 {
        if let Some(tail) = read_recent_executor_log_tail(executor_budget) {
            let (redacted, post_truncated) =
                bound_redacted_tail(redact_diagnostic_text(&tail.content), executor_budget);
            logs.push(json!({
                "name": "executor.log",
                "content": redacted,
                "truncated": tail.truncated || post_truncated,
                "sourceBytes": tail.source_bytes,
            }));
        }
    }
    logs.extend(child_logs);
    logs
}

fn build_response_payload(device_id: &str, logs: &[Value]) -> Value {
    json!({
        "deviceId": device_id,
        "executorVersion": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "logs": logs,
    })
}

fn estimated_runtime_rpc_encoded_bytes(response: &Value) -> usize {
    let Ok(raw) = serde_json::to_vec(response) else {
        return usize::MAX;
    };
    if raw.len() <= RUNTIME_RPC_COMPRESSION_THRESHOLD_BYTES {
        return raw.len();
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    if encoder.write_all(&raw).is_err() {
        return usize::MAX;
    }
    let Ok(compressed) = encoder.finish() else {
        return usize::MAX;
    };
    let envelope = json!({
        "__runtimeRpcEncoding": "gzip+base64+json",
        "payload": "",
        "rawBytes": raw.len(),
        "compressedBytes": compressed.len(),
    });
    serde_json::to_vec(&envelope)
        .ok()
        .and_then(|bytes| {
            bytes
                .len()
                .checked_add(base64::encoded_len(compressed.len(), true)?)
        })
        .unwrap_or(usize::MAX)
}

fn enforce_transport_encoded_budget(device_id: &str, logs: &mut [Value], max_encoded_bytes: usize) {
    // Bound worst-case high-entropy or escape-heavy logs so runtime_rpc_encoding never rejects the response.
    for _ in 0..16 {
        let encoded_bytes =
            estimated_runtime_rpc_encoded_bytes(&build_response_payload(device_id, logs));
        if encoded_bytes <= max_encoded_bytes {
            return;
        }
        let Some((largest_index, largest_len)) = logs
            .iter()
            .enumerate()
            .filter_map(|(index, entry)| {
                let len = entry["content"].as_str().map(str::len).unwrap_or(0);
                (len > 0).then_some((index, len))
            })
            .max_by_key(|(_, len)| *len)
        else {
            return;
        };
        let target_len = if encoded_bytes == usize::MAX || largest_len <= 1024 {
            largest_len / 2
        } else {
            let scaled = largest_len
                .saturating_mul(max_encoded_bytes)
                .checked_div(encoded_bytes)
                .unwrap_or(largest_len / 2);
            scaled.min(largest_len.saturating_sub(largest_len / 4))
        };
        let current = logs[largest_index]["content"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let (trimmed, _) = bound_redacted_tail(current, target_len);
        logs[largest_index]["content"] = Value::String(trimmed);
        logs[largest_index]["truncated"] = Value::Bool(true);
    }
}

fn is_rotated_log_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".log") || lower.ends_with(".log.bak") {
        return true;
    }
    if let Some((_, suffix)) = lower.rsplit_once(".log.") {
        return !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit());
    }
    false
}

fn collect_recent_dir_logs(
    directory: &Path,
    archive_prefix: &str,
    per_file_cap: usize,
    max_files: usize,
    remaining_total: &mut usize,
    output: &mut Vec<Value>,
) {
    let Ok(read_dir) = fs::read_dir(directory) else {
        return;
    };
    let mut candidates = Vec::new();
    for entry in read_dir.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !is_rotated_log_filename(name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().ok();
        candidates.push((modified, name.to_owned(), path));
    }
    if candidates.len() > max_files {
        candidates.select_nth_unstable_by(max_files, |left, right| right.0.cmp(&left.0));
        candidates.truncate(max_files);
    }
    candidates.sort_by_key(|left| std::cmp::Reverse(left.0));
    for (_, name, path) in candidates {
        if *remaining_total == 0 {
            break;
        }
        let budget = per_file_cap.min(*remaining_total);
        if let Ok(Some(tail)) = read_file_tail(&path, budget) {
            if !tail.content.is_empty() || tail.truncated {
                let (redacted, post_truncated) =
                    bound_redacted_tail(redact_diagnostic_text(&tail.content), budget);
                *remaining_total = remaining_total.saturating_sub(redacted.len());
                output.push(json!({
                    "name": format!("{archive_prefix}/{name}"),
                    "content": redacted,
                    "truncated": tail.truncated || post_truncated,
                    "sourceBytes": tail.source_bytes,
                }));
            }
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn tail_diagnostics_logs(
        &self,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let requested = payload["maxBytes"]
            .as_u64()
            .map(|value| value as usize)
            .unwrap_or(DEFAULT_TAIL_MAX_BYTES);
        let max_bytes = requested.clamp(MIN_TAIL_MAX_BYTES, MAX_TOTAL_RAW_BYTES);
        let executor_home = crate::config::paths::executor_home();
        let codex_home = crate::config::paths::wework_codex_home();
        let claude_home = resolve_claude_home();
        let configured_log_dir = std::env::var("WEGENT_EXECUTOR_LOG_DIR")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let device_id = self.device_id.clone();
        let response_device_id = device_id.clone();
        let logs = tokio::task::spawn_blocking(move || {
            let sources = DiagnosticLogSources {
                executor_home: &executor_home,
                configured_log_dir: configured_log_dir.as_deref(),
                codex_home: &codex_home,
                claude_home: &claude_home,
            };
            let mut logs = collect_diagnostics_logs(&sources, max_bytes);
            enforce_transport_encoded_budget(
                &response_device_id,
                &mut logs,
                SAFE_TRANSPORT_ENCODED_BYTES,
            );
            logs
        })
        .await
        .map_err(|error| AppIpcError::new("diagnostics_failed", error.to_string()))?;

        Ok(build_response_payload(&device_id, &logs))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_jwt_emails_query_secrets_and_home_paths() {
        let raw = concat!(
            "Authorization: Bearer secret-bearer-123\n",
            "Authorization: Basic dXNlcjpzZWNyZXQ=\n",
            "Authorization: Digest username=\"alice\", response=\"digest-secret-999\"\n",
            "{\"headers\":{\"authorization\":\"Basic ZGV2OnBhc3M=\"}}\n",
            "error=\"{\\\"Authorization\\\":\\\"Basic ZGV2OnBhc3My\\\"}\"\n",
            "error=\"{\\\"Authorization\\\":\\\"Digest username=\\\\\\\"bob\\\\\\\", response=\\\\\\\"dig-2\\\"\\\"}\"\n",
            "error=\"{\\\"x-api-key\\\":\\\"escaped-api-key-999\\\"}\"\n",
            "x-acs-dingtalk-access-token: dt-token-999\n",
            "token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456\n",
            "key=sk-1234567890abcdefghij\n",
            "https://user:pass@example.com/path?code=secretcode&foo=bar\n",
            "https://alice:first@second@internal/path\n",
            "https://alice:first:second@internal/path\n",
            "https://o'brien:pa'ss@internal/path\n",
            "https://alice:a'b@c@internal/path\n",
            "https://alice@corp.example:email-pass@internal/path\n",
            "https://opaque-token-123@git.internal/org/repo.git\n",
            "postgres://dbadmin:pg:s3cr3t@db.internal:5432/app\n",
            "redis://:redis-s3cr3t@127.0.0.1:6379/0\n",
            "mysql://root:my-s3cr3t@127.0.0.1:3306/wegent\n",
            "http://example.com:8080/public@tag\n",
            "http://example.com/public@tag\n",
            "error=\"token=\\\"escaped secret value\\\"\"\n",
            "error=\"{\\\"token\\\":\\\"escaped json secret\\\"}\"\n",
            "{\"access_token\":\"unclosed-partial-secret",
            "\ncontact alice.smith@example.com\n",
        );
        let redacted = redact_diagnostic_text(raw);
        for secret in [
            "secret-bearer-123",
            "dXNlcjpzZWNyZXQ=",
            "digest-secret-999",
            "ZGV2OnBhc3M=",
            "ZGV2OnBhc3My",
            "dig-2",
            "escaped-api-key-999",
            "dt-token-999",
            "eyJhbGciOiJIUzI1NiJ9",
            "sk-1234567890abcdefghij",
            "user:pass@",
            "first@second",
            "first:second",
            "alice:first:",
            "pa'ss",
            "a'b@c",
            "email-pass",
            "alice@corp.example",
            "opaque-token-123",
            "pg:s3cr3t",
            "dbadmin:pg:",
            "redis-s3cr3t",
            "my-s3cr3t",
            "escaped secret value",
            "escaped json secret",
            "unclosed-partial-secret",
            "secretcode",
            "alice.smith@example.com",
        ] {
            assert!(
                !redacted.contains(secret),
                "Expected secret {secret:?} to be redacted in:\n{redacted}"
            );
        }
        assert!(redacted.contains("{\"headers\":{\"authorization\":\"[REDACTED]\"}}"));
        assert!(redacted.contains("error=\"{\\\"Authorization\\\":\\\"[REDACTED]\\\"}\""));
        assert!(redacted.contains("error=\"{\\\"x-api-key\\\":\\\"[REDACTED]\\\"}\""));
        assert!(redacted.contains("error=\"{\\\"token\\\":\\\"[REDACTED]\\\"}\""));
        assert!(redacted.contains("https://alice:[REDACTED]@internal/path"));
        assert!(redacted.contains("https://o'brien:[REDACTED]@internal/path"));
        assert!(redacted.contains("https://[REDACTED]@corp.example:[REDACTED]@internal/path"));
        assert!(redacted.contains("https://[REDACTED]@git.internal/org/repo.git"));
        assert!(redacted.contains("postgres://dbadmin:[REDACTED]@db.internal:5432/app"));
        assert!(redacted.contains("redis://:[REDACTED]@127.0.0.1:6379/0"));
        assert!(redacted.contains("mysql://root:[REDACTED]@127.0.0.1:3306/wegent"));
        assert!(redacted.contains("http://example.com:8080/public@tag"));
        assert!(redacted.contains("http://example.com/public@tag"));
        assert!(redacted.contains("[REDACTED]"));
        assert!(redacted.contains("[REDACTED_EMAIL]"));

        // Exact current-user home directory redaction: handles spaces, double spaces,
        // apostrophes, punctuation delimiters, cross-platform slashes, and arbitrary JSON
        // backslash escaping without swallowing trailing log text.
        let win_space = build_home_dir_matcher(r"C:\Users\Alice Smith\");
        let win_out = redact_diagnostic_text_with_home_matcher(
            concat!(
                "err=C:\\Users\\Alice Smith: denied\n",
                "PATH=C:\\Users\\Alice Smith;C:\\Windows\n",
                "fwd=C:\\Users\\Alice Smith/repo\n",
                "paren=(C:\\Users\\Alice Smith), next\n",
                "case=c:\\users\\alice smith\\repo\n",
                "{\"cwd\":\"C:\\\\Users\\\\Alice Smith\\\\repo\",\"nested\":\"C:\\\\\\\\Users\\\\\\\\Alice Smith\\\\\\\\repo\",\"deep\":\"C:\\\\\\\\\\\\\\\\Users\\\\\\\\\\\\\\\\Alice Smith\\\\\\\\\\\\\\\\repo\"}\n",
            ),
            win_space.as_ref(),
        );
        assert!(!win_out.contains("Alice Smith"));
        assert!(!win_out.contains("alice smith"));
        assert!(win_out.contains("err=~: denied"));
        assert!(win_out.contains("PATH=~;C:\\Windows"));
        assert!(win_out.contains("fwd=~/repo"));
        assert!(win_out.contains("paren=(~), next"));
        assert!(win_out.contains("case=~\\repo"));
        assert!(win_out.contains(
            "{\"cwd\":\"~\\\\repo\",\"nested\":\"~\\\\\\\\repo\",\"deep\":\"~\\\\\\\\\\\\\\\\repo\"}"
        ));

        let win_double_space = build_home_dir_matcher(r"C:\Users\Alice  Smith");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r"C:\Users\Alice  Smith\repo",
                win_double_space.as_ref()
            ),
            r"~\repo"
        );

        let win_apos = build_home_dir_matcher(r"C:\Users\O'Brien");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                "C:\\Users\\O'Brien: denied C:\\Users\\O'Brien\\repo",
                win_apos.as_ref()
            ),
            "~: denied ~\\repo"
        );

        let custom_unix = build_home_dir_matcher("/opt/My Home/alice/");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                "/opt/My Home/alice: denied (/opt/My Home/alice), next /opt/My Home/alice\\repo",
                custom_unix.as_ref()
            ),
            "~: denied (~), next ~\\repo"
        );

        // Sentence-ending periods and ellipses redact cleanly while sibling/Unicode names and prose stay intact.
        let unix_alice = build_home_dir_matcher("/home/alice");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                "failed at /home/alice. failed at /home/alice... next {\"msg\":\"at /home/alice.\"} (/home/alice.) /home/alice/home/alice",
                unix_alice.as_ref()
            ),
            "failed at ~. failed at ~... next {\"msg\":\"at ~.\"} (~.) ~/home/alice"
        );
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                "{\"msg\":\"open /home/alice failed\"} workspace /home/alice opened successfully /home/alice.local /home/alice..cache /home/alice2 /home/alice_other/repo /home/alice用户 /home/alice\\u7528\\u6237",
                unix_alice.as_ref()
            ),
            "{\"msg\":\"open ~ failed\"} workspace ~ opened successfully /home/alice.local /home/alice..cache /home/alice2 /home/alice_other/repo /home/alice用户 /home/alice\\u7528\\u6237"
        );

        let win_alice = build_home_dir_matcher(r"C:\Users\alice");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r"failed in C:\Users\alice. failed in C:\Users\alice... open C:\Users\alice failed to load C:\Users\alice.local C:\Users\alice..cache C:\Users\alice_other\repo",
                win_alice.as_ref()
            ),
            r"failed in ~. failed in ~... open ~ failed to load C:\Users\alice.local C:\Users\alice..cache C:\Users\alice_other\repo"
        );

        // Non-ASCII usernames in raw UTF-8 and JSON \uXXXX escapes (BMP + surrogate pairs).
        let unix_cjk = build_home_dir_matcher("/home/张三");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r#"{"raw":"/home/张三/repo","lower":"/home/\u5f20\u4e09/repo","upper":"/home/\u5F20\u4E09/repo"}"#,
                unix_cjk.as_ref()
            ),
            r#"{"raw":"~/repo","lower":"~/repo","upper":"~/repo"}"#
        );
        let win_cjk = build_home_dir_matcher(r"C:\Users\张三");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r#"{"raw":"C:\\Users\\张三\\repo","escaped":"C:\\Users\\\u5f20\u4e09\\repo","upper":"C:\\Users\\\u5F20\u4E09\\repo","double":"C:\\\\Users\\\\\\u5f20\\u4e09\\\\repo"}"#,
                win_cjk.as_ref()
            ),
            r#"{"raw":"~\\repo","escaped":"~\\repo","upper":"~\\repo","double":"~\\\\repo"}"#
        );
        let unix_supp = build_home_dir_matcher("/home/𠀀");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r#"{"raw":"/home/𠀀/repo","surrogate":"/home/\ud840\udc00/repo"}"#,
                unix_supp.as_ref()
            ),
            r#"{"raw":"~/repo","surrogate":"~/repo"}"#
        );
        let unix_cjk_first = build_home_dir_matcher("/用户/张三");
        assert_eq!(
            redact_diagnostic_text_with_home_matcher(
                r#"{"escaped":"/\u7528\u6237/\u5f20\u4e09/repo"}"#,
                unix_cjk_first.as_ref()
            ),
            r#"{"escaped":"~/repo"}"#
        );
    }

    #[test]
    fn resolves_claude_home_from_env_or_user_default() {
        let default_dir = wegent_claude_harness::claude_code::default_claude_config_dir();
        if std::env::var_os("WEGENT_CLAUDE_HOME").is_none_or(|value| value.is_empty()) {
            assert!(
                default_dir.ends_with(".claude"),
                "Expected default Claude config dir to end with .claude, got {}",
                default_dir.display()
            );
        }
        assert_eq!(resolve_claude_home(), default_dir);
    }

    #[test]
    fn collects_child_logs_with_independent_mcp_quotas_and_configured_homes() {
        let root = tempfile::tempdir().unwrap();
        let custom_codex = tempfile::tempdir().unwrap();
        let custom_claude = tempfile::tempdir().unwrap();
        let logs_dir = root.path().join("logs");
        let codex_logs = custom_codex.path().join("log");
        let claude_logs = custom_claude.path().join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        fs::create_dir_all(&codex_logs).unwrap();
        fs::create_dir_all(&claude_logs).unwrap();
        // Both MCP logs exceed their individual 10% quota so neither can starve the other.
        fs::write(
            logs_dir.join("space-mcp.log"),
            format!(
                "{}\nhello Bearer topsecret-xyz alice@example.com\nspace-tail-marker\n",
                "s".repeat(12 * 1024)
            ),
        )
        .unwrap();
        fs::write(
            logs_dir.join("wework-browser-mcp.log"),
            format!(
                "{}\ntoken=browser-secret-123\nbrowser-tail-marker\n",
                "b".repeat(12 * 1024)
            ),
        )
        .unwrap();
        fs::write(
            codex_logs.join("codex.log"),
            format!("{}\ntail-marker\n", "a".repeat(8192)),
        )
        .unwrap();
        fs::write(
            codex_logs.join("oversized-single.log"),
            format!("token={}secret-sub\n", "z".repeat(8192)),
        )
        .unwrap();
        fs::write(claude_logs.join("claude.log"), "claude-tail-marker\n").unwrap();
        fs::write(claude_logs.join("CLAUDE.LOG.1"), "claude-rotated-marker\n").unwrap();
        fs::write(claude_logs.join("ignored.txt"), "not-a-log\n").unwrap();

        let sources = DiagnosticLogSources {
            executor_home: root.path(),
            configured_log_dir: None,
            codex_home: custom_codex.path(),
            claude_home: custom_claude.path(),
        };
        let logs = collect_diagnostics_logs(&sources, 16 * 1024);
        let space = logs
            .iter()
            .find(|item| item["name"] == "space-mcp.log")
            .expect("space-mcp.log");
        assert_eq!(space["truncated"], json!(true));
        assert!(space["content"]
            .as_str()
            .unwrap()
            .contains("space-tail-marker"));
        assert!(!space["content"].as_str().unwrap().contains("topsecret-xyz"));
        assert!(!space["content"]
            .as_str()
            .unwrap()
            .contains("alice@example.com"));

        let browser = logs
            .iter()
            .find(|item| item["name"] == "wework-browser-mcp.log")
            .expect("wework-browser-mcp.log must not be starved by space-mcp.log");
        assert_eq!(browser["truncated"], json!(true));
        assert!(browser["content"]
            .as_str()
            .unwrap()
            .contains("browser-tail-marker"));
        assert!(!browser["content"]
            .as_str()
            .unwrap()
            .contains("browser-secret-123"));

        let codex = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/codex/codex.log")
            .expect("codex.log from WEGENT_CODEX_HOME");
        assert_eq!(codex["truncated"], json!(true));
        assert!(codex["content"].as_str().unwrap().contains("tail-marker"));

        let claude = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/claude/claude.log")
            .expect("claude.log from WEGENT_CLAUDE_HOME");
        assert!(claude["content"]
            .as_str()
            .unwrap()
            .contains("claude-tail-marker"));

        let claude_rotated = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/claude/CLAUDE.LOG.1")
            .expect("case-insensitive rotated CLAUDE.LOG.1 from WEGENT_CLAUDE_HOME");
        assert!(claude_rotated["content"]
            .as_str()
            .unwrap()
            .contains("claude-rotated-marker"));
        assert!(
            !logs
                .iter()
                .any(|item| item["name"] == "subprocesses/claude/ignored.txt"),
            "non-log files must not be collected from subprocess log directories"
        );

        let oversized_sub = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/codex/oversized-single.log")
            .expect("oversized subprocess log should retain truncation metadata");
        assert_eq!(oversized_sub["truncated"], json!(true));
        assert_eq!(oversized_sub["content"], json!(""));
    }

    #[test]
    fn enforces_safe_transport_encoded_budget_for_high_entropy_logs() {
        // Generate incompressible pseudo-random ASCII with heavy JSON escaping.
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut high_entropy = String::with_capacity(900_000);
        for line in 0..9000 {
            for _ in 0..96 {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let byte = ((seed >> 33) % 94) as u8 + 33;
                high_entropy.push(byte as char);
            }
            high_entropy.push_str(&format!("-{line}\n"));
        }

        let mut logs = vec![
            json!({
                "name": "executor.log",
                "content": high_entropy,
                "truncated": false,
                "sourceBytes": 900_000,
            }),
            json!({
                "name": "subprocesses/codex/codex.log",
                "content": "codex-preserved\n",
                "truncated": false,
                "sourceBytes": 16,
            }),
        ];
        enforce_transport_encoded_budget("cloud-dev-1", &mut logs, SAFE_TRANSPORT_ENCODED_BYTES);
        let encoded =
            estimated_runtime_rpc_encoded_bytes(&build_response_payload("cloud-dev-1", &logs));
        assert!(
            encoded <= SAFE_TRANSPORT_ENCODED_BYTES,
            "encoded size {encoded} exceeded safe limit {SAFE_TRANSPORT_ENCODED_BYTES}"
        );
        assert_eq!(logs[0]["truncated"], json!(true));
        assert_eq!(logs[1]["content"], json!("codex-preserved\n"));
    }
}

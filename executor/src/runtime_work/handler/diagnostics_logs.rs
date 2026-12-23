// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use regex::Regex;
use serde_json::{json, Value};
use wegent_runtime_logging::{read_file_tail, read_recent_executor_log_tail};

use super::*;

const DEFAULT_TAIL_MAX_BYTES: usize = 512 * 1024;
const MIN_TAIL_MAX_BYTES: usize = 4 * 1024;
const MAX_TAIL_MAX_BYTES: usize = 1024 * 1024;
const MAX_CHILD_LOG_BYTES: usize = 256 * 1024;
const ALLOWLISTED_CHILD_LOGS: [&str; 2] = ["space-mcp.log", "wework-browser-mcp.log"];

struct RedactionPatterns {
    authorization: Regex,
    bearer: Regex,
    quoted_credential_pair: Regex,
    cookie_header: Regex,
    credential_pair: Regex,
    url_userinfo: Regex,
    query_secret: Regex,
    jwt: Regex,
    prefixed_key: Regex,
    sensitive_header: Regex,
    email: Regex,
    unix_home: Regex,
    windows_home: Regex,
}

fn redaction_patterns() -> &'static RedactionPatterns {
    static PATTERNS: OnceLock<RedactionPatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| RedactionPatterns {
        authorization: Regex::new(
            r#"(?i)\b(authorization["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:basic|bearer)\s+[A-Za-z0-9._~+/-]+=*|\[REDACTED\]|[^\r\n]+)"#,
        )
        .expect("authorization regex"),
        bearer: Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]+").expect("bearer regex"),
        quoted_credential_pair: Regex::new(
            r#"(?i)((?:\\?["'])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret|token|set-cookie|cookie)(?:\\?["'])?\s*[:=]\s*)(?:\\"(?:\\\\.|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')"#,
        )
        .expect("quoted_credential_pair regex"),
        cookie_header: Regex::new(r"(?i)\b((?:set-)?cookie\s*:\s*)[^\r\n]+")
            .expect("cookie_header regex"),
        credential_pair: Regex::new(
            r#"(?i)(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret|token|cookie)["']?\s*[:=]\s*)[^\s,"'&;}\r\n]+"#,
        )
        .expect("credential_pair regex"),
        url_userinfo: Regex::new(r#"(?i)(https?://[^\s/:@"<>]+:)[^\s/?#"<>]+@"#)
            .expect("url_userinfo regex"),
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
            r#"(?i)\b((?:x-acs-dingtalk-access-token|x-api-key|x-auth-token)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,"';}\r\n]+)"#,
        )
        .expect("sensitive_header regex"),
        email: Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
            .expect("email regex"),
        unix_home: Regex::new(r#"/(?:Users|home)/[^/\s"']+"#).expect("unix_home regex"),
        windows_home: Regex::new(r#"(?i)[A-Z]:\\Users\\[^\\\s"']+"#).expect("windows_home regex"),
    })
}

pub(crate) fn redact_diagnostic_text(content: &str) -> String {
    let patterns = redaction_patterns();
    let value = patterns
        .authorization
        .replace_all(content, "${1}[REDACTED]");
    let value = patterns
        .sensitive_header
        .replace_all(&value, "${1}[REDACTED]");
    let value = patterns.bearer.replace_all(&value, "${1}[REDACTED]");
    let value = patterns
        .quoted_credential_pair
        .replace_all(&value, "${1}\"[REDACTED]\"");
    let value = patterns.cookie_header.replace_all(&value, "${1}[REDACTED]");
    let value = patterns
        .credential_pair
        .replace_all(&value, "${1}[REDACTED]");
    let value = patterns.url_userinfo.replace_all(&value, "${1}[REDACTED]@");
    let value = patterns.query_secret.replace_all(&value, "${1}[REDACTED]");
    let value = patterns.jwt.replace_all(&value, "[REDACTED_JWT]");
    let value = patterns.prefixed_key.replace_all(&value, "[REDACTED_KEY]");
    let value = patterns.email.replace_all(&value, "[REDACTED_EMAIL]");
    let value = patterns.unix_home.replace_all(&value, "~");
    let value = patterns.windows_home.replace_all(&value, "~");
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

fn collect_diagnostics_logs(
    executor_home: &Path,
    configured_log_dir: Option<&Path>,
    max_bytes: usize,
) -> Vec<Value> {
    let mut logs = Vec::new();
    let mut remaining_total = (max_bytes.saturating_mul(2)).min(1_536 * 1024);
    if let Some(tail) = read_recent_executor_log_tail(max_bytes.min(remaining_total)) {
        let cap = max_bytes.min(remaining_total);
        let (redacted, post_truncated) =
            bound_redacted_tail(redact_diagnostic_text(&tail.content), cap);
        remaining_total = remaining_total.saturating_sub(redacted.len());
        logs.push(json!({
            "name": "executor.log",
            "content": redacted,
            "truncated": tail.truncated || post_truncated,
            "sourceBytes": tail.source_bytes,
        }));
    }

    let child_cap = (max_bytes / 2).min(MAX_CHILD_LOG_BYTES);
    let logs_dir = resolve_executor_logs_dir(executor_home, configured_log_dir);
    for file_name in ALLOWLISTED_CHILD_LOGS {
        if remaining_total == 0 {
            break;
        }
        let candidate = logs_dir.join(file_name);
        let cap = child_cap.min(remaining_total);
        if let Ok(Some(tail)) = read_file_tail(&candidate, cap) {
            if !tail.content.is_empty() || tail.truncated {
                let (redacted, post_truncated) =
                    bound_redacted_tail(redact_diagnostic_text(&tail.content), cap);
                remaining_total = remaining_total.saturating_sub(redacted.len());
                logs.push(json!({
                    "name": file_name,
                    "content": redacted,
                    "truncated": tail.truncated || post_truncated,
                    "sourceBytes": tail.source_bytes,
                }));
            }
        }
    }

    let child_subdirs: [(&str, PathBuf); 2] = [
        (
            "subprocesses/codex",
            executor_home.join("codex").join("log"),
        ),
        (
            "subprocesses/claude",
            executor_home.join("claude").join("logs"),
        ),
    ];
    for (prefix, dir) in child_subdirs {
        if remaining_total == 0 {
            break;
        }
        collect_recent_dir_logs(&dir, prefix, child_cap, 2, &mut remaining_total, &mut logs);
    }

    logs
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
        if !name.ends_with(".log") {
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
        let max_bytes = requested.clamp(MIN_TAIL_MAX_BYTES, MAX_TAIL_MAX_BYTES);
        let executor_home = crate::config::paths::executor_home();
        let configured_log_dir = std::env::var("WEGENT_EXECUTOR_LOG_DIR")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let device_id = self.device_id.clone();
        let logs = tokio::task::spawn_blocking(move || {
            collect_diagnostics_logs(&executor_home, configured_log_dir.as_deref(), max_bytes)
        })
        .await
        .map_err(|error| AppIpcError::new("diagnostics_failed", error.to_string()))?;

        Ok(json!({
            "deviceId": device_id,
            "executorVersion": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "logs": logs,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_jwt_emails_query_secrets_and_home_paths() {
        let raw = concat!(
            "Authorization: Bearer secret-bearer-123\n",
            "x-acs-dingtalk-access-token: dt-token-999\n",
            "token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456\n",
            "key=sk-1234567890abcdefghij\n",
            "https://user:pass@example.com/path?code=secretcode&foo=bar\n",
            "https://alice:first@second@internal/path\n",
            "https://o'brien:pa'ss@internal/path\n",
            "https://alice:a'b@c@internal/path\n",
            "error=\"token=\\\"escaped secret value\\\"\"\n",
            "error=\"{\\\"token\\\":\\\"escaped json secret\\\"}\"\n",
            "contact alice.smith@example.com at /home/alice/project and /Users/bob/work\n",
            "win C:\\Users\\carol\\repo\n",
        );
        let redacted = redact_diagnostic_text(raw);
        assert!(!redacted.contains("secret-bearer-123"));
        assert!(!redacted.contains("dt-token-999"));
        assert!(!redacted.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!redacted.contains("sk-1234567890abcdefghij"));
        assert!(!redacted.contains("user:pass@"));
        assert!(!redacted.contains("first@second"));
        assert!(!redacted.contains("pa'ss"));
        assert!(!redacted.contains("a'b@c"));
        assert!(!redacted.contains("escaped secret value"));
        assert!(!redacted.contains("escaped json secret"));
        assert!(redacted.contains("https://alice:[REDACTED]@internal/path"));
        assert!(redacted.contains("https://o'brien:[REDACTED]@internal/path"));
        assert!(!redacted.contains("secretcode"));
        assert!(!redacted.contains("alice.smith@example.com"));
        assert!(!redacted.contains("/home/alice"));
        assert!(!redacted.contains("/Users/bob"));
        assert!(!redacted.contains("C:\\Users\\carol"));
        assert!(redacted.contains("[REDACTED]"));
        assert!(redacted.contains("[REDACTED_EMAIL]"));
        assert!(redacted.contains("~/project"));
        assert!(redacted.contains("~/work"));
    }

    #[test]
    fn collects_child_logs_with_tail_bounds_and_redaction() {
        let root = tempfile::tempdir().unwrap();
        let logs_dir = root.path().join("logs");
        let codex_logs = root.path().join("codex/log");
        fs::create_dir_all(&logs_dir).unwrap();
        fs::create_dir_all(&codex_logs).unwrap();
        fs::write(
            logs_dir.join("space-mcp.log"),
            "hello Bearer topsecret-xyz alice@example.com\n",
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

        let logs = collect_diagnostics_logs(root.path(), None, 4096);
        let space = logs
            .iter()
            .find(|item| item["name"] == "space-mcp.log")
            .expect("space-mcp.log");
        assert!(!space["content"].as_str().unwrap().contains("topsecret-xyz"));
        assert!(!space["content"]
            .as_str()
            .unwrap()
            .contains("alice@example.com"));

        let codex = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/codex/codex.log")
            .expect("codex.log");
        assert_eq!(codex["truncated"], json!(true));
        assert!(codex["content"].as_str().unwrap().contains("tail-marker"));

        let oversized_sub = logs
            .iter()
            .find(|item| item["name"] == "subprocesses/codex/oversized-single.log")
            .expect("oversized subprocess log should retain truncation metadata");
        assert_eq!(oversized_sub["truncated"], json!(true));
        assert_eq!(oversized_sub["content"], json!(""));

        let custom_logs = tempfile::tempdir().unwrap();
        fs::write(
            custom_logs.path().join("wework-browser-mcp.log"),
            format!("token={}secret-tail\n", "x".repeat(4096)),
        )
        .unwrap();
        let custom_collected =
            collect_diagnostics_logs(root.path(), Some(custom_logs.path()), 4096);
        let browser = custom_collected
            .iter()
            .find(|item| item["name"] == "wework-browser-mcp.log")
            .expect("configured log dir should be honored");
        assert_eq!(browser["truncated"], json!(true));
        assert!(!browser["content"].as_str().unwrap().contains("secret-tail"));
    }
}

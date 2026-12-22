// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::VecDeque,
    env, fs,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
};

use chrono::Local;

use wegent_runtime_config::device::DeviceConfig;

pub mod project_index_diagnostics;

const DEFAULT_LOG_FILE_NAME: &str = "executor.log";
const BYTES_PER_MIB: u64 = 1024 * 1024;
const RING_BUFFER_MAX_BYTES: usize = 512 * 1024;

static ROLLING_LOGGER: OnceLock<Mutex<Option<RollingLogFile>>> = OnceLock::new();
static RECENT_LOG_BUFFER: OnceLock<Mutex<RecentLogRingBuffer>> = OnceLock::new();
static HAS_FALLBACK_ENTRIES: AtomicBool = AtomicBool::new(false);
static STDOUT_RESERVED_FOR_PROTOCOL: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
struct RecentLogRingBuffer {
    bytes: VecDeque<u8>,
    ever_dropped: bool,
    dropped_bytes: u64,
}

impl Default for RecentLogRingBuffer {
    fn default() -> Self {
        Self {
            bytes: VecDeque::with_capacity(RING_BUFFER_MAX_BYTES),
            ever_dropped: false,
            dropped_bytes: 0,
        }
    }
}

impl RecentLogRingBuffer {
    fn push(&mut self, line: &str) {
        let raw = line.as_bytes();
        if raw.len() + 1 > RING_BUFFER_MAX_BYTES {
            // Never slice off the start of an oversized line before redaction:
            // removing a leading prefix like `token=` would hide a secret label.
            self.ever_dropped = true;
            self.dropped_bytes = self.dropped_bytes.saturating_add((raw.len() + 1) as u64);
            return;
        }
        let slice = raw;
        let needed = slice.len() + 1;
        while self.bytes.len().saturating_add(needed) > RING_BUFFER_MAX_BYTES {
            self.ever_dropped = true;
            // Evict one full line at a time so the head stays line-aligned.
            let mut dropped_newline = false;
            while let Some(byte) = self.bytes.pop_front() {
                self.dropped_bytes = self.dropped_bytes.saturating_add(1);
                if byte == b'\n' {
                    dropped_newline = true;
                    break;
                }
            }
            if !dropped_newline {
                break;
            }
        }
        self.bytes.extend(slice.iter().copied());
        self.bytes.push_back(b'\n');
    }

    fn snapshot_lines(&self) -> Vec<String> {
        if self.bytes.is_empty() {
            return Vec::new();
        }
        let (first, second) = self.bytes.as_slices();
        let mut raw = Vec::with_capacity(self.bytes.len());
        raw.extend_from_slice(first);
        raw.extend_from_slice(second);
        let text = match String::from_utf8(raw) {
            Ok(valid) => valid,
            Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
        };
        text.lines().map(ToOwned::to_owned).collect()
    }

    fn clear(&mut self) {
        self.bytes.clear();
        self.ever_dropped = false;
        self.dropped_bytes = 0;
    }

    fn tail(&self, max_bytes: usize) -> Option<ExecutorLogTail> {
        if max_bytes == 0 {
            return None;
        }
        if self.bytes.is_empty() {
            return self.ever_dropped.then_some(ExecutorLogTail {
                content: String::new(),
                truncated: true,
                source_bytes: self.dropped_bytes,
            });
        }
        let total = self.bytes.len();
        let take = total.min(max_bytes);
        let skip = total - take;
        let mut raw = Vec::with_capacity(take);
        let (first, second) = self.bytes.as_slices();
        if skip < first.len() {
            raw.extend_from_slice(&first[skip..]);
            raw.extend_from_slice(second);
        } else {
            raw.extend_from_slice(&second[skip - first.len()..]);
        }
        let mut start = 0usize;
        if skip > 0 {
            while start < raw.len() && (raw[start] & 0xc0) == 0x80 {
                start += 1;
            }
        }
        let mut text = match String::from_utf8(if start > 0 {
            raw[start..].to_vec()
        } else {
            raw
        }) {
            Ok(valid) => valid,
            Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
        };
        let truncated = self.ever_dropped || skip > 0;
        if skip > 0 {
            if let Some(newline) = text.find('\n') {
                text.drain(..=newline);
            } else {
                text.clear();
            }
        }
        Some(ExecutorLogTail {
            content: text,
            truncated,
            source_bytes: total as u64,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutorLogTail {
    pub content: String,
    pub truncated: bool,
    pub source_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RollingLogConfig {
    path: PathBuf,
    max_size_bytes: u64,
    backup_count: u32,
}

#[derive(Debug)]
struct RollingLogFile {
    config: RollingLogConfig,
    file: fs::File,
    current_size: u64,
}

impl RollingLogFile {
    fn new(config: RollingLogConfig) -> io::Result<Self> {
        if let Some(parent) = config.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = open_log_file(&config.path)?;
        let current_size = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
        Ok(Self {
            config,
            file,
            current_size,
        })
    }

    fn write_line(&mut self, line: &str) -> io::Result<()> {
        let bytes_len = line.len() as u64 + 1;
        if self.should_rotate(bytes_len) {
            self.rotate()?;
        }
        self.file.write_all(line.as_bytes())?;
        self.file.write_all(b"\n")?;
        self.file.flush()?;
        self.current_size += bytes_len;
        Ok(())
    }

    fn should_rotate(&self, next_bytes: u64) -> bool {
        self.config.max_size_bytes > 0
            && self.current_size > 0
            && self.current_size.saturating_add(next_bytes) > self.config.max_size_bytes
    }

    fn rotate(&mut self) -> io::Result<()> {
        self.file.flush()?;
        if self.config.backup_count == 0 {
            let _ = fs::remove_file(&self.config.path);
        } else {
            let oldest = backup_path(&self.config.path, self.config.backup_count);
            let _ = fs::remove_file(oldest);
            for index in (1..self.config.backup_count).rev() {
                let from = backup_path(&self.config.path, index);
                if from.exists() {
                    let to = backup_path(&self.config.path, index + 1);
                    let _ = fs::rename(from, to);
                }
            }
            if self.config.path.exists() {
                let _ = fs::rename(&self.config.path, backup_path(&self.config.path, 1));
            }
        }
        self.file = open_log_file(&self.config.path)?;
        self.current_size = 0;
        Ok(())
    }
}

pub fn log_executor_event(event: &str, fields: &[(&str, String)]) {
    write_executor_log_line(&format_executor_log(event, fields));
}

pub fn write_executor_log_line(line: &str) {
    if STDOUT_RESERVED_FOR_PROTOCOL.load(Ordering::Relaxed) {
        eprintln!("{line}");
    } else {
        println!("{line}");
        if env_flag("WEGENT_EXECUTOR_DISABLE_FILE_LOG") {
            let _ = std::io::stdout().flush();
        }
    }
    write_rolling_log_line(line);
}

pub fn reserve_executor_stdout_for_protocol() {
    STDOUT_RESERVED_FOR_PROTOCOL.store(true, Ordering::Relaxed);
}

pub fn write_executor_error_line(line: &str) {
    eprintln!("{line}");
    let _ = std::io::stderr().flush();
    write_rolling_log_line(line);
}

pub fn init_executor_logging(config: &DeviceConfig) {
    if env_flag("WEGENT_EXECUTOR_DISABLE_FILE_LOG") {
        let mut logger = rolling_logger().lock().expect("rolling logger lock");
        *logger = None;
        return;
    }
    let log_config = rolling_log_config_from_device(config);
    match create_rolling_log_file(log_config, &config.executor_home) {
        Ok(file) => {
            let mut logger = rolling_logger().lock().expect("rolling logger lock");
            *logger = Some(file);
        }
        Err(error) => {
            eprintln!("failed to initialize executor rolling log: {error}");
        }
    }
}

fn create_rolling_log_file(
    log_config: RollingLogConfig,
    executor_home: &Path,
) -> io::Result<RollingLogFile> {
    match RollingLogFile::new(log_config.clone()) {
        Ok(file) => Ok(file),
        Err(_initial_error) if can_recover_executor_home_file(&log_config.path, executor_home) => {
            fs::remove_file(executor_home)?;
            RollingLogFile::new(log_config)
        }
        Err(error) => Err(error),
    }
}

fn can_recover_executor_home_file(log_path: &Path, executor_home: &Path) -> bool {
    log_path.starts_with(executor_home.join("logs"))
        && fs::metadata(executor_home)
            .map(|metadata| metadata.is_file())
            .unwrap_or(false)
}

pub fn task_fields(task_id: &str, subtask_id: &str) -> Vec<(&'static str, String)> {
    vec![
        ("task_id", task_id.to_owned()),
        ("subtask_id", subtask_id.to_owned()),
    ]
}

pub fn push_error_fields(fields: &mut Vec<(&'static str, String)>, error: impl ToString) {
    let error = error.to_string();
    fields.push(("error_len", error.len().to_string()));
    fields.push(("error", error));
}

pub fn format_executor_log(event: &str, fields: &[(&str, String)]) -> String {
    let mut line = format!("{} {event}", executor_log_timestamp());
    for (key, value) in fields {
        line.push(' ');
        line.push_str(key);
        line.push('=');
        line.push_str(&format_field_value(value));
    }
    line
}

pub fn executor_log_timestamp() -> String {
    Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

fn format_field_value(value: &str) -> String {
    if value
        .chars()
        .all(|character| !character.is_whitespace() && character != '"')
    {
        return value.to_owned();
    }

    format!("\"{}\"", value.replace('"', "\\\""))
}

fn write_rolling_log_line(line: &str) {
    let mut logger = rolling_logger().lock().expect("rolling logger lock");
    if let Some(file) = logger.as_mut() {
        if HAS_FALLBACK_ENTRIES.load(Ordering::Acquire) {
            let mut ring = recent_log_buffer().lock().expect("recent log buffer lock");
            let pending = ring.snapshot_lines();
            let mut flushed = true;
            for buffered in &pending {
                if file.write_line(buffered).is_err() {
                    flushed = false;
                    break;
                }
            }
            if !flushed {
                ring.push(line);
                return;
            }
            ring.clear();
            HAS_FALLBACK_ENTRIES.store(false, Ordering::Release);
        }
        if file.write_line(line).is_ok() {
            return;
        }
    }
    drop(logger);
    // Keep a bounded in-memory tail only when file logging is disabled or unavailable.
    let mut ring = recent_log_buffer().lock().expect("recent log buffer lock");
    ring.push(line);
    HAS_FALLBACK_ENTRIES.store(true, Ordering::Release);
}

fn rolling_logger() -> &'static Mutex<Option<RollingLogFile>> {
    ROLLING_LOGGER.get_or_init(|| Mutex::new(None))
}

fn recent_log_buffer() -> &'static Mutex<RecentLogRingBuffer> {
    RECENT_LOG_BUFFER.get_or_init(|| Mutex::new(RecentLogRingBuffer::default()))
}

pub fn read_recent_executor_log_tail(max_bytes: usize) -> Option<ExecutorLogTail> {
    if max_bytes == 0 {
        return None;
    }
    let configured_path = {
        let logger = rolling_logger().lock().expect("rolling logger lock");
        logger.as_ref().map(|file| file.config.path.clone())
    };
    let ring_tail = {
        let ring = recent_log_buffer().lock().expect("recent log buffer lock");
        ring.tail(max_bytes)
    };
    if let Some(path) = configured_path {
        if let Some(file_tail) = read_rolling_family_tail(&path, max_bytes) {
            let Some(fallback) = ring_tail else {
                return Some(file_tail);
            };
            // Append any failure-period fallback entries retained after file-write errors.
            if fallback.content.len() >= max_bytes {
                return Some(fallback);
            }
            let remaining = max_bytes.saturating_sub(fallback.content.len());
            let mut prefix = file_tail.content;
            let mut truncated = file_tail.truncated || fallback.truncated;
            if prefix.len() > remaining {
                let mut start = prefix.len() - remaining;
                while start < prefix.len() && !prefix.is_char_boundary(start) {
                    start += 1;
                }
                if let Some(newline) = prefix[start..].find('\n') {
                    prefix.drain(..start + newline + 1);
                } else {
                    prefix.clear();
                }
                truncated = true;
            }
            if !prefix.is_empty() && !prefix.ends_with('\n') {
                prefix.push('\n');
            }
            prefix.push_str(&fallback.content);
            return Some(ExecutorLogTail {
                content: prefix,
                truncated,
                source_bytes: file_tail.source_bytes.saturating_add(fallback.source_bytes),
            });
        }
    }
    ring_tail
}

pub fn read_file_tail(path: &Path, max_bytes: usize) -> io::Result<Option<ExecutorLogTail>> {
    if max_bytes == 0 {
        return Ok(None);
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !metadata.is_file() {
        return Ok(None);
    }
    let source_bytes = metadata.len();
    if source_bytes == 0 {
        return Ok(Some(ExecutorLogTail {
            content: String::new(),
            truncated: false,
            source_bytes: 0,
        }));
    }
    let mut file = fs::File::open(path)?;
    let opened_meta = file.metadata()?;
    if !opened_meta.is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_meta.dev() != metadata.dev() || opened_meta.ino() != metadata.ino() {
            return Ok(None);
        }
    }
    let source_bytes = opened_meta.len();
    if source_bytes == 0 {
        return Ok(Some(ExecutorLogTail {
            content: String::new(),
            truncated: false,
            source_bytes: 0,
        }));
    }
    let read_len = (source_bytes.min(max_bytes as u64)) as usize;
    let truncated = source_bytes > max_bytes as u64;
    if truncated {
        file.seek(SeekFrom::End(-(read_len as i64)))?;
    }
    let mut bytes = vec![0u8; read_len];
    let mut total_read = 0usize;
    while total_read < read_len {
        let n = file.read(&mut bytes[total_read..])?;
        if n == 0 {
            break;
        }
        total_read += n;
    }
    bytes.truncate(total_read);
    let mut start = 0usize;
    if truncated {
        while start < bytes.len() && (bytes[start] & 0xc0) == 0x80 {
            start += 1;
        }
    }
    if start > 0 {
        bytes.drain(..start);
    }
    let mut text = match String::from_utf8(bytes) {
        Ok(valid) => valid,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    };
    if truncated {
        if let Some(newline) = text.find('\n') {
            text.drain(..=newline);
        } else {
            text.clear();
        }
    }
    Ok(Some(ExecutorLogTail {
        content: text,
        truncated,
        source_bytes,
    }))
}

fn read_rolling_family_tail(primary: &Path, max_bytes: usize) -> Option<ExecutorLogTail> {
    let current = read_file_tail(primary, max_bytes).ok().flatten()?;
    if current.truncated || current.content.len() >= max_bytes {
        return Some(current);
    }
    let remaining = max_bytes.saturating_sub(current.content.len());
    let backup = backup_path(primary, 1);
    if remaining > 0 {
        if let Ok(Some(previous)) = read_file_tail(&backup, remaining) {
            if !previous.content.is_empty() {
                let mut combined = previous.content;
                if !combined.ends_with('\n') && !current.content.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&current.content);
                return Some(ExecutorLogTail {
                    content: combined,
                    truncated: previous.truncated,
                    source_bytes: current.source_bytes.saturating_add(previous.source_bytes),
                });
            }
        }
    }
    Some(current)
}

fn rolling_log_config_from_device(config: &DeviceConfig) -> RollingLogConfig {
    let log_dir = env::var("WEGENT_EXECUTOR_LOG_DIR")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| config.executor_home.join("logs"));
    let log_file = env::var("WEGENT_EXECUTOR_LOG_FILE")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_LOG_FILE_NAME.to_owned());
    let path = log_path(log_dir, log_file);
    let max_size_mb = env_u32("WEGENT_EXECUTOR_LOG_MAX_SIZE").unwrap_or(config.logging.max_size_mb);
    let backup_count =
        env_u32("WEGENT_EXECUTOR_LOG_BACKUP_COUNT").unwrap_or(config.logging.backup_count);

    RollingLogConfig {
        path,
        max_size_bytes: u64::from(max_size_mb).saturating_mul(BYTES_PER_MIB),
        backup_count,
    }
}

fn log_path(log_dir: PathBuf, log_file: String) -> PathBuf {
    let file_path = PathBuf::from(log_file);
    if file_path.is_absolute() {
        file_path
    } else {
        log_dir.join(file_path)
    }
}

fn env_u32(name: &str) -> Option<u32> {
    env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u32>().ok())
}

fn env_flag(name: &str) -> bool {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
}

fn open_log_file(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new().create(true).append(true).open(path)
}

fn backup_path(path: &Path, index: u32) -> PathBuf {
    PathBuf::from(format!("{}.{}", path.display(), index))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn recreates_executor_home_when_a_file_blocks_log_directory_creation() {
        let executor_home = temp_executor_home_path("recover-file");
        fs::write(&executor_home, "stale executor home").unwrap();
        let log_path = executor_home.join("logs/executor.log");

        let file = create_rolling_log_file(
            RollingLogConfig {
                path: log_path.clone(),
                max_size_bytes: 0,
                backup_count: 0,
            },
            &executor_home,
        )
        .unwrap();

        assert!(executor_home.is_dir());
        assert!(log_path.exists());
        drop(file);
        fs::remove_dir_all(executor_home).unwrap();
    }

    #[test]
    fn reads_bounded_tail_across_active_and_rotated_log_files() {
        let dir = temp_executor_home_path("tail-family");
        fs::create_dir_all(&dir).unwrap();
        let primary = dir.join("executor.log");
        let rotated = backup_path(&primary, 1);
        fs::write(&rotated, "old-1\nold-2\nold-3\n").unwrap();
        fs::write(&primary, "new-1\nnew-2\n").unwrap();

        let combined = read_rolling_family_tail(&primary, 24).unwrap();
        assert!(combined.content.ends_with("new-1\nnew-2\n"));
        assert!(combined.content.contains("old-3"));
        assert!(combined.truncated);

        let tight = read_file_tail(&rotated, 10).unwrap().unwrap();
        assert_eq!(tight.content, "old-3\n");
        assert!(tight.truncated);

        // An oversized single line without an earlier newline must be dropped on
        // truncation so a leading credential label cannot be stripped before redaction.
        let single_secret = dir.join("single-secret.log");
        fs::write(&single_secret, "token=super-secret-value-1234567890\n").unwrap();
        let truncated_secret = read_file_tail(&single_secret, 16).unwrap().unwrap();
        assert_eq!(truncated_secret.content, "");
        assert!(truncated_secret.truncated);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recent_log_ring_buffer_keeps_newest_lines_within_budget() {
        let mut ring = RecentLogRingBuffer::default();
        for index in 0..50 {
            ring.push(&format!("line-{index:02}"));
        }
        let tail = ring.tail(20).unwrap();
        assert!(tail.truncated);
        assert!(tail.content.contains("line-49"));
        assert!(!tail.content.contains("line-00"));

        let mut oversized_only = RecentLogRingBuffer::default();
        assert!(oversized_only.tail(64).is_none());
        oversized_only.push(&"x".repeat(RING_BUFFER_MAX_BYTES + 16));
        let empty_truncated = oversized_only.tail(64).unwrap();
        assert!(empty_truncated.truncated);
        assert_eq!(empty_truncated.content, "");
        assert!(empty_truncated.source_bytes >= (RING_BUFFER_MAX_BYTES + 16) as u64);
    }

    fn temp_executor_home_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("wegent-executor-rolling-{label}-{nanos}"))
    }
}

/// Limit a diagnostic by Unicode characters using the existing ellipsis contract.
pub fn truncate_log_value(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_owned();
    }
    let truncated = value.chars().take(max_chars).collect::<String>();
    format!("{truncated}...")
}

pub mod native_stdout;

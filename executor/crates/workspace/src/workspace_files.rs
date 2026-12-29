// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Instant, SystemTime},
};

use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use wegent_execution_contracts::command::CommandResult;
use wegent_filesystem::atomic_file::{write_atomic_file, WriteStage};

use crate::text_encoding::decode_text;

const MAX_TEXT_FILE_BYTES: usize = 256 * 1024;
const MAX_BINARY_CHUNK_BYTES: usize = 512 * 1024;
#[cfg(test)]
const SOCKET_IO_MAX_PAYLOAD_BYTES: usize = 1_000_000;

pub fn is_workspace_file_command(command_key: &str) -> bool {
    matches!(
        command_key,
        "workspace_tree"
            | "workspace_read_text_file"
            | "workspace_read_file_chunk"
            | "workspace_write_text_file"
    )
}

pub async fn execute_workspace_file_command(
    command_key: &str,
    path: Option<String>,
    args: Vec<String>,
) -> CommandResult {
    execute_workspace_file_command_with_input(command_key, path, args, None).await
}

pub async fn execute_workspace_file_command_with_input(
    command_key: &str,
    path: Option<String>,
    args: Vec<String>,
    stdin: Option<String>,
) -> CommandResult {
    let started_at = Instant::now();
    let command_key = command_key.to_owned();
    match tokio::task::spawn_blocking(move || {
        execute_blocking(&command_key, path.as_deref(), &args, stdin.as_deref())
    })
    .await
    {
        Ok(Ok(stdout)) => CommandResult::ok(stdout),
        Ok(Err(error)) => error_result(error, started_at),
        Err(error) => error_result(
            format!("Workspace file operation failed: {error}"),
            started_at,
        ),
    }
}

fn execute_blocking(
    command_key: &str,
    path: Option<&str>,
    args: &[String],
    stdin: Option<&str>,
) -> Result<Value, String> {
    let root = resolve_workspace_directory(path)?;

    match command_key {
        "workspace_tree" => list_entries(&root),
        "workspace_read_text_file" => read_text_file(&root, args),
        "workspace_read_file_chunk" => read_file_chunk(&root, args),
        "workspace_write_text_file" => write_text_file(&root, args, stdin),
        _ => Err(format!("Unsupported workspace file command: {command_key}")),
    }
}

pub(crate) fn resolve_workspace_directory(path: Option<&str>) -> Result<PathBuf, String> {
    let path = path.ok_or_else(|| "Workspace path is required".to_owned())?;
    let root =
        fs::canonicalize(path).map_err(|error| format!("Invalid workspace path: {error}"))?;
    if !root.is_dir() {
        return Err("Workspace path is not a directory".to_owned());
    }
    Ok(root)
}

fn list_entries(root: &Path) -> Result<Value, String> {
    let mut entries = Vec::new();
    for child in fs::read_dir(root).map_err(|error| format!("Failed to list workspace: {error}"))? {
        let child = match child {
            Ok(child) => child,
            Err(_) => continue,
        };
        let metadata = match fs::symlink_metadata(child.path()) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        let is_directory = metadata.file_type().is_dir();
        entries.push(json!({
            "name": child.file_name().to_string_lossy(),
            "path": child.path().to_string_lossy(),
            "is_directory": is_directory,
            "size": if is_directory { 0 } else { metadata.len() },
            "modified_at": modified_at(metadata.modified().ok()),
        }));
    }
    entries.sort_by(|left, right| {
        let left_directory = left["is_directory"].as_bool().unwrap_or(false);
        let right_directory = right["is_directory"].as_bool().unwrap_or(false);
        right_directory.cmp(&left_directory).then_with(|| {
            left["name"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase()
                .cmp(&right["name"].as_str().unwrap_or_default().to_lowercase())
        })
    });
    Ok(json!({ "path": root.to_string_lossy(), "entries": entries }))
}

fn read_text_file(root: &Path, args: &[String]) -> Result<Value, String> {
    if args.len() != 1 || args[0].trim().is_empty() {
        return Err("File name is required".to_owned());
    }
    let target = resolve_workspace_file(root, &args[0])?;
    let metadata =
        fs::metadata(&target).map_err(|error| format!("Failed to read file metadata: {error}"))?;
    let file = fs::File::open(&target).map_err(|error| format!("Failed to open file: {error}"))?;
    let mut bytes = Vec::with_capacity(MAX_TEXT_FILE_BYTES + 1);
    use std::io::Read;
    file.take((MAX_TEXT_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to read file: {error}"))?;
    let truncated = bytes.len() > MAX_TEXT_FILE_BYTES;
    bytes.truncate(MAX_TEXT_FILE_BYTES);
    let decoded = decode_text(&bytes, truncated);
    Ok(json!({
        "success": true,
        "path": target.to_string_lossy(),
        "name": target.file_name().and_then(|name| name.to_str()).unwrap_or_default(),
        "content": decoded.content,
        "editable": !truncated && decoded.is_utf8,
        "revision": sha256_revision(&bytes),
        "truncated": truncated,
        "size": metadata.len(),
        "modified_at": modified_at(metadata.modified().ok()),
    }))
}

fn write_text_file(root: &Path, args: &[String], stdin: Option<&str>) -> Result<Value, String> {
    if args.len() != 2 || args[0].trim().is_empty() || args[1].trim().is_empty() {
        return Err("File name and expected revision are required".to_owned());
    }
    let content = stdin.ok_or_else(|| "File content is required".to_owned())?;
    if content.len() > MAX_TEXT_FILE_BYTES {
        return Err("File content exceeds 256 KiB".to_owned());
    }
    let target = resolve_workspace_file(root, &args[0])?;
    let current = fs::read(&target).map_err(|error| format!("Failed to read file: {error}"))?;
    std::str::from_utf8(&current).map_err(|_| "File is not valid UTF-8".to_owned())?;
    if sha256_revision(&current) != args[1] {
        return Err("Workspace file has changed on disk".to_owned());
    }
    write_atomic_file(&target, content.as_bytes()).map_err(|error| {
        let operation = match error.stage {
            WriteStage::CreateTemporary => "create temporary file",
            WriteStage::Write => "write file",
            WriteStage::Sync => "flush file",
            WriteStage::PreservePermissions => "preserve file permissions",
            WriteStage::Publish => "replace file",
        };
        format!("Failed to {operation}: {}", error.source)
    })?;
    let saved_metadata = fs::metadata(&target)
        .map_err(|error| format!("Failed to read saved file metadata: {error}"))?;
    Ok(json!({
        "success": true,
        "path": target.to_string_lossy(),
        "name": target.file_name().and_then(|name| name.to_str()).unwrap_or_default(),
        "content": content,
        "editable": true,
        "revision": sha256_revision(content.as_bytes()),
        "truncated": false,
        "size": saved_metadata.len(),
        "modified_at": modified_at(saved_metadata.modified().ok()),
    }))
}

fn sha256_revision(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

pub fn read_file_chunk(root: &Path, args: &[String]) -> Result<Value, String> {
    read_chunk(root, args, None)
}

pub fn read_attachment_chunk(root: &Path, args: &[String], limit: u64) -> Result<Value, String> {
    read_chunk(root, args, Some(limit))
}

fn read_chunk(
    root: &Path,
    args: &[String],
    attachment_limit: Option<u64>,
) -> Result<Value, String> {
    if args.len() != 2 || args[0].trim().is_empty() {
        return Err("File name and offset are required".to_owned());
    }
    let offset = args[1]
        .parse::<u64>()
        .map_err(|_| "File offset must be a non-negative integer".to_owned())?;
    let target = resolve_workspace_file(root, &args[0])?;
    let mut file =
        fs::File::open(&target).map_err(|error| format!("Failed to open file: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Failed to read file metadata: {error}"))?;
    if attachment_limit.is_some_and(|limit| metadata.len() > limit) {
        return Err("Attachment exceeds maximum readable size".into());
    }
    use std::io::{Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("Failed to seek file: {error}"))?;
    let mut bytes = vec![0; MAX_BINARY_CHUNK_BYTES];
    let bytes_read = file
        .read(&mut bytes)
        .map_err(|error| format!("Failed to read file: {error}"))?;
    bytes.truncate(bytes_read);
    let mut chunk = json!({
        "path": target.to_string_lossy(),
        "name": target.file_name().and_then(|name| name.to_str()).unwrap_or_default(),
        "content_base64": base64_encode(&bytes),
        "offset": offset,
        "eof": offset.saturating_add(bytes_read as u64) >= metadata.len(),
        "size": metadata.len(),
        "modified_at": modified_at(metadata.modified().ok()),
    });
    // Pin the bytes of a multi-part attachment once, using the already authorized open file.
    // Later chunks can come from another handle even when size and timestamps are unchanged.
    if attachment_limit.is_some() && offset == 0 && metadata.len() > bytes_read as u64 {
        let mut digest = Sha256::new();
        digest.update(&bytes);
        let remaining = metadata.len() - bytes_read as u64;
        let read = std::io::copy(&mut file.take(remaining + 1), &mut digest)
            .map_err(|error| format!("Failed to read attachment: {error}"))?;
        if read != remaining {
            return Err("Attachment changed during read".into());
        }
        chunk["attachment_sha256"] = json!(format!("{:x}", digest.finalize()));
    }
    Ok(chunk)
}

pub fn resolve_workspace_file(root: &Path, name: &str) -> Result<PathBuf, String> {
    let target = fs::canonicalize(root.join(name))
        .map_err(|error| format!("Failed to resolve workspace file: {error}"))?;
    if !target.starts_with(root) {
        return Err("File path is outside workspace".to_owned());
    }
    if !fs::metadata(&target)
        .map_err(|error| format!("Failed to read file metadata: {error}"))?
        .is_file()
    {
        return Err("File does not exist".to_owned());
    }
    Ok(target)
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = *chunk.get(1).unwrap_or(&0);
        let third = *chunk.get(2).unwrap_or(&0);
        output.push(TABLE[(first >> 2) as usize] as char);
        output.push(TABLE[((first & 0b0000_0011) << 4 | (second >> 4)) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[((second & 0b0000_1111) << 2 | (third >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(third & 0b0011_1111) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn modified_at(time: Option<SystemTime>) -> Option<String> {
    time.map(|time| DateTime::<Utc>::from(time).to_rfc3339())
}

fn error_result(error: String, started_at: Instant) -> CommandResult {
    CommandResult {
        success: false,
        exit_code: Some(1),
        stdout: Value::String(String::new()),
        stderr: String::new(),
        duration: started_at.elapsed().as_secs_f64(),
        timed_out: false,
        stdout_truncated: false,
        stderr_truncated: false,
        error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_file_commands_allow_directories_without_workspace_registration() {
        let directory = tempfile::tempdir().expect("create directory");
        fs::write(directory.path().join("README.md"), "hello").expect("seed file");
        let tree = execute_blocking("workspace_tree", directory.path().to_str(), &[], None)
            .expect("list unregistered directory");
        assert_eq!(tree["entries"][0]["name"], "README.md");
        let text = execute_blocking(
            "workspace_read_text_file",
            directory.path().to_str(),
            &["README.md".to_owned()],
            None,
        )
        .expect("read text in unregistered directory");
        assert_eq!(text["content"], "hello");
    }

    #[test]
    fn workspace_file_commands_report_missing_files() {
        let directory = tempfile::tempdir().expect("create directory");
        for (command_key, args) in [
            ("workspace_read_text_file", vec!["missing.txt".to_owned()]),
            (
                "workspace_read_file_chunk",
                vec!["missing.png".to_owned(), "0".to_owned()],
            ),
        ] {
            let error = execute_blocking(command_key, directory.path().to_str(), &args, None)
                .expect_err("reject missing file");
            assert!(error.starts_with("Failed to resolve workspace file:"));
        }
    }

    #[test]
    fn workspace_file_commands_keep_file_names_within_requested_directory() {
        let directory = tempfile::tempdir().expect("create directory");
        let requested = directory.path().join("test");
        fs::create_dir(&requested).expect("create requested directory");
        fs::write(directory.path().join("README.md"), "hello").expect("seed file");
        for (command_key, args) in [
            ("workspace_read_text_file", vec!["../README.md".to_owned()]),
            (
                "workspace_read_file_chunk",
                vec!["../README.md".to_owned(), "0".to_owned()],
            ),
        ] {
            let error = execute_blocking(command_key, requested.to_str(), &args, None)
                .expect_err("reject file name outside requested directory");
            assert_eq!(error, "File path is outside workspace");
        }
    }

    #[test]
    fn write_text_file_saves_content_and_updates_revision() {
        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("README.md");
        fs::write(&target, "hello").expect("seed file");
        let expected_revision = sha256_revision(b"hello");

        let saved = execute_blocking(
            "workspace_write_text_file",
            directory.path().to_str(),
            &["README.md".to_owned(), expected_revision],
            Some("updated"),
        )
        .expect("save file");

        assert_eq!(
            fs::read_to_string(&target).expect("read saved file"),
            "updated"
        );
        assert_eq!(saved["content"], "updated");
        assert_eq!(saved["editable"], true);
        assert_eq!(saved["revision"], sha256_revision(b"updated"));
    }

    #[test]
    fn write_text_file_preserves_an_open_reader() {
        use std::io::Read;

        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("auth.ts");
        fs::write(&target, "before").expect("seed file");
        let mut reader = fs::File::open(&target).expect("open existing file");

        let saved = execute_blocking(
            "workspace_write_text_file",
            directory.path().to_str(),
            &["auth.ts".to_owned(), sha256_revision(b"before")],
            Some("after"),
        )
        .expect("save while a reader holds the previous file");

        let mut original = String::new();
        reader.read_to_string(&mut original).expect("read old file");
        assert_eq!(original, "before");
        assert_eq!(fs::read_to_string(target).unwrap(), "after");
        assert_eq!(saved["revision"], sha256_revision(b"after"));
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn write_text_file_rejects_stale_revision_without_overwriting() {
        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("README.md");
        fs::write(&target, "changed").expect("seed file");

        let error = execute_blocking(
            "workspace_write_text_file",
            directory.path().to_str(),
            &["README.md".to_owned(), "sha256:stale".to_owned()],
            Some("updated"),
        )
        .expect_err("reject stale revision");

        assert_eq!(error, "Workspace file has changed on disk");
        assert_eq!(
            fs::read_to_string(target).expect("read original file"),
            "changed"
        );
    }

    #[test]
    fn write_text_file_rejects_content_over_limit() {
        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("README.md");
        fs::write(&target, "hello").expect("seed file");
        let content = "x".repeat(MAX_TEXT_FILE_BYTES + 1);

        let error = execute_blocking(
            "workspace_write_text_file",
            directory.path().to_str(),
            &["README.md".to_owned(), sha256_revision(b"hello")],
            Some(&content),
        )
        .expect_err("reject oversized content");

        assert_eq!(error, "File content exceeds 256 KiB");
        assert_eq!(
            fs::read_to_string(target).expect("read original file"),
            "hello"
        );
    }

    #[test]
    fn gbk_text_files_are_readable_but_never_rewritten() {
        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("gbk.csv");
        // "姓名,城市\n张三,北京\n" encoded as GBK.
        let bytes = b"\xd0\xd5\xc3\xfb,\xb3\xc7\xca\xd0\n\xd5\xc5\xc8\xfd,\xb1\xb1\xbe\xa9\n";
        fs::write(&target, bytes).expect("seed GBK file");

        let read = execute_blocking(
            "workspace_read_text_file",
            directory.path().to_str(),
            &["gbk.csv".to_owned()],
            None,
        )
        .expect("read GBK file");
        assert_eq!(read["content"], "姓名,城市\n张三,北京\n");
        assert_eq!(read["editable"], false);
        assert_eq!(read["revision"], sha256_revision(bytes));

        let error = execute_blocking(
            "workspace_write_text_file",
            directory.path().to_str(),
            &["gbk.csv".to_owned(), sha256_revision(bytes)],
            Some("updated"),
        )
        .expect_err("reject saving over a GBK file");
        assert_eq!(error, "File is not valid UTF-8");
        assert_eq!(fs::read(target).expect("read original file"), bytes);
    }

    #[test]
    fn binary_chunks_fit_the_socket_io_payload_limit_after_base64_encoding() {
        let directory = tempfile::tempdir().expect("create workspace");
        let target = directory.path().join("image.png");
        fs::write(&target, vec![0_u8; MAX_BINARY_CHUNK_BYTES + 1]).expect("seed binary file");

        let chunk = execute_blocking(
            "workspace_read_file_chunk",
            directory.path().to_str(),
            &["image.png".to_owned(), "0".to_owned()],
            None,
        )
        .expect("read binary chunk");

        assert_eq!(
            chunk["content_base64"].as_str().unwrap().len(),
            MAX_BINARY_CHUNK_BYTES.div_ceil(3) * 4
        );
        assert_eq!(chunk["eof"], false);
        assert!(chunk.get("attachment_sha256").is_none());
        let args = ["image.png".to_owned(), "0".to_owned()];
        let size = MAX_BINARY_CHUNK_BYTES as u64 + 1;
        let root = directory.path().canonicalize().unwrap();
        let attachment = read_attachment_chunk(&root, &args, size).unwrap();
        assert_eq!(
            attachment["attachment_sha256"],
            format!("{:x}", Sha256::digest(fs::read(&target).unwrap()))
        );
        assert!(read_attachment_chunk(&root, &args, size - 1).is_err());
        assert!(
            serde_json::to_vec(&chunk).unwrap().len() < SOCKET_IO_MAX_PAYLOAD_BYTES,
            "encoded chunk must fit within the backend Socket.IO payload limit"
        );
    }
}

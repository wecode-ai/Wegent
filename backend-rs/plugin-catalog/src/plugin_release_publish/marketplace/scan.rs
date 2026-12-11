//! ZIP security checks shared by official publication paths.

use super::unprocessable;
use crate::http_compat::FastApiError;
use serde_json::{Value, json};
use std::io::Cursor;
use zip::ZipArchive;

/// `MAX_EXPANDED_PACKAGE_SIZE_BYTES`
const MAX_EXPANDED_PACKAGE_SIZE_BYTES: u64 = 200 * 1024 * 1024;
/// `MAX_PACKAGE_ENTRY_COUNT`
const MAX_PACKAGE_ENTRY_COUNT: usize = 10_000;
/// `SENSITIVE_FILENAMES`
const SENSITIVE_FILENAMES: [&str; 8] = [
    ".env",
    ".netrc",
    "credentials",
    "credentials.json",
    "id_dsa",
    "id_ed25519",
    "id_rsa",
    "session.json",
];
/// `SENSITIVE_SUFFIXES`
const SENSITIVE_SUFFIXES: [&str; 4] = [".key", ".p12", ".pfx", ".pem"];

pub(super) fn scan_package(package: &[u8]) -> Result<Value, FastApiError> {
    let mut archive =
        ZipArchive::new(Cursor::new(package)).map_err(|_| unprocessable("Invalid plugin ZIP"))?;
    if archive.len() > MAX_PACKAGE_ENTRY_COUNT {
        return Err(unprocessable("Plugin package contains too many files"));
    }
    let mut executable_paths: Vec<String> = Vec::new();
    let mut expanded_size: u64 = 0;
    let mut normalized_paths: std::collections::BTreeSet<String> =
        std::collections::BTreeSet::new();
    for index in 0..archive.len() {
        let member = archive
            .by_index_raw(index)
            .map_err(|_| unprocessable("Invalid plugin ZIP"))?;
        let filename = member.name().to_owned();
        if filename.starts_with('/') || filename.split('/').any(|part| part == "..") {
            return Err(unprocessable(format!(
                "Unsafe path in plugin ZIP: {filename}"
            )));
        }
        let normalized = filename
            .split('/')
            .filter(|part| !part.is_empty() && *part != ".")
            .collect::<Vec<_>>()
            .join("/");
        if !normalized_paths.insert(normalized) {
            return Err(unprocessable(format!(
                "Duplicate path in plugin ZIP: {filename}"
            )));
        }
        let mode = member.unix_mode().unwrap_or(0);
        if mode & 0o170000 == 0o120000 {
            return Err(unprocessable(format!(
                "Symbolic links are not allowed: {filename}"
            )));
        }
        if member.encrypted() {
            return Err(unprocessable(format!(
                "Encrypted files are not allowed: {filename}"
            )));
        }
        expanded_size = expanded_size.saturating_add(member.size());
        if expanded_size > MAX_EXPANDED_PACKAGE_SIZE_BYTES {
            return Err(unprocessable("Expanded plugin package is too large"));
        }
        let basename = filename.rsplit('/').next().unwrap_or("").to_lowercase();
        if SENSITIVE_FILENAMES.contains(&basename.as_str())
            || SENSITIVE_SUFFIXES
                .iter()
                .any(|suffix| basename.ends_with(suffix))
        {
            return Err(unprocessable(format!(
                "Sensitive file is not allowed: {filename}"
            )));
        }
        if mode != 0 && mode & 0o170000 == 0o100000 && mode & 0o111 != 0 {
            executable_paths.push(filename);
        }
    }
    executable_paths.truncate(200);
    Ok(json!({
        "entryCount": archive.len(),
        "expandedSizeBytes": expanded_size,
        "executablePaths": executable_paths,
    }))
}

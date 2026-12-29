// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Fail-closed workspace path containment, symlink escape protection,
//! binary detection, and sensitive-file denylist for read-only supervisor tools.

use std::path::{Component, Path, PathBuf};

const DENIED_DIR_COMPONENTS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".ssh",
    ".aws",
    ".gnupg",
    "secrets",
    "credentials",
];

const SKIPPED_TRAVERSAL_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".ssh",
    ".aws",
    ".gnupg",
    "secrets",
    "credentials",
    "dist",
    "build",
    "out",
    ".venv",
    ".next",
    ".nuxt",
    "vendor",
    "pods",
    ".cache",
    "coverage",
    "test-results",
];

const DENIED_EXACT_FILENAMES: &[&str] = &[
    ".env",
    ".npmrc",
    ".pypirc",
    ".netrc",
    "pnpm-lock.yaml",
    "package-lock.json",
    "cargo.lock",
    "yarn.lock",
    "poetry.lock",
];

const DENIED_EXTENSIONS: &[&str] = &["pem", "key", "p12", "pfx", "jks", "keystore"];

/// Returns `true` if a relative or absolute path targets a sensitive, secret,
/// VCS-internal, dependency, or lockfile location that must NEVER be read or
/// sent to a supervisor model. Checks ALL intermediate directory components as
/// well as the final filename.
pub(crate) fn is_sensitive_path(path: &Path) -> bool {
    for component in path.components() {
        let Component::Normal(os_name) = component else {
            continue;
        };
        let lower = os_name.to_string_lossy().to_ascii_lowercase();
        if DENIED_DIR_COMPONENTS.contains(&lower.as_str()) {
            return true;
        }
        if lower == ".env"
            || (lower.starts_with(".env.") && lower != ".env.example" && lower != ".env.sample")
        {
            return true;
        }
        if lower.contains("credentials") || lower.contains("secret") {
            return true;
        }
    }
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = file_name.to_ascii_lowercase();
    if DENIED_EXACT_FILENAMES.contains(&lower.as_str()) {
        return true;
    }
    if lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || lower.starts_with("id_ecdsa")
        || lower.starts_with("id_dsa")
    {
        return true;
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let ext_lower = ext.to_ascii_lowercase();
        if DENIED_EXTENSIONS.contains(&ext_lower.as_str()) {
            return true;
        }
    }
    false
}

/// Returns `true` if a directory entry should be skipped during recursive traversal.
pub(crate) fn is_skipped_dir_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SKIPPED_TRAVERSAL_DIRS.contains(&lower.as_str())
        || lower.contains("credentials")
        || lower.contains("secret")
}

/// Resolves and canonicalizes a path against pre-canonicalized allowed roots
/// (`canonical_roots[0]` is the primary workspace root), returning
/// `(canonical_target, matched_canonical_root, display_relative_path)`.
pub(crate) fn resolve_workspace_path_canonical(
    canonical_roots: &[PathBuf],
    raw_path: &str,
    allow_directory: bool,
) -> Result<(PathBuf, PathBuf, String), String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid path".to_owned());
    }
    let Some(primary_root) = canonical_roots.first() else {
        return Err("Workspace root is unavailable".to_owned());
    };

    let requested = Path::new(trimmed);
    // Only pre-check relative paths; absolute paths may contain host ancestor segments
    // (such as `/tmp/secret-...` or `.../target/...`) and are checked after stripping `matching_root`.
    if !requested.is_absolute() && is_sensitive_path(requested) {
        return Err("Access denied: path matches sensitive file denylist".to_owned());
    }
    let joined = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        primary_root.join(requested)
    };
    let canonical = joined
        .canonicalize()
        .map_err(|_| format!("Path not found or inaccessible: {trimmed}"))?;

    let matching_root = canonical_roots
        .iter()
        .find(|root| canonical.starts_with(root))
        .ok_or_else(|| "Access denied: path escapes authorized workspace root".to_owned())?;

    let rel = canonical
        .strip_prefix(matching_root)
        .map_err(|_| "Access denied: path escapes authorized workspace root".to_owned())?;
    if !rel.as_os_str().is_empty() && is_sensitive_path(rel) {
        return Err("Access denied: resolved target matches sensitive file denylist".to_owned());
    }
    if !allow_directory && canonical.is_dir() {
        return Err(format!("Expected a file, but found directory: {trimmed}"));
    }
    let display = if rel.as_os_str().is_empty() {
        ".".to_owned()
    } else {
        rel.to_string_lossy().replace('\\', "/")
    };
    Ok((canonical, matching_root.clone(), display))
}

/// Convenience wrapper that canonicalizes `workspace_root` and `extra_roots` once.
#[cfg(test)]
pub(crate) fn resolve_workspace_path(
    workspace_root: &Path,
    extra_roots: &[PathBuf],
    raw_path: &str,
    allow_directory: bool,
) -> Result<(PathBuf, String), String> {
    let canonical_workspace = workspace_root
        .canonicalize()
        .map_err(|_| "Workspace root is unavailable".to_owned())?;
    let mut allowed_roots = vec![canonical_workspace];
    for root in extra_roots {
        if let Ok(canon) = root.canonicalize() {
            if !allowed_roots.contains(&canon) {
                allowed_roots.push(canon);
            }
        }
    }
    let (canon, _, display) =
        resolve_workspace_path_canonical(&allowed_roots, raw_path, allow_directory)?;
    Ok((canon, display))
}

/// Validates a relative path filter for `git diff` WITHOUT requiring the file to still
/// exist on disk (so diffs of deleted files work cleanly), while strictly blocking
/// absolute paths, `..` traversal, git flag injection (`-`), NUL/control chars, and
/// sensitive denylist paths.
pub(crate) fn validate_relative_diff_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.starts_with(':')
        || trimmed.contains('\0')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err("Invalid diff path filter".to_owned());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err("Diff path filter must be relative to the workspace".to_owned());
    }
    let mut normalized = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => normalized.push(seg.to_string_lossy().into_owned()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Access denied: diff path escapes workspace root".to_owned());
            }
        }
    }
    if normalized.is_empty() {
        return Ok(".".to_owned());
    }
    let joined = normalized.join("/");
    if is_sensitive_path(Path::new(&joined)) {
        return Err("Access denied: diff path matches sensitive file denylist".to_owned());
    }
    Ok(joined)
}

/// Checks whether a byte slice looks like binary content (contains NUL bytes in first 8 KiB).
pub(crate) fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(8 * 1024);
    bytes[..probe_len].contains(&0)
}

/// Reject special files before opening, and recheck the opened descriptor.
pub(super) fn open_regular_file(path: &Path, limit: u64) -> std::io::Result<std::fs::File> {
    let check = |meta: std::fs::Metadata| {
        if !meta.is_file() || meta.len() > limit {
            return Err(std::io::Error::other(
                "Expected a regular file within the read limit",
            ));
        }
        Ok(())
    };
    check(path.symlink_metadata()?)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    check(file.metadata()?)?;
    Ok(file)
}

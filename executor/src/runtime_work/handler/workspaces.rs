// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

const DEFAULT_DIRECTORY_LIST_LIMIT: usize = 200;
const MAX_DIRECTORY_LIST_LIMIT: usize = 500;
const MAX_DIRECTORY_LIST_SCAN_ENTRIES: usize = 4_096;
const MAX_DIRECTORY_LIST_RESPONSE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DirectoryListOptions {
    offset: usize,
    limit: usize,
    max_bytes: usize,
    max_scan_entries: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DirectoryListPage {
    directories: Vec<String>,
    has_more: bool,
    next_cursor: Option<String>,
    truncated: bool,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn upsert_local_project(&self, payload: Value) -> Result<Value, AppIpcError> {
        let project_key = string_field(&payload, "projectKey")
            .or_else(|| string_field(&payload, "project_key"))
            .ok_or_else(|| AppIpcError::new("bad_request", "projectKey is required"))?;
        let name = string_field(&payload, "name")
            .ok_or_else(|| AppIpcError::new("bad_request", "name is required"))?;
        let roots = payload
            .get("roots")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|root| !root.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if roots.is_empty() {
            return Err(AppIpcError::new(
                "bad_request",
                "roots must contain at least one workspace path",
            ));
        }
        let mut canonical_roots = Vec::with_capacity(roots.len());
        for root in &roots {
            let canonical = fs::canonicalize(root).map_err(|_| {
                AppIpcError::new(
                    "bad_request",
                    format!("workspace root does not exist: {root}"),
                )
            })?;
            if !canonical.is_dir() {
                return Err(AppIpcError::new(
                    "bad_request",
                    format!("workspace root is not a directory: {root}"),
                ));
            }
            canonical_roots.push(canonical);
        }
        let default_project_space = payload
            .get("defaultProjectSpace")
            .or_else(|| payload.get("default_project_space"))
            .cloned();
        let ai_settings = payload
            .get("aiSettings")
            .or_else(|| payload.get("ai_settings"))
            .cloned();
        let project = upsert_codex_global_local_project(
            &project_key,
            &name,
            &roots,
            default_project_space,
            ai_settings,
            payload.get("expectedProject"),
        )
        .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Ok(mut opened_roots) = self.opened_workspace_roots.lock() {
            opened_roots.extend(canonical_roots);
        }
        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "deviceId": self.device_id,
                "projectKey": project.key,
                "name": project.name,
                "roots": project.roots,
                "defaultProjectSpace": project.default_project_space,
                "aiSettings": project.ai_settings,
            }),
        ))
    }

    pub(super) async fn directories_home(&self) -> Result<Value, AppIpcError> {
        let path = crate::local::command::configured_home_dir()
            .or_else(dirs::home_dir)
            .ok_or_else(|| {
                AppIpcError::new(
                    "home_directory_unavailable",
                    "Home directory is unavailable",
                )
            })?;
        Ok(json!({
            "success": true,
            "path": path.to_string_lossy().to_string(),
        }))
    }

    pub(super) async fn directories_workspace_root(&self) -> Result<Value, AppIpcError> {
        let path = crate::workspace_paths::projects_root();
        Ok(json!({
            "success": true,
            "path": path.to_string_lossy().to_string(),
        }))
    }

    pub(super) async fn directories_list(&self, payload: Value) -> Result<Value, AppIpcError> {
        let raw_path = string_field(&payload, "path")
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let dir_path = validate_directory_path(&raw_path)?;
        let options = parse_directory_list_options(&payload)?;
        let page = tokio::task::spawn_blocking(move || list_subdirectories(&dir_path, options))
            .await
            .map_err(|error| AppIpcError::new("internal_error", error.to_string()))??;
        Ok(json!({
            "success": true,
            "path": raw_path,
            "directories": page.directories,
            "hasMore": page.has_more,
            "nextCursor": page.next_cursor,
            "truncated": page.truncated,
        }))
    }

    pub(super) async fn directories_create(&self, payload: Value) -> Result<Value, AppIpcError> {
        let raw_path = string_field(&payload, "path")
            .ok_or_else(|| AppIpcError::new("bad_request", "path is required"))?;
        let dir_path = validate_directory_path(&raw_path)?;
        tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&dir_path).map_err(|error| {
                AppIpcError::new(
                    "directory_create_failed",
                    format!("Failed to create directory: {error}"),
                )
            })
        })
        .await
        .map_err(|error| AppIpcError::new("internal_error", error.to_string()))??;
        Ok(json!({
            "success": true,
            "created": true,
            "path": raw_path,
        }))
    }

    pub(super) async fn open_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let label = string_field(&payload, "label").or_else(|| string_field(&payload, "name"));
        let canonical = fs::canonicalize(&workspace_path).ok();
        let project = open_codex_global_project(&workspace_path, label.as_deref())
            .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Some(canonical) = canonical {
            if let Ok(mut roots) = self.opened_workspace_roots.lock() {
                roots.insert(canonical);
            }
        }

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": project.workspace_path,
            }),
        ))
    }

    pub(super) async fn rename_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let label = string_field(&payload, "label")
            .or_else(|| string_field(&payload, "name"))
            .ok_or_else(|| AppIpcError::new("bad_request", "label is required"))?;
        let project_key =
            string_field(&payload, "projectKey").or_else(|| string_field(&payload, "project_key"));
        let project = rename_codex_global_project(project_key.as_deref(), &workspace_path, &label)
            .map_err(|error| AppIpcError::new("project_state_error", error))?;

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": project.workspace_path,
            }),
        ))
    }

    pub(super) async fn remove_workspace(&self, payload: Value) -> Result<Value, AppIpcError> {
        let workspace_path = workspace_path(&payload)
            .ok_or_else(|| AppIpcError::new("bad_request", "workspacePath is required"))?;
        let project_key =
            string_field(&payload, "projectKey").or_else(|| string_field(&payload, "project_key"));
        let workspace_path = remove_codex_global_project(project_key.as_deref(), &workspace_path)
            .map_err(|error| AppIpcError::new("project_state_error", error))?;
        if let Ok(canonical) = fs::canonicalize(&workspace_path) {
            if let Ok(mut roots) = self.opened_workspace_roots.lock() {
                roots.remove(&canonical);
            }
        }

        Ok(project_response(
            &payload,
            json!({
                "success": true,
                "accepted": true,
                "workspacePath": workspace_path,
            }),
        ))
    }
}

fn parse_directory_list_options(payload: &Value) -> Result<DirectoryListOptions, AppIpcError> {
    let limit = match payload.get("limit") {
        None | Some(Value::Null) => DEFAULT_DIRECTORY_LIST_LIMIT,
        Some(value) => {
            let requested = value
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|v| *v > 0)
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "limit must be a positive integer")
                })?;
            requested.min(MAX_DIRECTORY_LIST_LIMIT)
        }
    };
    let offset = match payload.get("cursor") {
        None | Some(Value::Null) => 0,
        Some(Value::String(raw)) if raw.trim().is_empty() => 0,
        Some(Value::String(raw)) => raw.trim().parse::<usize>().map_err(|_| {
            AppIpcError::new("bad_request", "cursor must be a non-negative integer")
        })?,
        Some(_) => {
            return Err(AppIpcError::new(
                "bad_request",
                "cursor must be a non-negative integer",
            ));
        }
    };
    let max_bytes = match payload.get("maxBytes") {
        None | Some(Value::Null) => MAX_DIRECTORY_LIST_RESPONSE_BYTES,
        Some(value) => {
            let requested = value
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|v| *v > 0)
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "maxBytes must be a positive integer")
                })?;
            requested.min(MAX_DIRECTORY_LIST_RESPONSE_BYTES)
        }
    };
    Ok(DirectoryListOptions {
        offset,
        limit,
        max_bytes,
        max_scan_entries: MAX_DIRECTORY_LIST_SCAN_ENTRIES,
    })
}

fn validate_directory_path(raw: &str) -> Result<PathBuf, AppIpcError> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(AppIpcError::new(
            "bad_request",
            "Directory path must be absolute",
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(AppIpcError::new(
            "bad_request",
            "Directory path must not contain parent traversal segments",
        ));
    }
    Ok(path.to_path_buf())
}

fn entry_is_subdirectory(entry: &fs::DirEntry) -> Result<bool, AppIpcError> {
    let file_type = match entry.file_type() {
        Ok(file_type) => file_type,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(false);
        }
        Err(error) => {
            return Err(AppIpcError::new(
                "directory_read_failed",
                format!("Failed to inspect directory entry: {error}"),
            ));
        }
    };
    if file_type.is_dir() {
        Ok(true)
    } else if file_type.is_symlink() {
        Ok(fs::metadata(entry.path()).is_ok_and(|meta| meta.is_dir()))
    } else {
        Ok(false)
    }
}

fn list_subdirectories(
    dir: &Path,
    options: DirectoryListOptions,
) -> Result<DirectoryListPage, AppIpcError> {
    let entries = fs::read_dir(dir).map_err(|error| {
        AppIpcError::new(
            "directory_read_failed",
            format!("Failed to list directories: {error}"),
        )
    })?;
    if options.offset >= options.max_scan_entries {
        return Ok(DirectoryListPage {
            directories: Vec::new(),
            has_more: false,
            next_cursor: None,
            truncated: true,
        });
    }
    let mut names = Vec::new();
    let mut matched = 0usize;
    let mut response_bytes = 0usize;
    let mut has_more = false;
    let mut truncated = false;
    for (scanned, entry_result) in entries.enumerate() {
        let entry = entry_result.map_err(|error| {
            AppIpcError::new(
                "directory_read_failed",
                format!("Failed to list directories: {error}"),
            )
        })?;
        if scanned >= options.max_scan_entries {
            truncated = true;
            has_more = false;
            break;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name == "." || name == ".." || !entry_is_subdirectory(&entry)? {
            continue;
        }
        if matched < options.offset {
            matched += 1;
            continue;
        }
        if names.len() >= options.limit {
            has_more = true;
            break;
        }
        let entry_bytes = name.len().saturating_add(4);
        if response_bytes.saturating_add(entry_bytes) > options.max_bytes {
            truncated = true;
            has_more = !names.is_empty();
            break;
        }
        response_bytes = response_bytes.saturating_add(entry_bytes);
        names.push(name);
        matched += 1;
    }
    names.sort();
    let next_cursor = has_more.then(|| (options.offset + names.len()).to_string());
    Ok(DirectoryListPage {
        directories: names,
        has_more,
        next_cursor,
        truncated,
    })
}

fn project_response(request: &Value, mut response: Value) -> Value {
    // Older clients sent a Codex discriminator and expect it back.
    if request["runtime"]
        .as_str()
        .is_some_and(|runtime| is_codex_runtime(runtime.trim()))
    {
        response["runtime"] = json!("codex");
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_helpers_validate_list_and_create_subdirectories() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("alpha");
        let hidden = root.path().join(".hidden");
        fs::create_dir(&nested).unwrap();
        fs::create_dir(&hidden).unwrap();
        fs::write(root.path().join("file.txt"), b"hi").unwrap();

        let page = list_subdirectories(
            root.path(),
            DirectoryListOptions {
                offset: 0,
                limit: DEFAULT_DIRECTORY_LIST_LIMIT,
                max_bytes: MAX_DIRECTORY_LIST_RESPONSE_BYTES,
                max_scan_entries: MAX_DIRECTORY_LIST_SCAN_ENTRIES,
            },
        )
        .unwrap();
        assert_eq!(page.directories, vec![".hidden", "alpha"]);
        assert!(!page.has_more);
        assert_eq!(page.next_cursor, None);
        assert!(!page.truncated);

        assert!(validate_directory_path("relative/path").is_err());
        assert!(validate_directory_path("/tmp/../etc").is_err());
        assert!(validate_directory_path(nested.to_str().unwrap()).is_ok());
    }

    #[test]
    fn directory_listing_paginates_and_enforces_response_and_scan_limits() {
        let root = tempfile::tempdir().unwrap();
        let expected: std::collections::BTreeSet<String> =
            (0..5).map(|index| format!("dir-{index:02}")).collect();
        for name in &expected {
            fs::create_dir(root.path().join(name)).unwrap();
        }
        fs::write(root.path().join("note.txt"), b"ignored").unwrap();

        // Paginate 2 entries at a time until exhausted.
        let mut collected = std::collections::BTreeSet::new();
        let mut offset = 0usize;
        let mut pages = 0usize;
        loop {
            let page = list_subdirectories(
                root.path(),
                DirectoryListOptions {
                    offset,
                    limit: 2,
                    max_bytes: MAX_DIRECTORY_LIST_RESPONSE_BYTES,
                    max_scan_entries: MAX_DIRECTORY_LIST_SCAN_ENTRIES,
                },
            )
            .unwrap();
            pages += 1;
            assert!(page.directories.len() <= 2);
            assert!(!page.truncated);
            for dir in page.directories {
                assert!(collected.insert(dir), "pages must not duplicate entries");
            }
            if !page.has_more {
                assert_eq!(page.next_cursor, None);
                break;
            }
            offset = page.next_cursor.unwrap().parse().unwrap();
        }
        assert_eq!(collected, expected);
        assert_eq!(pages, 3);

        // Enforce response byte limit before reaching entry limit.
        let byte_limited = list_subdirectories(
            root.path(),
            DirectoryListOptions {
                offset: 0,
                limit: 10,
                max_bytes: 20, // each "dir-XX" counts as 6 + 4 = 10 bytes -> 2 entries max
                max_scan_entries: MAX_DIRECTORY_LIST_SCAN_ENTRIES,
            },
        )
        .unwrap();
        assert_eq!(byte_limited.directories.len(), 2);
        assert!(byte_limited.has_more);
        assert!(byte_limited.truncated);
        assert_eq!(byte_limited.next_cursor.as_deref(), Some("2"));

        // Enforce hard scan cap so huge directories stop without full traversal.
        let scan_limited = list_subdirectories(
            root.path(),
            DirectoryListOptions {
                offset: 0,
                limit: 10,
                max_bytes: MAX_DIRECTORY_LIST_RESPONSE_BYTES,
                max_scan_entries: 3,
            },
        )
        .unwrap();
        assert!(scan_limited.directories.len() <= 3);
        assert!(scan_limited.truncated);
        assert!(!scan_limited.has_more);
        assert_eq!(scan_limited.next_cursor, None);
    }

    #[test]
    fn parse_directory_list_options_validates_and_clamps() {
        let defaults = parse_directory_list_options(&json!({"path": "/tmp"})).unwrap();
        assert_eq!(defaults.offset, 0);
        assert_eq!(defaults.limit, DEFAULT_DIRECTORY_LIST_LIMIT);
        assert_eq!(defaults.max_bytes, MAX_DIRECTORY_LIST_RESPONSE_BYTES);

        let clamped = parse_directory_list_options(&json!({
            "path": "/tmp",
            "limit": 99_999,
            "cursor": "12",
            "maxBytes": 999_999,
        }))
        .unwrap();
        assert_eq!(clamped.offset, 12);
        assert_eq!(clamped.limit, MAX_DIRECTORY_LIST_LIMIT);
        assert_eq!(clamped.max_bytes, MAX_DIRECTORY_LIST_RESPONSE_BYTES);

        assert!(parse_directory_list_options(&json!({"limit": 0})).is_err());
        assert!(parse_directory_list_options(&json!({"cursor": "bad"})).is_err());
        assert!(parse_directory_list_options(&json!({"maxBytes": 0})).is_err());
    }

    #[tokio::test]
    async fn directories_workspace_root_matches_shared_projects_root() {
        let (events, _) = broadcast::channel(1);
        let handler = RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
            "device",
            "/bin/false",
            events,
            None,
            None,
        );
        let response = handler.directories_workspace_root().await.unwrap();
        assert_eq!(response["success"], true);
        assert_eq!(
            response["path"],
            crate::workspace_paths::projects_root()
                .to_string_lossy()
                .to_string()
        );
    }
}

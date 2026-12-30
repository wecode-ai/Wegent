// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Standalone skill acquisition. Codex remains responsible for discovery and execution.
use super::{
    bundled_plugins::directory_content_hash, codex_home::wework_codex_home_path,
    local_skills::parse_frontmatter_content, native_git::run_git_capture,
    plugin_import::extract_capability_archive,
};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    env, fs,
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

mod document;

const MAX_BYTES: u64 = 200 * 1024 * 1024;
const MAX_FILES: usize = 5000;
const STAGE_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
const STAGE_CREATED_AT_FILE: &str = ".created-at";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    action: String,
    source: Option<String>,
    source_kind: Option<String>,
    skill_id: Option<u64>,
    git_ref: Option<String>,
    name: Option<String>,
    description: Option<String>,
    replace_digest: Option<String>,
    token: Option<String>,
    #[serde(default)]
    paths: Vec<String>,
    project_path: Option<String>,
    path: Option<String>,
}

#[derive(Serialize)]
struct Candidate {
    name: String,
    description: String,
    path: String,
}

pub async fn handle(value: Value) -> Result<Value, String> {
    let request: Request = serde_json::from_value(value).map_err(|_| "Invalid skill request")?;
    let home = wework_codex_home_path()?;
    if request.action == "preview" && request.source_kind.as_deref() == Some("git") {
        return preview_git(request, home).await;
    }
    tokio::task::spawn_blocking(move || dispatch(request, &home))
        .await
        .map_err(|_| "Skill operation interrupted".to_owned())?
}

fn required(value: &Option<String>) -> Result<&str, String> {
    value
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Missing required field".to_owned())
}

fn dispatch(request: Request, home: &Path) -> Result<Value, String> {
    fs::create_dir_all(home).map_err(io_error)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("skill-install.lock"))
        .map_err(io_error)?;
    lock.lock_exclusive().map_err(io_error)?;
    match request.action.as_str() {
        "preview" if request.source_kind.as_deref() == Some("draft") => {
            preview_draft(&request, home)
        }
        "preview" => preview_local(&request, home),
        "install" => install(&request, home),
        "discard" => {
            let stage = stage_path(home, required(&request.token)?)?;
            if stage.exists() {
                fs::remove_dir_all(stage).map_err(io_error)?;
            }
            Ok(json!({}))
        }
        "read" | "edit" | "copy" => document::manage(&request, home),
        "remove" => remove(&request, home),
        _ => Err("Unknown skill operation".to_owned()),
    }
}

fn io_error(error: std::io::Error) -> String {
    format!("Skill file operation failed: {error}")
}

fn stage_path(home: &Path, token: &str) -> Result<PathBuf, String> {
    Uuid::parse_str(token).map_err(|_| "Invalid import token")?;
    let stage = home
        .canonicalize()
        .map_err(io_error)?
        .join("skill-imports")
        .join(token);
    reject_symlink_components(&stage)?;
    Ok(stage)
}

fn new_stage(home: &Path) -> Result<(String, PathBuf), String> {
    fs::create_dir_all(home).map_err(io_error)?;
    let token = Uuid::new_v4().to_string();
    let stage = stage_path(home, &token)?;
    cleanup_expired_stages(home)?;
    fs::create_dir_all(stage.join("content")).map_err(io_error)?;
    fs::write(
        stage.join(STAGE_CREATED_AT_FILE),
        unix_timestamp(SystemTime::now()).to_string(),
    )
    .map_err(io_error)?;
    Ok((token, stage))
}

fn unix_timestamp(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn cleanup_expired_stages(home: &Path) -> Result<(), String> {
    let root = home.join("skill-imports");
    if !root.exists() {
        return Ok(());
    }
    // Coalesce concurrent previews, including Git clones which do not hold the install lock.
    let marker = root.join(".last-sweep");
    reject_symlink_components(&marker)?;
    let sweep = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(marker)
        .map_err(io_error)?;
    if FileExt::try_lock_exclusive(&sweep).is_err() {
        return Ok(());
    }
    let now = SystemTime::now();
    let metadata = sweep.metadata().map_err(io_error)?;
    if metadata.len() > 0
        && metadata
            .modified()
            .ok()
            .and_then(|time| now.duration_since(time).ok())
            .is_some_and(|age| age < Duration::from_secs(3600))
    {
        return Ok(());
    }
    for entry in fs::read_dir(root).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        let is_stage = entry
            .file_name()
            .to_str()
            .is_some_and(|name| Uuid::parse_str(name).is_ok());
        if !entry.file_type().map_err(io_error)?.is_dir() || !is_stage {
            continue;
        }
        let path = entry.path();
        let created_at = fs::read_to_string(path.join(STAGE_CREATED_AT_FILE))
            .ok()
            .and_then(|value| value.trim().parse::<u64>().ok())
            .and_then(|seconds| UNIX_EPOCH.checked_add(Duration::from_secs(seconds)))
            .or_else(|| entry.metadata().ok()?.modified().ok());
        let expired = created_at
            .and_then(|created_at| now.duration_since(created_at).ok())
            .is_some_and(|age| age > STAGE_RETENTION);
        if expired {
            fs::remove_dir_all(path).map_err(io_error)?;
        }
    }
    sweep.set_len(1).map_err(io_error)?;
    sweep.set_modified(now).map_err(io_error)
}

fn validate_git_source(source: &str) -> Result<(), String> {
    let valid = if source.starts_with("https://") || source.starts_with("ssh://") {
        let url = reqwest::Url::parse(source).map_err(|_| "Invalid Git URL")?;
        url.host_str().is_some()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (url.scheme() == "ssh" || url.username().is_empty())
    } else {
        source.starts_with("git@") && source.contains(':') && !source.contains(char::is_whitespace)
    };
    if !valid {
        return Err("Use an HTTPS or SSH Git URL without embedded credentials".to_owned());
    }
    Ok(())
}

async fn preview_git(request: Request, home: PathBuf) -> Result<Value, String> {
    let source = required(&request.source)?.trim();
    validate_git_source(source)?;
    let (token, stage) = tokio::task::spawn_blocking(move || new_stage(&home))
        .await
        .map_err(|_| "Repository staging interrupted")??;
    let checkout = stage.join("checkout");
    let mut args = vec![
        "-c".to_owned(),
        "core.hooksPath=".to_owned(),
        "clone".to_owned(),
        "--depth".to_owned(),
        "1".to_owned(),
    ];
    if let Some(reference) = request.git_ref.as_deref().filter(|r| !r.trim().is_empty()) {
        args.extend(["--branch".to_owned(), reference.to_owned()]);
    }
    args.extend([
        "--".to_owned(),
        source.to_owned(),
        checkout.to_string_lossy().into_owned(),
    ]);
    let mut environment: std::collections::HashMap<String, String> = env::vars().collect();
    environment.insert("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned());
    environment.insert(
        "GIT_SSH_COMMAND".to_owned(),
        "ssh -o BatchMode=yes".to_owned(),
    );
    let cloned = run_git_capture(&args, None, &environment, Duration::from_secs(45), 8192).await;
    if !cloned.is_ok_and(|result| result.success) {
        let _ = tokio::fs::remove_dir_all(&stage).await;
        return Err(
            "Cannot read repository. Check the address, ref and your Git login, then retry."
                .to_owned(),
        );
    }
    tokio::task::spawn_blocking(move || {
        let result = copy_tree(&checkout, &stage.join("content"), &mut (0, 0), 0)
            .and_then(|_| finish_preview(&stage, &token));
        let _ = fs::remove_dir_all(&checkout);
        if result.is_err() {
            let _ = fs::remove_dir_all(&stage);
        }
        result
    })
    .await
    .map_err(|_| "Repository preview interrupted".to_owned())?
}

fn preview_draft(request: &Request, home: &Path) -> Result<Value, String> {
    let name = required(&request.name)?;
    let source = required(&request.source)?;
    let (token, stage) = new_stage(home)?;
    let content = stage.join("content");
    let result = (|| {
        if !safe_name(name) {
            return Err("Invalid skill name".to_owned());
        }
        let description = serde_json::to_string(required(&request.description)?)
            .map_err(|_| "Invalid description")?;
        let text = format!("---\nname: {name}\ndescription: {description}\n---\n\n{source}\n");
        fs::write(content.join("SKILL.md"), text).map_err(io_error)?;
        finish_preview(&stage, &token)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

fn normalize_wegent_manifest(
    root: &Path,
    request: &Request,
    has_scripts: bool,
) -> Result<Value, String> {
    let mut entries = fs::read_dir(root).map_err(io_error)?;
    let folder = entries
        .next()
        .ok_or("Empty skill archive")?
        .map_err(io_error)?
        .path();
    if entries.next().is_some() || !folder.is_dir() {
        return Err("Expected one Wegent skill directory".to_owned());
    }
    let path = folder.join("SKILL.md");
    let text = fs::read_to_string(&path).map_err(io_error)?;
    let metadata = parse_frontmatter_content(&text);
    // Web uploads can omit name and use a localized listing title. Only use
    // validated identifiers for the local manifest and installation directory.
    if !metadata.contains_key("name") {
        let name = request
            .name
            .as_deref()
            .filter(|name| safe_name(name))
            .or_else(|| folder.file_name()?.to_str().filter(|name| safe_name(name)))
            .map(str::to_owned)
            .or_else(|| {
                request
                    .skill_id
                    .filter(|id| *id > 0)
                    .map(|id| format!("wegent-{id}"))
            })
            .ok_or("Missing skill identifier")?;
        let (header, body) = text.split_once('\n').ok_or("Missing skill frontmatter")?;
        if header.trim() != "---" {
            return Err("Missing skill frontmatter".to_owned());
        }
        fs::write(path, format!("---\nname: {name}\n{body}")).map_err(io_error)?;
    }
    // Only disclose flags to the renderer. MCP configuration can contain secrets.
    let declared = |key: &str| {
        metadata.get(key).is_some_and(|value| {
            // The existing frontmatter reader represents a nested mapping as an empty scalar.
            !matches!(value.as_str(), "{}" | "[]" | "null" | "~" | "false")
        })
    };
    Ok(json!({
        "mcp": declared("mcpServers") || declared("mcp_servers"),
        "provider": declared("provider"),
        "scripts": has_scripts || folder.join("scripts").is_dir(),
    }))
}

fn preview_local(request: &Request, home: &Path) -> Result<Value, String> {
    let source = Path::new(required(&request.source)?);
    if !source.is_absolute() {
        return Err("Select an absolute local path".to_owned());
    }
    let (token, stage) = new_stage(home)?;
    let content = stage.join("content");
    let result = (|| {
        let wegent = request.source_kind.as_deref() == Some("wegent");
        let metadata = fs::symlink_metadata(source).map_err(io_error)?;
        if metadata.is_symlink() {
            return Err("Symbolic links cannot be imported".to_owned());
        }
        if metadata.is_dir() && !wegent {
            copy_tree(source, &content, &mut (0, 0), 0)?;
        } else {
            let limit_mb = if wegent { 10 } else { 50 };
            if !metadata.is_file() || metadata.len() == 0 || metadata.len() > limit_mb * 1024 * 1024
            {
                return Err(format!(
                    "Expected a non-empty skill ZIP up to {limit_mb} MB"
                ));
            }
            let archive =
                extract_capability_archive(&fs::read(source).map_err(io_error)?, &content)?;
            if wegent {
                let requirements =
                    normalize_wegent_manifest(&content, request, archive.has_scripts)?;
                fs::write(stage.join("wegent"), b"").map_err(io_error)?;
                let mut preview = finish_preview(&stage, &token)?;
                preview["requirements"] = requirements;
                return Ok(preview);
            }
        }
        finish_preview(&stage, &token)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

fn copy_tree(
    source: &Path,
    destination: &Path,
    budget: &mut (usize, u64),
    depth: usize,
) -> Result<(), String> {
    if depth > 20 {
        return Err("Skill directory nesting exceeds the limit".to_owned());
    }
    let metadata = fs::symlink_metadata(source).map_err(io_error)?;
    if metadata.file_type().is_symlink() {
        return Err("Symbolic links are not allowed in imported skills".to_owned());
    }
    budget.0 += 1;
    if budget.0 > MAX_FILES {
        return Err("Skill import exceeds 5000 entries".to_owned());
    }
    if metadata.is_dir() {
        fs::create_dir_all(destination).map_err(io_error)?;
        for entry in fs::read_dir(source).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if matches!(
                entry.file_name().to_str(),
                Some(".git" | "node_modules" | ".DS_Store" | "__pycache__")
            ) {
                continue;
            }
            copy_tree(
                &entry.path(),
                &destination.join(entry.file_name()),
                budget,
                depth + 1,
            )?;
        }
    } else if metadata.is_file() {
        budget.1 += metadata.len();
        if budget.1 > MAX_BYTES {
            return Err("Skill import exceeds 200 MB".to_owned());
        }
        fs::copy(source, destination).map_err(io_error)?;
    } else {
        return Err("Only regular files and directories can be imported".to_owned());
    }
    Ok(())
}

fn discover(root: &Path, current: &Path, result: &mut Vec<Candidate>) -> Result<(), String> {
    if current
        .strip_prefix(root)
        .map_err(|_| "Invalid skill path")?
        .components()
        .count()
        > 20
    {
        return Err("Skill directory nesting exceeds the limit".to_owned());
    }
    let skill = current.join("SKILL.md");
    if skill.is_file() {
        let content = fs::read_to_string(&skill).map_err(io_error)?;
        let mut lines = content.lines();
        if lines.next().map(str::trim) != Some("---") || !lines.any(|l| l.trim() == "---") {
            return Err("SKILL.md requires closed YAML frontmatter".to_owned());
        }
        let meta = parse_frontmatter_content(&content);
        let name = meta
            .get("name")
            .filter(|s| !s.trim().is_empty())
            .ok_or("SKILL.md requires a name")?;
        let description = meta
            .get("description")
            .filter(|s| !s.trim().is_empty())
            .ok_or("SKILL.md requires a description")?;
        if !safe_name(name) {
            return Err("Skill names must use letters, numbers, hyphens or underscores".to_owned());
        }
        result.push(Candidate {
            name: name.clone(),
            description: description.chars().take(512).collect(),
            path: current
                .strip_prefix(root)
                .map_err(|_| "Invalid skill path")?
                .to_string_lossy()
                .replace('\\', "/"),
        });
        return Ok(());
    }
    for entry in fs::read_dir(current).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        if entry.file_type().map_err(io_error)?.is_dir() {
            discover(root, &entry.path(), result)?;
        }
    }
    Ok(())
}

fn candidates(stage: &Path) -> Result<Vec<Candidate>, String> {
    let mut skills = Vec::new();
    discover(&stage.join("content"), &stage.join("content"), &mut skills)?;
    if skills.is_empty() {
        return Err("No SKILL.md found in this source".to_owned());
    }
    Ok(skills)
}

fn finish_preview(stage: &Path, token: &str) -> Result<Value, String> {
    let mut skills = candidates(stage)?;
    // The desktop transport closes the shared socket above 16 MiB. Allow for
    // the worst-case six-byte JSON escape and the per-candidate envelope.
    let bytes: usize = skills
        .iter()
        .map(|s| s.path.len() + s.name.len() + s.description.len() + 64)
        .sum();
    if bytes > 2 * 1024 * 1024 || skills.len() > MAX_FILES {
        return Err("Too many skills for a single preview".to_owned());
    }
    skills.sort_by(|a, b| a.path.cmp(&b.path));
    let index: std::collections::HashMap<_, _> = skills
        .iter()
        .map(|skill| (&skill.path, &skill.name))
        .collect();
    if index.len() != skills.len() {
        return Err("Ambiguous skill paths".to_owned());
    }
    let file = fs::File::create(stage.join("index.json")).map_err(io_error)?;
    serde_json::to_writer(std::io::BufWriter::new(file), &index).map_err(|e| e.to_string())?;
    Ok(json!({"token": token, "skills": skills}))
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn reject_symlink_components(path: &Path) -> Result<(), String> {
    let mut cursor = PathBuf::new();
    for part in path.components() {
        if matches!(part, Component::ParentDir) {
            return Err("Parent path traversal is not allowed".to_owned());
        }
        cursor.push(part);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("Symbolic link destinations are not allowed".to_owned())
            }
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(io_error(error)),
        }
    }
    Ok(())
}

fn destination_root(home: &Path, project: &Option<String>) -> Result<PathBuf, String> {
    let root = if let Some(project) = project {
        let project = Path::new(project);
        if !project.is_absolute() || !project.is_dir() {
            return Err("Select an existing project directory".to_owned());
        }
        project
            .canonicalize()
            .map_err(io_error)?
            .join(".agents/skills")
    } else {
        home.canonicalize().map_err(io_error)?.join("skills")
    };
    reject_symlink_components(&root)?;
    Ok(root)
}

fn install(request: &Request, home: &Path) -> Result<Value, String> {
    let stage = stage_path(home, required(&request.token)?)?;
    let root = destination_root(home, &request.project_path)?;
    let index = fs::read(stage.join("index.json")).map_err(io_error)?;
    let candidates: std::collections::HashMap<String, String> =
        serde_json::from_slice(&index).map_err(|_| "Invalid skill index")?;
    let wegent = stage.join("wegent").is_file();
    if request.replace_digest.is_some() && (!wegent || request.paths.len() != 1) {
        return Err("Invalid skill update".to_owned());
    }
    if request.paths.is_empty() {
        return Err("Select at least one skill".to_owned());
    }
    let mut names = HashSet::new();
    let mut selected = Vec::new();
    for path in &request.paths {
        let name = candidates.get(path).ok_or("Skill is not in this preview")?;
        if !safe_name(name)
            || !path.is_empty()
                && !path
                    .split('/')
                    .all(|s| !s.is_empty() && s != "." && s != ".." && !s.contains(['\\', ':']))
        {
            return Err("Invalid skill path".to_owned());
        }
        let source = stage.join("content").join(path);
        reject_symlink_components(&source)?;
        if !names.insert(name.to_lowercase())
            || (root.join(name).exists() && request.replace_digest.is_none())
        {
            return Err(format!("Skill already exists: {name}. Remove the existing installation or choose another scope."));
        }
        selected.push((source, root.join(name)));
    }
    fs::create_dir_all(&root).map_err(io_error)?;
    // Stage on the destination filesystem, then rename; failed batches roll back only our new paths.
    let prepared = tempfile::tempdir_in(&root).map_err(io_error)?;
    let mut budget = (0, 0);
    for (index, (source, target)) in selected.iter().enumerate() {
        copy_tree(
            source,
            &prepared.path().join(index.to_string()),
            &mut budget,
            0,
        )?;
        let folder = prepared.path().join(index.to_string());
        let mut checked = Vec::new();
        discover(&folder, &folder, &mut checked)?;
        if checked.len() != 1
            || !checked[0].path.is_empty()
            || target.file_name() != Some(checked[0].name.as_ref())
        {
            return Err("Skill changed after preview".to_owned());
        }
    }
    let digest = if wegent {
        Some(directory_content_hash(&prepared.path().join("0"))?)
    } else {
        None
    };
    if let Some(expected) = &request.replace_digest {
        let target = &selected[0].1;
        reject_symlink_components(target)?;
        if !target.is_dir() || directory_content_hash(target)? != *expected {
            return Err("Local skill changed".to_owned());
        }
        replace_skill(&prepared.path().join("0"), target, &root)?;
        let _ = fs::remove_dir_all(stage);
        return Ok(json!({"installed":[target], "digest":digest}));
    }
    let mut installed = Vec::new();
    for (index, (_, target)) in selected.iter().enumerate() {
        if target.exists() || fs::rename(prepared.path().join(index.to_string()), target).is_err() {
            for created in &installed {
                let _ = fs::remove_dir_all(created);
            }
            return Err("Skill installation failed; no selected skills were installed".to_owned());
        }
        installed.push(target.clone());
    }
    let _ = fs::remove_dir_all(stage);
    Ok(json!({"installed": installed, "digest": digest}))
}

fn replace_skill(source: &Path, target: &Path, root: &Path) -> Result<(), String> {
    let backup = tempfile::tempdir_in(root).map_err(io_error)?;
    let previous = backup.path().join("previous");
    fs::rename(target, &previous).map_err(io_error)?;
    if let Err(err) = fs::rename(source, target) {
        if fs::rename(&previous, target).is_err() {
            // Keep the original files available for recovery if rollback also failed.
            return Err(format!(
                "Original skill preserved in {}",
                backup.keep().display()
            ));
        }
        return Err(io_error(err));
    }
    Ok(())
}

fn managed_manifest<'a>(request: &'a Request, home: &Path) -> Result<&'a Path, String> {
    let skill = Path::new(required(&request.path)?);
    let root = destination_root(home, &request.project_path)?;
    reject_symlink_components(skill)?;
    let directory = skill.parent().ok_or("Invalid skill path")?;
    if skill.file_name().and_then(|s| s.to_str()) != Some("SKILL.md")
        || directory.parent() != Some(root.as_path())
        || !directory
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(safe_name)
        || !skill.is_file()
    {
        return Err("Only direct personal or selected-project skills can be managed".to_owned());
    }
    Ok(skill)
}

fn remove(request: &Request, home: &Path) -> Result<Value, String> {
    let directory = managed_manifest(request, home)?
        .parent()
        .ok_or("Invalid skill path")?;
    fs::remove_dir_all(directory).map_err(io_error)?;
    Ok(json!({}))
}

#[cfg(test)]
mod tests;

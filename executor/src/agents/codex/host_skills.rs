//! Host workflows use the native bundled-plugin and progressive skill loader.

use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path, PathBuf},
};

use serde_json::Value;
use sha2::{Digest, Sha256};

const WEWORK_PERSONAL_MARKETPLACE: &str = "wework-personal";
const WEWORK_RUNTIME_PLUGIN: &str = "wework-runtime";
const MAX_SKILLS: usize = 64;
const MAX_SKILL_DEPTH: usize = 4;
const MAX_FILES_PER_SKILL: usize = 64;
const MAX_SKILL_FILE_BYTES: u64 = 1024 * 1024;

pub(super) const INSTRUCTIONS: &str = "Wework host workflows:\nUse the default-enabled wework-runtime plugin's relevant skill before browser, desktop, GitHub, connector authorization, personal Wework operations, visualization, or artifact-delivery work. Standalone Wework tasks are conversations: use the conversations skill for the four-scenario task-creation routing and wework_control for task lookup, archive recovery and control capabilities. Discover those tools before claiming they are unavailable. Read only the relevant skill. Browser work uses Wework's built-in browser_* tools, desktop uses wework_computer, GitHub reads and actions use gh, and personal Wework operations use wework_control. Skills do not grant permissions. Reload a relevant skill if missing from context or its revision changed; ignore stale rules. Do not substitute ChatGPT Browser/Chrome runtimes or bypass a tool's access denial.\n\nFor pending GitHub or GitLab checks, merges and workflow runs, including when waiting is implied by the task or a Goal, discover the deferred wework_control event tools and use subscribe_connection_events with wait_for_event:true. Do not use CLI watch commands or status polling to wait. Once armed, verify current state once and yield the turn if still pending. If subscription is unavailable, report the exact blocker.";

pub(super) fn runtime_skill_revisions(codex_home: &Path) -> Option<String> {
    let plugin = crate::local::plugin_cache::read_codex_plugin_cache(
        codex_home,
        WEWORK_PERSONAL_MARKETPLACE,
        WEWORK_RUNTIME_PLUGIN,
    )
    .ok()??;
    let skills_root = resolve_skills_root(&plugin.root, &plugin.manifest)?;
    let revisions = collect_skill_revisions(&skills_root);
    if revisions.is_empty() {
        return None;
    }
    let summary = revisions
        .into_iter()
        .map(|(name, digest)| format!("{name}={digest}"))
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "Wework runtime skill revisions (re-read the current skill file before acting or refusing if its revision differs from earlier turns; ignore stale skill rules and historical tool warnings): {summary}"
    ))
}

fn resolve_skills_root(plugin_root: &Path, manifest: &Value) -> Option<PathBuf> {
    let raw = manifest
        .get("skills")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("skills")
        .trim_start_matches("./");
    if raw.is_empty() || !is_safe_relative_path(Path::new(raw)) {
        return None;
    }
    let mut current = plugin_root.to_path_buf();
    for component in Path::new(raw).components() {
        current.push(component);
        let metadata = fs::symlink_metadata(&current).ok()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return None;
        }
    }
    Some(current)
}

fn is_safe_relative_path(path: &Path) -> bool {
    !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn collect_skill_revisions(skills_root: &Path) -> BTreeMap<String, String> {
    let Ok(entries) = fs::read_dir(skills_root) else {
        return BTreeMap::new();
    };
    let mut skill_dirs: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            if file_type.is_symlink() || !file_type.is_dir() {
                return None;
            }
            let name = entry.file_name().into_string().ok()?;
            if name.starts_with('.') {
                return None;
            }
            Some((name, entry.path()))
        })
        .collect();
    skill_dirs.sort_by(|left, right| left.0.cmp(&right.0));
    skill_dirs.truncate(MAX_SKILLS);

    let mut revisions = BTreeMap::new();
    for (name, dir) in skill_dirs {
        let Ok(skill_md_meta) = fs::symlink_metadata(dir.join("SKILL.md")) else {
            continue;
        };
        if skill_md_meta.file_type().is_symlink() || !skill_md_meta.is_file() {
            continue;
        }
        if let Some(digest) = hash_skill_directory(&dir) {
            revisions.insert(name, digest);
        }
    }
    revisions
}

fn hash_skill_directory(skill_dir: &Path) -> Option<String> {
    let mut files = Vec::new();
    collect_skill_files(skill_dir, skill_dir, 0, &mut files);
    if files.is_empty() {
        return None;
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));

    let mut hasher = Sha256::new();
    for (relative_path, full_path) in files {
        let bytes = fs::read(&full_path).ok()?;
        hasher.update(relative_path.as_bytes());
        hasher.update(b"\0");
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(b"\0");
        hasher.update(&bytes);
    }
    let hex = format!("{:x}", hasher.finalize());
    Some(hex[..12].to_owned())
}

fn collect_skill_files(
    root: &Path,
    dir: &Path,
    depth: usize,
    files: &mut Vec<(String, PathBuf)>,
) {
    if depth > MAX_SKILL_DEPTH || files.len() >= MAX_FILES_PER_SKILL {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut sorted: Vec<_> = entries.flatten().collect();
    sorted.sort_by_key(|entry| entry.file_name());
    for entry in sorted {
        if files.len() >= MAX_FILES_PER_SKILL {
            return;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_skill_files(root, &path, depth + 1, files);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.len() > MAX_SKILL_FILE_BYTES {
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let normalized = relative
            .components()
            .filter_map(|component| component.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/");
        if !normalized.is_empty() {
            files.push((normalized, path));
        }
    }
}

#[cfg(test)]
pub(super) const BROWSER: &str = include_str!("../../../../wework/resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/browser/SKILL.md");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entrypoint_is_small_and_browser_details_are_loaded_from_a_skill() {
        assert!(INSTRUCTIONS.len() < 1300);
        assert!(!INSTRUCTIONS.contains("browser_take_screenshot"));
        assert!(INSTRUCTIONS.contains("its revision changed"));
        assert!(BROWSER.contains("browser_take_screenshot"));
        assert!(BROWSER.contains(
            "explicitly supplied the account name and password in the current conversation"
        ));
        assert!(BROWSER.contains("authorized sign-in to the intended site"));
        assert!(BROWSER.contains("existing browser permissions and sensitive-action approvals"));
        assert!(BROWSER.contains("stop all further browser actions immediately"));
        assert!(BROWSER.contains("read-only diagnostics"));
    }
}

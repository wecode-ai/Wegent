//! Atomic Codex configuration publication and structural diagnostics.
use std::{fs, path::Path};
use wegent_filesystem::atomic_file::write_atomic_file;

#[track_caller]
pub fn replace_config(config_path: &Path, content: String) -> Result<(), String> {
    let caller = std::panic::Location::caller();
    crate::logging::log_executor_event(
        "codex config replacement requested",
        &[
            ("caller", format!("{}:{}", caller.file(), caller.line())),
            ("config_path", config_path.display().to_string()),
        ],
    );
    log_config_state("codex config replacement content", config_path, &content);
    let parent = config_path
        .parent()
        .ok_or_else(|| format!("Codex config has no parent: {}", config_path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create Codex config directory: {error}"))?;
    write_atomic_file(config_path, content.as_bytes()).map_err(|error| {
        format!(
            "failed to replace Codex config {}: {error}",
            config_path.display()
        )
    })?;
    sync_parent_directory(parent)
        .map_err(|error| format!("failed to sync Codex config directory: {error}"))?;
    Ok(())
}

pub fn log_config_state(event: &str, path: &Path, content: &str) {
    let document = content.parse::<toml_edit::DocumentMut>().ok();
    crate::logging::log_executor_event(
        event,
        &[
            ("config_path", path.display().to_string()),
            ("bytes", content.len().to_string()),
            (
                "model_present",
                document
                    .as_ref()
                    .is_some_and(|doc| doc.contains_key("model"))
                    .to_string(),
            ),
            (
                "openai_base_url_present",
                document
                    .as_ref()
                    .is_some_and(|doc| doc.contains_key("openai_base_url"))
                    .to_string(),
            ),
        ],
    );
}

#[cfg(unix)]
fn sync_parent_directory(parent: &Path) -> std::io::Result<()> {
    fs::File::open(parent)?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent_directory(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}

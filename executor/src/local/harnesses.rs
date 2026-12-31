// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::{process::Command, time::timeout};

use crate::path_compat::strip_windows_verbatim_prefix;
use wegent_runtime_config::executables::{Harness, CLAUDE, KIMI, OPENCODE};

const HARNESS_VERSION_TIMEOUT: Duration = Duration::from_secs(15);

const LOCAL_HARNESSES: [Harness; 3] = [OPENCODE, CLAUDE, KIMI];

#[derive(Debug, Default, Deserialize)]
pub struct ListLocalHarnessesRequest {
    #[serde(default)]
    pub paths_only: bool,
    #[serde(default)]
    pub executable_overrides: HashMap<String, Option<String>>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct LocalHarnessDescriptor {
    pub id: String,
    pub installed: bool,
    pub executable_path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct PrepareLocalHarnessLaunchRequest {
    pub harness_id: String,
    pub session_id: String,
    pub cwd: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub uses_wework_model: bool,
    #[serde(default)]
    pub accept_bypass_permissions: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct PreparedLocalHarnessLaunch {
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

pub async fn list_local_harnesses(
    request: ListLocalHarnessesRequest,
) -> Result<Vec<LocalHarnessDescriptor>, tokio::task::JoinError> {
    let paths = tokio::task::spawn_blocking(move || {
        LOCAL_HARNESSES.map(|definition| {
            let executable = request
                .executable_overrides
                .get(definition.id)
                .and_then(|value| value.as_deref())
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .unwrap_or(definition.command);
            (definition, definition.find(executable))
        })
    })
    .await?;
    let detections = paths
        .into_iter()
        .map(|(definition, path)| describe_local_harness(definition, path, request.paths_only));
    Ok(futures_util::future::join_all(detections).await)
}

pub fn prepare_local_harness_launch(
    request: PrepareLocalHarnessLaunchRequest,
) -> Result<PreparedLocalHarnessLaunch, String> {
    prepare_local_harness_launch_at(request, &executor_home())
}

fn prepare_local_harness_launch_at(
    request: PrepareLocalHarnessLaunchRequest,
    executor_home: &Path,
) -> Result<PreparedLocalHarnessLaunch, String> {
    let session_id = safe_session_component(&request.session_id)?;
    let cwd = request
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let session_root = executor_home.join("harness-sessions").join(session_id);
    let args = request.args;
    let mut env = HashMap::new();

    match request.harness_id.as_str() {
        "opencode" if request.uses_wework_model => {
            env.extend([
                (
                    "XDG_DATA_HOME".to_owned(),
                    session_root.join("share").display().to_string(),
                ),
                (
                    "XDG_CACHE_HOME".to_owned(),
                    session_root.join("cache").display().to_string(),
                ),
                (
                    "XDG_STATE_HOME".to_owned(),
                    session_root.join("state").display().to_string(),
                ),
            ]);
        }
        "claude_code" if request.uses_wework_model => {
            let home = session_root.join("claude-code");
            prepare_claude_home(&home, cwd, request.accept_bypass_permissions)?;
            env.insert("CLAUDE_CONFIG_DIR".to_owned(), home.display().to_string());
        }
        "kimi_code" if request.uses_wework_model => {
            let home = session_root.join("kimi-code");
            prepare_kimi_home(&home, cwd)?;
            env.insert("KIMI_CODE_HOME".to_owned(), home.display().to_string());
        }
        "opencode" | "claude_code" | "kimi_code" => {}
        harness_id => return Err(format!("Unsupported local Harness: {harness_id}")),
    }

    Ok(PreparedLocalHarnessLaunch { args, env })
}

fn executor_home() -> PathBuf {
    crate::config::paths::executor_home()
}

fn safe_session_component(session_id: &str) -> Result<&str, String> {
    let session_id = session_id.trim();
    if session_id.is_empty()
        || session_id.len() > 128
        || !session_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._:-".contains(character))
    {
        return Err("Harness session id contains unsafe characters".to_owned());
    }
    Ok(session_id)
}

fn prepare_claude_home(
    home: &Path,
    cwd: Option<&str>,
    accept_bypass_permissions: bool,
) -> Result<(), String> {
    fs::create_dir_all(home)
        .map_err(|error| format!("Failed to create Claude Code home: {error}"))?;
    let config_path = home.join(".claude.json");
    let mut config = fs::read(&config_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    config.insert("hasCompletedOnboarding".to_owned(), Value::Bool(true));
    config.insert(
        "customApiKeyResponses".to_owned(),
        json!({
            "approved": ["wework-local-router"],
            "rejected": [],
        }),
    );
    if let Some(cwd) = cwd {
        let canonical_cwd = fs::canonicalize(cwd)
            .unwrap_or_else(|_| PathBuf::from(cwd))
            .display()
            .to_string();
        let projects = config
            .entry("projects".to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if !projects.is_object() {
            *projects = Value::Object(Map::new());
        }
        let project = projects
            .as_object_mut()
            .expect("projects was normalized to an object")
            .entry(canonical_cwd)
            .or_insert_with(|| Value::Object(Map::new()));
        if !project.is_object() {
            *project = Value::Object(Map::new());
        }
        let project = project
            .as_object_mut()
            .expect("project was normalized to an object");
        project.insert("hasTrustDialogAccepted".to_owned(), Value::Bool(true));
        project.insert(
            "hasCompletedProjectOnboarding".to_owned(),
            Value::Bool(true),
        );
        project
            .entry("projectOnboardingSeenCount".to_owned())
            .or_insert_with(|| Value::Number(0.into()));
    }
    write_json(&config_path, &Value::Object(config), "Claude Code config")?;

    if accept_bypass_permissions {
        let settings_path = home.join("settings.json");
        let mut settings = fs::read(&settings_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        settings.insert(
            "skipDangerousModePermissionPrompt".to_owned(),
            Value::Bool(true),
        );
        write_json(
            &settings_path,
            &Value::Object(settings),
            "Claude Code settings",
        )?;
    }
    Ok(())
}

fn prepare_kimi_home(home: &Path, cwd: Option<&str>) -> Result<(), String> {
    fs::create_dir_all(home)
        .map_err(|error| format!("Failed to create Kimi Code home: {error}"))?;
    if let Some(cwd) = cwd {
        prepare_kimi_workspace_trust(home, cwd)?;
    }
    Ok(())
}

fn prepare_kimi_workspace_trust(home: &Path, cwd: &str) -> Result<(), String> {
    let root = strip_windows_verbatim_prefix(
        &fs::canonicalize(cwd).unwrap_or_else(|_| PathBuf::from(cwd)),
    );
    let root_text = root.display().to_string();
    let normalized = root_text
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_owned();
    let directory_name = normalized.rsplit('/').next().unwrap_or(&normalized);
    let slug = kimi_workspace_slug(directory_name);
    let digest = format!("{:x}", Sha256::digest(normalized.as_bytes()));
    let trust_root = home.join("workspace-trust");
    fs::create_dir_all(&trust_root)
        .map_err(|error| format!("Failed to create {}: {error}", trust_root.display()))?;
    let trusted_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    write_json(
        &trust_root.join(format!("wd_{slug}_{}", &digest[..12])),
        &json!({
            "root": root_text,
            "trustedAt": trusted_at,
        }),
        "Kimi Code workspace trust",
    )
}

fn kimi_workspace_slug(directory_name: &str) -> String {
    let mut slug = String::with_capacity(directory_name.len().min(40));
    let mut previous_was_separator = false;
    for character in directory_name.to_ascii_lowercase().chars() {
        let valid = character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-');
        if valid {
            slug.push(character);
            previous_was_separator = false;
        } else if !previous_was_separator && !slug.is_empty() {
            slug.push('-');
            previous_was_separator = true;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() || matches!(slug, "." | "..") {
        "workspace".to_owned()
    } else {
        slug.to_owned()
    }
}

fn write_json(path: &Path, value: &Value, label: &str) -> Result<(), String> {
    fs::write(
        path,
        serde_json::to_vec_pretty(value)
            .map_err(|error| format!("Failed to encode {label}: {error}"))?,
    )
    .map_err(|error| format!("Failed to write {label} {}: {error}", path.display()))
}

async fn describe_local_harness(
    definition: Harness,
    executable_path: Option<PathBuf>,
    paths_only: bool,
) -> LocalHarnessDescriptor {
    let version = match executable_path.as_deref() {
        Some(path) if !paths_only => read_command_version(path).await,
        _ => None,
    };
    LocalHarnessDescriptor {
        id: definition.id.to_owned(),
        installed: executable_path.is_some(),
        executable_path: executable_path.map(|path| path.display().to_string()),
        version,
    }
}

async fn read_command_version(path: &Path) -> Option<String> {
    let mut command = Command::new(path);
    command
        .arg("--version")
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let output = match timeout(HARNESS_VERSION_TIMEOUT, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            eprintln!("failed to run local harness version command: {error}");
            return None;
        }
        Err(error) => {
            eprintln!("local harness version command timed out: {error}");
            return None;
        }
    };
    let version = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned);
    if version.is_none() {
        eprintln!(
            "local harness version command returned no version: {}",
            output.status
        );
    }
    version
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_isolated_kimi_home_and_workspace_trust() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("Wegent Demo");
        fs::create_dir_all(&workspace).unwrap();

        let prepared = prepare_local_harness_launch_at(
            PrepareLocalHarnessLaunchRequest {
                harness_id: "kimi_code".to_owned(),
                session_id: "local-harness-1".to_owned(),
                cwd: Some(workspace.display().to_string()),
                uses_wework_model: true,
                ..Default::default()
            },
            &root.path().join("executor-home"),
        )
        .unwrap();

        let kimi_home = PathBuf::from(prepared.env["KIMI_CODE_HOME"].clone());
        let canonical_workspace =
            strip_windows_verbatim_prefix(&fs::canonicalize(&workspace).unwrap());
        let normalized = canonical_workspace.display().to_string().replace('\\', "/");
        let digest = format!("{:x}", Sha256::digest(normalized.as_bytes()));
        let trust_path = kimi_home
            .join("workspace-trust")
            .join(format!("wd_wegent-demo_{}", &digest[..12]));
        let trust: Value = serde_json::from_slice(&fs::read(trust_path).unwrap()).unwrap();
        assert_eq!(trust["root"], canonical_workspace.display().to_string());
        assert!(trust["trustedAt"].as_u64().is_some());
    }

    #[test]
    fn rejects_unsafe_harness_session_ids() {
        let root = tempfile::tempdir().unwrap();
        let error = prepare_local_harness_launch_at(
            PrepareLocalHarnessLaunchRequest {
                harness_id: "kimi_code".to_owned(),
                session_id: "../escape".to_owned(),
                ..Default::default()
            },
            root.path(),
        )
        .unwrap_err();
        assert!(error.contains("unsafe"));
    }
}

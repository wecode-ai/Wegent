// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{io::Write, path::Path};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use wegent_acp_harness::Launch;

use crate::server::local_model_proxy::{self, HarnessTurnRoute};

use super::{antigravity_profile_root, launch};

pub(in crate::runtime_work::handler) const MANAGED_REVISION: &str = "antigravity-wework-v1";
pub(in crate::runtime_work::handler) const GATEWAY_MODEL_ID: &str = "wework-model";

pub(in crate::runtime_work::handler) fn is_installed(executable: &str) -> bool {
    let path = Path::new(executable);
    if path.components().count() > 1 {
        return path.is_file();
    }
    let environment = ["PATH", "PATHEXT"]
        .into_iter()
        .filter_map(|name| {
            std::env::var(name)
                .ok()
                .map(|value| (name.to_owned(), value))
        })
        .collect();
    crate::local::git_commands::resolve_cli_executable(executable, &environment).is_some()
}

pub(in crate::runtime_work::handler) fn managed_model_name(payload: &Value) -> Option<&str> {
    payload
        .pointer("/modelSelection/options/weworkAntigravityModel")
        .or_else(|| payload.pointer("/modelOptions/weworkAntigravityModel"))?
        .as_str()
        .filter(|name| !name.is_empty())
}

fn profile_name(task: &str) -> String {
    format!("wework/{:x}", Sha256::digest(task.as_bytes()))
}

pub(in crate::runtime_work::handler) async fn delete_profile(task: &str) -> std::io::Result<()> {
    match tokio::fs::remove_dir_all(antigravity_profile_root().join(profile_name(task))).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(in crate::runtime_work::handler) async fn bind(
    native: &mut Launch,
    task: &str,
    config: &Value,
) -> Result<HarnessTurnRoute, String> {
    let upstream = local_model_proxy::upstream_from_model_config(config)?
        .ok_or_else(|| "The saved Antigravity model is unavailable".to_owned())?;
    let context = upstream.model_context_window.unwrap_or(128_000);
    let output = upstream
        .max_output_tokens
        .unwrap_or(8192)
        .min(context.saturating_sub(1));
    let proxy = HarnessTurnRoute::chat(upstream)
        .map_err(|_| "Could not open the Antigravity Chat Completions proxy".to_owned())?;
    // ACP resumes sessions from this directory. Only the loopback capability changes per turn.
    let profile = profile_name(task);
    let directory = antigravity_profile_root().join(&profile).join("config");
    let settings = json!({
        "gateway": {
            "enabled": true,
            "url": proxy.base_url(),
            "apiKey": local_model_proxy::API_KEY,
            "wireProtocol": "openai"
        },
        "models": {
            "defaultModelId": GATEWAY_MODEL_ID,
            "list": [{
                "modelId": GATEWAY_MODEL_ID,
                "maxTokens": context,
                "maxOutputTokens": output
            }]
        }
    });
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        std::fs::create_dir_all(&directory)?;
        let mut file = tempfile::NamedTempFile::new_in(&directory)?;
        file.write_all(settings.to_string().as_bytes())?;
        file.persist(directory.join("config.json"))?;
        Ok(())
    })
    .await
    .ok()
    .and_then(Result::ok)
    .ok_or_else(|| "Could not write the Antigravity model profile".to_owned())?;
    *native = launch(&native.program, Some(&profile), native.cwd.clone());
    Ok(proxy)
}

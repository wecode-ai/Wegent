// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) async fn add_claude_catalog(catalog: &mut RunnerCatalog) {
    let models = match tokio::task::spawn_blocking(installed_claude_models).await {
        Ok(None) => return,
        Ok(Some(models)) => models,
        Err(_) => {
            catalog.errors.push("claude_catalog_unreadable");
            return;
        }
    };
    // Installed harnesses can serve cloud models without a native account.
    catalog.runtimes.push(CLAUDE.id);
    match models {
        Ok(mut models) => {
            for model in &mut models {
                model["provider_instance_id"] = json!(CLAUDE.id);
            }
            catalog.models.extend(models);
        }
        Err(error) => catalog.errors.push(error),
    }
}

fn installed_claude_models() -> Option<Result<Vec<Value>, &'static str>> {
    installed_claude_binary()?;
    let path = std::env::var_os("WEGENT_CLAUDE_HOME")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
        .join("settings.json");
    Some(match fs::read_to_string(path) {
        Ok(contents) => serde_json::from_str::<Value>(&contents)
            .map_err(|_| "claude_catalog_invalid")
            .and_then(|settings| {
                claude_runner_models(&settings).map_err(|_| "claude_catalog_invalid")
            }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("claude_catalog_unreadable"),
    })
}
